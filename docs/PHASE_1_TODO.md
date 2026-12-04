# Phase 1 Completion — TODO Quick Reference

> **Updated 2026-11-28:** every item below is implemented and tested. Decisions D1–D12 were approved the same day, and D13 (the `??` default operator) was added after a review question. Design and rationale: [PHASE_1_NODE_HARDENING.md](PHASE_1_NODE_HARDENING.md) (section 4 lists the judgment calls made while building). State of the code: [PHASE_1_CHECKPOINT.md](PHASE_1_CHECKPOINT.md). **Phase 1 is waiting for review.** It was committed as `c26b027`; the `??` operator came after that commit.

## Part 0 — Prerequisites Found During Review

- [x] `pnpm test` must exit: test scripts now run `vitest run`
- [x] `tsc` must pass: project references in every package plus a root `tsconfig.json`; `pnpm typecheck` covers the repo
- [x] Worker narrows the `NodeResult` union (`skipped` → step and everything downstream skipped; `wait` → terminal `WAIT_UNSUPPORTED`)
- [x] `GraphPlanner.planNext(definition, nodeId, selectedPort)` → `{ next, skipped }`, with tests; replaces `findEligibleSteps`
- [x] `GraphPlanner.isRunTerminal` removed: run completion is decided in SQL inside `completeStep`, under the run lock
- [x] `GraphPlanner.findSkippedBranches` removed: `planNext` computes the skipped set; joins are rejected by the validator (D10)
- [x] `DatabaseClient.completeStep`: creates downstream `step_executions` (with input) and their jobs, records skipped steps, moves the run to `succeeded`, takes the real `attempt_no`
- [x] `DatabaseClient.failStep`: real `attempt_no`; error truncated to 1 000 chars (and sanitized by the worker before it gets there); attempt cap enforced by the worker
- [x] `DatabaseClient.createRun`: rewritten; takes the trigger node id and payload
- [x] Worker loads the expression scope (trigger output + outputs of upstream steps) and passes it to nodes

## Part A — The 3 Engine TODOs

- [x] **Downstream job creation** — `apps/worker/src/worker.ts` (`toOutcome`) asks `GraphPlanner.planNext`; `DatabaseClient.completeStep` creates the steps and jobs in the same transaction as the result. Tests: `worker.test.ts`, `worker.integration.test.ts` ("runs a multi-step workflow to the end").
- [x] **Actual attempt count** — `DatabaseClient.beginAttempt` inserts the attempt row and returns its number (previous max + 1, so attempts abandoned by crashed workers count). Tests: `queries.test.ts`, `worker.integration.test.ts` ("retries a step…").
- [x] **Error classification** — `classifyError` in `packages/engine/src/errors.ts` (D9): typed errors and `ZodError` are terminal, anything else is retried up to 3 attempts, 5 s apart. Tests: `errors.test.ts`, `worker.test.ts` ("failures").

## The Integration Tests (Prove Durability)

All in `apps/worker/src/__tests__/worker.integration.test.ts`; they need `TEST_DATABASE_URL` and are skipped without it.

- [x] Multi-step workflow with data flowing through expressions (trigger → set → log → end)
- [x] Branching: the selected branch runs, every node of the other one is `skipped`
- [x] Terminal failure fails the run and schedules nothing downstream
- [x] Retry, then success; the idempotency key is the same on both attempts
- [x] Attempt cap: three failed attempts, then the run fails
- [x] **Crash recovery:** worker A hangs mid-step, its lease expires, worker B finishes the run, A's late commit is refused (`FencingError`); one step per node, attempt 1 `ATTEMPT_ABANDONED`, attempt 2 `succeeded`
- [x] A step that takes its worker down three times is not handed out a fourth time (`MAX_ATTEMPTS_EXCEEDED`)
- [x] Four workers, twelve runs: every step executed exactly once
- [x] Graceful stop: the step in flight is committed, the next one stays queued

`packages/database/src/__tests__/queries.test.ts` covers the same guarantees one level down (claiming under concurrency, fencing, atomic transitions, uniqueness).

---

## Part B — Node Hardening (`packages/nodes`)

