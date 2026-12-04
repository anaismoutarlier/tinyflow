# TinyFlow Phase 1 Handoff

**Status:** Phase 1 is implemented and tested. It is waiting for review. The work was committed as `c26b027`; the `??` default operator (decision D13) was added after that commit.

**Last updated:** 2026-11-28 (after the `??` operator was added)

| Document                                               | Use it for                                                                                     |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| [PHASE_1_CHECKPOINT.md](PHASE_1_CHECKPOINT.md)         | What the code does today, guarantees and non-guarantees, how to run the tests                  |
| [PHASE_1_NODE_HARDENING.md](PHASE_1_NODE_HARDENING.md) | The review findings, decisions D1–D13, and (section 4) every judgment call made while building |
| [PHASE_1_TODO.md](PHASE_1_TODO.md)                     | The checklist, all ticked except Docker verification                                           |

---

## What was done in this round

Decisions D1–D12 were approved on 2026-11-28, and the plan was implemented in the agreed order, tests first. D13 was approved later the same day.

1. **Tooling.** `pnpm test` exits (test scripts run `vitest run`). `tsc -b` passes for the whole repo (`pnpm typecheck`); it failed in `engine` and `nodes` before.
2. **Foundations.** Typed errors; a new zero-dependency `packages/expressions`; redaction, bounding and JSON-safety helpers in `packages/engine/src/sanitize.ts`.
3. **Nodes.** `manualTrigger`, `set`, `ifElse`, `log`, `end` rewritten, one file and one test file each. Strict configs, real expression evaluation, input checks, output limits.
4. **Engine.** The validator checks node configs, references and ports and rejects joins. `GraphPlanner.planNext` replaces the old planner methods. The executor checks every node's output and selected port. `classifyError` decides between retry and terminal failure.
5. **Database.** Migration 003. `createRun`, `claimJob`, `completeStep`, `failStep` rewritten; `beginAttempt` and `loadStepContext` added. All tested against a real PostgreSQL.
6. **Worker.** `apps/worker/src/worker.ts` (new) contains the `WorkflowWorker`; `main.ts` is now only the entry point. The three TODOs from the previous handoff (downstream jobs, attempt count, error classification) are resolved here and in the database layer.
7. **Integration tests.** `apps/worker/src/__tests__/worker.integration.test.ts`: multi-step run, branching, terminal failure, retry, attempt cap, crash recovery with fencing, concurrent workers, graceful stop.
8. **Default operator `??` (D13, added after a review question).** With strict references alone there was no way to test or fill in a field that may be absent. `{{ input.discount ?? 0 }}` now yields the default when the reference is missing or `null`; every other reference stays strict. The change is in `packages/expressions` (tokenizer, parser, evaluator, reference collection) plus one line in `log.ts`; `set`, `ifElse` and `end` needed no change.

The previous handoff called the remaining work "three surgical fixes". The review showed it was larger: the planner methods it relied on did not exist, and `completeStep`, `failStep` and `createRun` had to be reworked. The details are in [PHASE_1_TODO.md](PHASE_1_TODO.md) Part 0.

### Results

- `tsc -b`: clean
- `pnpm test` with `TEST_DATABASE_URL`: 741 of 741 tests pass
- `pnpm test` without it: exits 0; 688 pass, 53 database tests are skipped
- The worker entry point was started by hand against a throwaway database and completed a run (before `??` was added; not repeated since)

### From earlier rounds (already committed)

Setup wizard (`apps/cli`), auth hardening (`packages/auth`, `apps/api/src/auth.ts`), Docker Compose packaging, the migration runner. These were verified end to end in Docker on 2026-11-24. Their source code was not changed in this round; only build configuration was (`Dockerfile` copies the new `packages/expressions`, `package.json` scripts, `tsconfig.json` references).

---

## What the reviewer should do

### 1. Verify the Docker stack (the one open success criterion)

The stack that was running during this work was not touched. It still runs the old images, and its database does not have migration 003, which the new worker needs.

```bash
docker compose build
docker compose run --rm setup      # applies migration 003; safe to repeat
docker compose up -d api worker
docker compose logs worker         # expect a JSON line with "Worker started"
```

