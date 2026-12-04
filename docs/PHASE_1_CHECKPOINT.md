# TinyFlow — Phase 1 Checkpoint

**State on 2026-11-28:** Phase 1 (the engine without a canvas) is implemented and tested, and is waiting for review. It was committed as `c26b027`; the `??` default operator was added after that commit. One success criterion is still open: the Docker Compose stack has not been rebuilt and re-checked with the new code (see [Not verified](#not-verified)).

This document describes what the code does today. The reasoning behind it is in [PHASE_1_NODE_HARDENING.md](PHASE_1_NODE_HARDENING.md); the checklist is [PHASE_1_TODO.md](PHASE_1_TODO.md). An earlier version of this file claimed more than was built; it has been replaced.

## What works

A published workflow can be run from start to finish by one or more worker processes, and a run survives a worker dying at any point.

- A run starts with one step (the trigger) and one job in the queue.
- A worker claims the job, executes the node, and in a single transaction stores the output, creates the steps and jobs for the nodes that follow, and marks the nodes of a branch that was not taken as `skipped`. When nothing is left to do, the same transaction marks the run `succeeded`.
- A failure that a retry cannot fix (bad config, bad input, an expression that references missing data) fails the step and the run immediately. Any other error is retried: 3 attempts in total, 5 seconds apart.
- If a worker dies mid-step, the job becomes claimable again when its lease expires (30 seconds). The abandoned attempt is recorded as `ATTEMPT_ABANDONED`. If the dead worker comes back and tries to write its result, the write is refused.
- A step that has been started more than 3 times without finishing is failed with `MAX_ATTEMPTS_EXCEEDED` instead of being executed again.

There is no way yet to do this through the HTTP API: the workflow and run endpoints are still stubs. Today a run is created by calling `DatabaseClient.createRun` (the integration tests do exactly that).

## Packages

| Package                | What it contains                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/schemas`     | Zod schemas and types: `WorkflowDefinition` (nodes may have an optional unique `name`), `NodeDefinition`, `NodeResult`, `NodeExecutionContext`, execution records. Typed errors: `TinyFlowError`, `NodeConfigError`, `NodeInputError`, `NodeOutputError`.                                                                                                                                  |
| `packages/expressions` | New. Zero dependencies. Tokenizer, parser and evaluator for `{{ ... }}` templates: paths under `input`, `trigger` and `nodes.<name>.output`, literals, comparisons, `&&`, `\|\|`, `!`, parentheses, and `??` for a default (`{{ input.discount ?? 0 }}`). No function calls, no arithmetic, no access to anything outside the scope. `renderTemplate`, `resolveDeep`, `collectReferences`. |
| `packages/engine`      | `GraphValidator` (structure, node configs, references, port names), `GraphPlanner.planNext` and `ancestors`, `NodeExecutor` (parses config, checks the node's output and selected port), `classifyError`, and the sanitizing helpers (`redact`, `bound`, `findJsonProblem`, `sanitizeErrorMessage`, `LIMITS`).                                                                             |
| `packages/nodes`       | `manualTrigger`, `set`, `ifElse`, `log`, `end`, one file and one test file each, registered by `registerBuiltinNodes`.                                                                                                                                                                                                                                                                     |
| `packages/database`    | Migrations 001–003, the migration runner, and `DatabaseClient`: `createRun`, `claimJob`, `beginAttempt`, `loadStepContext`, `completeStep`, `failStep`. `@tinyflow/database/testing` creates an isolated schema per test file.                                                                                                                                                             |
| `packages/auth`        | Password hashing and the session store (unchanged in this round).                                                                                                                                                                                                                                                                                                                          |
| `apps/worker`          | `worker.ts`: the `WorkflowWorker` class. `logger.ts`: JSON-lines log sinks. `main.ts`: the process entry point (wiring and shutdown only).                                                                                                                                                                                                                                                 |
| `apps/api`             | Health check, login, logout, `/auth/me`. Workflow and run endpoints return placeholder data.                                                                                                                                                                                                                                                                                               |
| `apps/cli`             | Setup wizard: runs migrations, creates the admin user (unchanged in this round).                                                                                                                                                                                                                                                                                                           |
| `apps/web`             | Placeholder.                                                                                                                                                                                                                                                                                                                                                                               |

### Nodes

| Node            | Behavior                                                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `manualTrigger` | Outputs the run's payload; falls back to the configured `defaultPayload`, then to `{}`.                                                                                        |
| `set`           | Writes fields into the input object (`merge`, the default) or into an empty object (`replace`). Field names may be dotted paths. Values may contain templates.                 |
| `ifElse`        | Evaluates one condition and selects the `true` or `false` port. The condition must produce a boolean; anything else is an error, not a guess.                                  |
| `log`           | Renders a message template and writes one structured record through `context.logger`, with secret-looking fields redacted and the size bounded. Passes its input on unchanged. |
| `end`           | Ends a branch. Its output is the result of that branch: the input, or the configured `output` mapping. Has no output ports.                                                    |

All config schemas are strict: an unknown key is rejected when the workflow is validated, not ignored at run time.

### Expressions and missing data

A reference to data that is not there fails the step with `EXPR_MISSING_REFERENCE`; it does not become an empty value. `null` is an ordinary value. Nothing is coerced: `1 == "1"` is false, and `&&`, `||`, `!` accept booleans only.

Data that may legitimately be absent gets an explicit default with `??`. The default is used when the reference is missing or `null`:

| Expression                                   | Meaning                                                                                                     |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `{{ input.discount ?? 0 }}`                  | The discount, or `0` when there is none. A discount of `0`, `""` or `false` is kept.                        |
| `{{ input.discount ?? 0 > 5 }}`              | `(input.discount ?? 0) > 5`. `??` binds tighter than comparisons and `!`. **This differs from JavaScript.** |
| `{{ input.plan ?? trigger.plan ?? "free" }}` | The first one that is there.                                                                                |
| `{{ (input.coupon ?? null) == null }}`       | True when `coupon` is absent or `null`.                                                                     |

The left side of `??` must be a reference. Only that reference is forgiven: a missing reference elsewhere in the expression, or in the default itself, still fails. A reference to a node that produced no output (`nodes.<name>`) fails even with a default.

### Validation

`GraphValidator` rejects a workflow with any of: `NO_TRIGGER`, `MULTIPLE_TRIGGERS`, `TRIGGER_HAS_INCOMING`, `DUPLICATE_NODE_ID`, `DUPLICATE_NODE_NAME`, `DUPLICATE_EDGE_ID`, `INVALID_EDGE_SOURCE`, `INVALID_EDGE_TARGET`, `CYCLE_DETECTED`, `UNREACHABLE_NODE`, `MULTIPLE_INCOMING_EDGES`, `UNKNOWN_NODE_KIND`, `INVALID_NODE_CONFIG`, `INVALID_REFERENCE`, `INVALID_SOURCE_PORT`, `INVALID_TARGET_PORT`.

`MULTIPLE_INCOMING_EDGES` means workflows are trees for now: a node can branch, but branches cannot join again.

## How a step is executed

```text
claimJob       take a job; the lease keeps other workers away        (transaction 1)
beginAttempt   record that execution starts; returns the attempt no. (transaction 2)
               execute the node; nothing is written while it runs
completeStep   store the result and schedule what follows, or        (transaction 3)
failStep       store the failure and schedule a retry or fail the run
```

The worker keeps no state between these calls. Every write after the claim carries the job's lease token; if the token no longer matches, the database refuses the write (`FencingError`) and the worker drops its result.

Three unique indexes (migration 003) make repeats harmless: one step per node per run, one job per step, one row per attempt number.

A node receives: its config, its input (the output of the node before it), and a context with `runId`, `nodeId`, `attempt`, an `idempotencyKey` that stays the same across retries (`<runId>:<nodeId>`), an abort `signal`, a `logger`, and the expression `scope`. The scope holds `input`, `trigger` (the trigger node's output) and `nodes.<name>.output` for every named node upstream of the current one.

## Guarantees

Each of these has a test against a real PostgreSQL (`apps/worker/src/__tests__/worker.integration.test.ts`, `packages/database/src/__tests__/queries.test.ts`).

- A job is held by at most one worker at a time, and a worker that lost its lease cannot change anything.
- A step's result and the scheduling of its successors are stored together or not at all.
- A node has at most one step per run, however often scheduling is repeated.
- With four workers on twelve runs, every step is executed exactly once when nothing fails.
- A step is never retried forever: after the attempt limit, counting attempts abandoned by crashed workers, the step and its run fail.

## Non-guarantees

- **Side effects are at-least-once.** A step can be executed more than once: after a retry, or after a worker died between executing the node and storing the result. The idempotency key helps only if the remote system honors it. None of the five current nodes has an external side effect apart from `log`, which may write its record twice.
- **Leases are not renewed.** A node that runs longer than the lease (30 seconds) can be started again by another worker while the first is still running. The first worker's `signal` is aborted when its lease ends, but a node may ignore it. The first worker's result is then refused.
- **Two clocks.** The time of a retry is computed on the worker's clock and compared with the database's clock. Skew between them moves the retry earlier or later.
- **Retry policy is fixed.** 3 attempts, 5 seconds apart, for every node. `RetryPolicy` exists in the schema but is not read yet. Attempts abandoned by crashed workers count toward the limit.
- **No joins, no loops, no waiting.** A node with two incoming edges is rejected at validation. A node that returns `wait` fails with `WAIT_UNSUPPORTED`.
- **Log records are not persisted.** They go to the worker's stdout as JSON lines. There is no run log in the database yet.
- **Every step loads all outputs of its run.** `loadStepContext` reads the output of every succeeded step of the run to build the scope. Fine for small workflows; it will need narrowing for large ones.
- **Limits are constants.** A step's output is limited to 256 KB of JSON. This and the other limits (`LIMITS` in `packages/engine/src/sanitize.ts`, the expression limits in `packages/expressions`) are not configurable.
- **No API for workflows or runs.** Nothing validates and publishes a workflow version over HTTP yet, so "the definition was validated when it was published" is a rule the tests follow, not one the system enforces. The worker re-checks only the shape of the stored definition.
- **Storage errors are not retried in place.** If the database is unreachable when a result should be stored, the worker logs the error and backs off; the step is executed again after its lease expires.

## Tests

| Package                |   Tests | Skipped without a database |
| ---------------------- | ------: | -------------------------: |
| `packages/expressions` |     177 |                            |
| `packages/schemas`     |      26 |                            |
| `packages/engine`      |     136 |                            |
| `packages/nodes`       |     279 |                            |
| `packages/database`    |      47 |                         42 |
| `packages/auth`        |      12 |                            |
| `apps/api`             |      10 |                            |
| `apps/cli`             |       8 |                            |
| `apps/worker`          |      46 |                         11 |
| **Total**              | **741** |                     **53** |

```bash
pnpm typecheck   # tsc -b for the whole repo
pnpm test        # every package; database tests are skipped
```

The database tests need a PostgreSQL server that may be modified. Each test file creates its own schema and drops it afterwards. A throwaway container is enough:

```bash
docker run -d --rm --name tinyflow-test-pg -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:16-alpine
TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres pnpm test
docker stop tinyflow-test-pg
```

Do not point `TEST_DATABASE_URL` at the database of a running TinyFlow stack.

Last full run (2026-11-28, after `??` was added): `tsc -b` clean; 741 of 741 tests passed with `TEST_DATABASE_URL` set. The worker entry point was started once by hand against the throwaway database and completed a run; that was before `??` was added and was not repeated.

## Not verified

- **The Docker Compose stack with the new code.** A stack that was running during this work was left untouched; it still runs the old images, and its database does not have migration 003. The new worker needs that migration. To update and check:

    ```bash
    docker compose build
    docker compose run --rm setup      # applies migration 003; safe to repeat
    docker compose up -d api worker
    docker compose logs worker         # expect a JSON line with "Worker started"
    ```

    followed by the login check from the [README](../README.md#quick-start).

- **Shutdown on SIGTERM in the real process.** `WorkflowWorker.stop()` is tested (the step in flight is committed, nothing new is claimed). The signal handler in `main.ts` that calls it could not be exercised on Windows.

## Open items

- Review of the judgment calls listed in [PHASE_1_NODE_HARDENING.md §4](PHASE_1_NODE_HARDENING.md#4-implementation-notes), including how `??` parses (tighter than comparisons, unlike JavaScript).
- Four `*.tsbuildinfo` files were committed before `.gitignore` excluded them. They have been removed from the index (`git rm --cached`); the removal takes effect with the next commit.

## Next

The roadmap was revised on 2026-11-29 ([spec.md §14](spec.md#14-roadmap)): the HTTP API is now a phase of its own.

- **Phase 2, HTTP API:** workflow, draft, version, validation, and run endpoints (design and open decisions in [system-design.md §11](system-design.md#11-api-surface)).
- **Phase 3, row-level security** (inserted on 2026-12-04): policies in PostgreSQL behind the ownership checks of the API ([system-design.md §12.1](system-design.md#121-database-access)).
- **Phase 4, actions and reliability:** `httpRequest`, `delay` (needs `wait`), `webhookTrigger`, `RetryPolicy` with backoff, lease renewal for long-running nodes, persisted step logs.