Behavior details: [PHASE_1_NODE_HARDENING.md §2.3](PHASE_1_NODE_HARDENING.md#23-per-node-target-behavior). Every item has tests in the file named after the node.

### Shared foundations

- [x] Typed errors: `TinyFlowError`, `NodeConfigError`, `NodeInputError`, `NodeOutputError` (`packages/schemas/src/errors.ts`), `ExpressionError` (`packages/expressions`) — all terminal _(D9)_
- [x] Expressions module: tokenizer, parser, evaluator, `renderTemplate`, `resolveDeep`, `collectReferences` _(D1, D2, D4)_
- [x] Default operator `reference ?? default` for data that may be missing or `null`; everything else stays strict _(D13)_
    - [x] Binds tighter than comparisons and `!`; chains right to left; left side must be a reference
    - [x] A node without output still fails, and `INVALID_REFERENCE` still applies on either side of `??`
    - [x] Tests in `expressions` (parser, evaluator, template), `ifElse`, `set`, `log`, and the validator
- [x] Path safety: own properties only; `__proto__` / `prototype` / `constructor` rejected; length and depth caps
- [x] Optional unique `name` on `WorkflowNode` for `nodes.<name>` references _(D3)_
- [x] JSON-safety and size check (`findJsonProblem`), applied by the executor to every node output
- [x] Redaction and bounding helpers (logs and persisted errors only) — `packages/engine/src/sanitize.ts`
- [x] Executor rejects a `selectedPort` the node does not declare
- [x] All config schemas `.strict()`
- [x] Static validation in `GraphValidator`: node configs parse (`INVALID_NODE_CONFIG`), `nodes.<name>` references point at an ancestor (`INVALID_REFERENCE`), at most one incoming edge per node (`MULTIPLE_INCOMING_EDGES`, D10)

### `manualTrigger`

- [x] Config `defaultPayload` (optional JSON) _(D8)_
- [x] Missing payload → `defaultPayload` → `{}`; never `undefined`
- [x] Payload JSON-safe and within the size cap

### `set`

- [x] `value` required; templates inside it resolved against the scope
- [x] `name` validated at config time: non-empty, no duplicates, no forbidden segments
- [x] Dotted target paths with intermediate-object creation; error when writing through a non-object _(D7)_
- [x] Input: `null`/`undefined` → `{}`; arrays and primitives → `NodeInputError` _(D7)_
- [x] `mode: "merge" | "replace"` _(D7)_
- [x] Field-count and output-size limits

### `ifElse`

- [x] Condition is a boolean, `"true"` / `"false"`, or a single `{{ expr }}` template; anything else rejected at config validation
- [x] Evaluate comparisons and `&&` / `||` / `!` against the scope _(D1)_
- [x] Non-boolean result, missing reference, or type mismatch → terminal `ExpressionError` _(D4)_
- [x] An optional field can be tested or defaulted with `??` (`{{ input.discount ?? 0 > 0 }}`, `{{ (input.coupon ?? null) == null }}`) _(D13)_
- [x] Remove the unreachable `else` branch and the `"1"` shortcut
- [x] Tests: each operator, precedence, parentheses, `null` vs missing, malformed input

### `log`

- [x] `message` rendered as a template
- [x] `fields` selects input paths; absent → whole input
- [x] `level` config (`debug` / `info` / `warn` / `error`)
- [x] Redact secret-named keys; bound depth, string length, total size; strip control characters
- [x] Structured record (`runId`, `nodeId`, `attempt`, `level`, `message`, `data`) via injectable `context.logger` _(D6)_
- [x] Output remains the unchanged, unredacted input

### `end`

- [x] Config `output` mapping (optional JSON with templates) _(D8)_
- [x] Final output JSON-safe and bounded
- [x] `selectedPort: null`; the executor accepts `null` only from a node without output ports

---

## Success Criteria

- [x] Existing tests still pass or were deliberately replaced by stricter ones (the old `nodes/index.test.ts` and `graph.test.ts` cases were rewritten against the stricter behavior; auth, api, cli tests are unchanged and pass)
- [x] `tsc -b` passes for the whole repo
- [x] Every Part B checkbox has a test
- [x] No node accepts a config it cannot execute; no bad input fails silently
- [x] Multi-step workflow test passes
- [x] Branching test passes
- [x] Crash recovery test passes
- [x] `pnpm test` exits 0 — 741 tests with `TEST_DATABASE_URL` set; 688 pass and 53 are skipped without it
- [ ] **Docker compose stack still boots and login still works — not re-verified.** The running stack was deliberately left untouched. It still runs the old images, and its database does not have migration 003 yet. To verify: `docker compose build`, `docker compose run --rm setup` (applies 003), `docker compose up -d api worker`, then the login check from the README.

## Still open after Phase 1

- [ ] Review of the judgment calls in [PHASE_1_NODE_HARDENING.md §4](PHASE_1_NODE_HARDENING.md#4-implementation-notes), including the precedence of `??`
- [ ] Docker verification (above)
- [x] Untrack the four committed `*.tsbuildinfo` files (removed from the index; takes effect with the next commit)
- [ ] Phase 2 (HTTP API): workflow, draft, version, validation, and run endpoints; today four stubs. Design and open decisions A1–A11: [system-design.md §11](system-design.md#11-api-surface)
- [ ] Phase 3 (row-level security, inserted on 2026-12-04): [system-design.md §12.1](system-design.md#121-database-access)
- [ ] Phase 4 (actions and reliability): `httpRequest`, `delay`, `webhookTrigger`, `RetryPolicy` with backoff, lease renewal, persisted step logs