Then the login check from the [README](../README.md#quick-start).

Migration 003 creates unique indexes on `step_executions(run_id, node_id)`, `jobs(step_execution_id)` and `step_attempts(step_execution_id, attempt_no)`. It will fail if the existing database already holds duplicates there. That is unlikely (there has been no way to create a run through the API). If it does happen, the duplicates are in run data: `TRUNCATE runs CASCADE` removes them, along with all run history.

### 2. Run the tests yourself

```bash
pnpm typecheck
pnpm test

# with database tests, against a throwaway PostgreSQL:
docker run -d --rm --name tinyflow-test-pg -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:16-alpine
TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres pnpm test
docker stop tinyflow-test-pg
```

### 3. Review the judgment calls

Everything that was decided during implementation without being covered by D1–D13 is listed in [PHASE_1_NODE_HARDENING.md §4](PHASE_1_NODE_HARDENING.md#4-implementation-notes). The ones most worth a second opinion:

- **How `??` parses and where it stops.** It binds tighter than comparisons and `!`, so `input.discount ?? 0 > 5` means `(input.discount ?? 0) > 5`. JavaScript reads the same text as `input.discount ?? (0 > 5)`. The left side must be a reference. `null` is treated like missing. A reference to a node that produced no output fails even with a default.
- **Idempotency key without the attempt number** (`<runId>:<nodeId>`). The previous handoff suggested including the attempt. A key that changes on retry would defeat its purpose, and `system-design.md` asks for a stable key per logical step.
- **Attempts abandoned by crashed workers count toward the limit of 3.** A step that takes its worker down is failed with `MAX_ATTEMPTS_EXCEEDED` on the fourth claim instead of circulating forever.
- **No lease renewal.** A node must finish within the lease (30 s). The node's `signal` is aborted when the lease ends. Enough for the current nodes; `httpRequest` will need renewal or a timeout below the lease.
- **`trigger` in expressions is the trigger node's output**, not the raw payload the run was created with (they differ when `defaultPayload` applies).
- **`set` details:** `replace` mode ignores the input; a target path cannot address an array index; two fields may not overlap when the later one would overwrite the earlier (`a.b`, then `a`).
- **`log` details:** a path in `fields` that is missing from the input is logged as `"[missing]"` rather than failing the step; values inserted into the message are redacted when the path they come from looks like a secret.
- **Data containing an own `__proto__` key is rejected**, in payloads and in node outputs.
- **Migration 003** also makes jobs unique per step and replaces a plain index with a unique one.

---

## Known limits carried into the next phases

The full list is in the checkpoint under [Non-guarantees](PHASE_1_CHECKPOINT.md#non-guarantees). In short: at-least-once side effects, no lease renewal, fixed retry policy (3 attempts, 5 s), no joins, no `wait`, log records only on stdout, and no HTTP API for workflows or runs.

## Starting points for Phases 2 and 4

The roadmap was revised on 2026-11-29: the HTTP API is now Phase 2, and actions and reliability moved to Phase 3 ([spec.md §14](spec.md#14-roadmap)). It was revised again on 2026-12-04: row-level security is now Phase 3, and actions and reliability moved to Phase 4.

| Phase | Item                            | Where it plugs in                                                                                                                                                                                                         |
| ----- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2     | Workflow and run REST endpoints | `apps/api/src/main.ts` (stubs today). Publishing must call `validateWorkflow` with the node registry; triggering a run calls `DatabaseClient.createRun`. Design: [system-design.md §11](system-design.md#11-api-surface). |
| 4     | `httpRequest` node              | New file in `packages/nodes/src`. Use `context.idempotencyKey` and `context.signal`. Decide the SSRF rules from `spec.md` first.                                                                                          |
| 4     | Retries with backoff            | `RetryPolicySchema` exists but is not read. The worker's `maxAttempts` / `retryDelayMs` are the two places to replace.                                                                                                    |
| 4     | `delay` node                    | Needs the `wait` result, which the worker currently fails with `WAIT_UNSUPPORTED` (`toOutcome` in `worker.ts`).                                                                                                           |
| 4     | Lease renewal                   | `runNode` in `worker.ts` holds the lease deadline; a heartbeat would extend it there.                                                                                                                                     |
| 4     | Persisted step logs             | `createNodeLogger` in `apps/worker/src/logger.ts` is the only sink; `NodeLogger` is the interface to implement.                                                                                                           |
| 4     | `webhookTrigger`                | The `trigger_deliveries` table from migration 001 is unused so far.                                                                                                                                                       |
