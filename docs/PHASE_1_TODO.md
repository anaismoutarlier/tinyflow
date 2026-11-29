# Phase 1 Completion — TODO Quick Reference

> **Updated 2026-11-28:** scope now includes hardening the five existing nodes (Part B) and the prerequisites found while reviewing them (Part 0). Design, rationale, and the decisions awaiting approval are in [PHASE_1_NODE_HARDENING.md](PHASE_1_NODE_HARDENING.md). **No implementation starts until those decisions are approved.**

## Part 0 — Prerequisites Found During Review

- [ ] `pnpm test` must exit: test scripts run `vitest` in watch mode → use `vitest run`
- [ ] `tsc` must pass: `packages/engine` and `packages/nodes` fail with TS6059 (no project references), so nothing is typechecked today
- [ ] Worker must narrow the `NodeResult` union before reading `result.output` (`skipped` / `wait` are unhandled)
- [ ] `GraphPlanner`: the `plan()` / `downstream()` methods assumed by the handoff do not exist; add a tested "next steps for this completed node + selected port" API
- [ ] `GraphPlanner.isRunTerminal`: `isReachable` walks incoming edges from the trigger and never finds anything → always reports terminal
- [ ] `GraphPlanner.findSkippedBranches`: skips nodes that are also reachable from the selected branch (see decision D10)
- [ ] `DatabaseClient.completeStep`: create downstream `step_executions` rows (with input), record skipped steps, transition the run (`running` → `succeeded`), take the real `attempt_no`
- [ ] `DatabaseClient.failStep`: real `attempt_no`; truncate/sanitize the error to fit `VARCHAR(1000)`; enforce an attempt cap
- [ ] `DatabaseClient.createRun`: invalid SQL (`INSERT … VALUES … WHERE`), hard-coded `node_id = 'trigger'`
- [ ] Worker: load the expression scope (trigger payload + outputs of succeeded steps) and pass it to nodes

## Part A — The 3 Engine TODOs (In Execution Order)

### 1️⃣ Downstream Job Creation
```
Location: apps/worker/src/main.ts:124
Current:  const downstreamJobs: Array<{ step_execution_id: string }> = [];
          // TODO: Use graph planner to find downstream nodes and create jobs

What:     Query the workflow graph, find next nodes after current step, create jobs for them
Why:      Without this, runs never progress past the trigger; all workflows freeze after 1 step
Effort:   ~1–2h (logic + tests for single-step, linear, branching cases)
Test:     Multi-step workflow end-to-end: trigger → set → log → end (should complete all steps)
```

### 2️⃣ Actual Attempt Count
```
Location: apps/worker/src/main.ts:103
Current:  attempt: 1,  // TODO: get actual attempt count
          idempotencyKey: `${step.run_id}-${step.node_id}-1`,

What:     Query step_attempts table: SELECT COUNT(*) + 1 FROM step_attempts WHERE ...
Why:      First attempt vs retries need to be distinguishable (nodes might behave differently)
Effort:   ~30 min (simple DB query + increment)
Test:     After failStep + retry, next attempt is 2 (not 1)
```

### 3️⃣ Error Classification
```
Location: apps/worker/src/main.ts:140
Current:  const isRetryable = true;  // TODO: implement error classification
          const retryAt = isRetryable ? new Date(Date.now() + 5000) : undefined;

What:     Distinguish retryable errors (timeout, 5xx, DB conn) from terminal (validation, 4xx, missing node)
Why:      Some errors should retry; others are unrecoverable and should fail fast
Effort:   ~1h (type matching + unit tests for error types)
Test:     Retryable error (simulated timeout) → failStep called with retryAt
          Terminal error (missing node) → failStep called with retryAt=undefined
```

---

## The 1 Integration Test (Proves Durability)

### 🔄 Crash Recovery Test
```
Location: New file, e.g., apps/worker/src/crash-recovery.test.ts
What:     Simulate a worker crashing mid-step, verify lease expiry + re-claim works
Why:      Proves fencing + leases prevent duplicate execution (core TinyFlow guarantee)
Effort:   ~2h (DB setup, mock clock or real timing, assertions)
Test:     1. Claim job, start step, block at step completion (simulate crash)
          2. Wait for lease expiry (or mock timer advance)
          3. New worker claims same job, executes it
          4. Verify exactly 1 step execution, no duplicates
```

---

## Part B — Node Hardening (`packages/nodes`)

Each item gets a failing test first. Behavior details: [PHASE_1_NODE_HARDENING.md §2.3](PHASE_1_NODE_HARDENING.md#23-per-node-target-behavior). Items marked _(Dn)_ depend on that decision.

### Shared foundations

- [ ] Typed errors: `NodeConfigError`, `NodeInputError`, `ExpressionError` (terminal) _(D9)_
- [ ] Expressions module: tokenizer, parser, evaluator, `renderTemplate`, `resolveDeep`, `collectReferences` _(D1, D2, D4)_
- [ ] Path safety: own properties only; reject `__proto__` / `prototype` / `constructor`; length and depth caps
- [ ] Optional unique `name` on `WorkflowNode` for `nodes.<name>` references _(D3)_
- [ ] `assertJsonSafe` + size cap, applied by the executor to every node output
- [ ] Redaction and bounding helpers (logs and persisted errors only)
- [ ] Executor rejects a `selectedPort` the node does not declare
- [ ] All config schemas `.strict()`
- [ ] Static validation: templates parse; `nodes.<name>` references point at an ancestor

### `manualTrigger`

- [ ] Config `defaultPayload` (optional JSON) _(D8)_
- [ ] Missing payload → `defaultPayload` → `{}`; never `undefined`
- [ ] Payload JSON-safe and within the size cap

### `set`

- [ ] `value` required; templates inside it resolved against the scope
- [ ] `name` validated at config time: non-empty, no duplicates, no forbidden segments
- [ ] Dotted target paths with intermediate-object creation; error when writing through a non-object _(D7)_
- [ ] Input: `null`/`undefined` → `{}`; arrays and primitives → `NodeInputError` _(D7)_
- [ ] `mode: "merge" | "replace"` _(D7)_
- [ ] Field-count and output-size limits

### `ifElse`

- [ ] Condition is a boolean, `"true"` / `"false"`, or a single `{{ expr }}` template; anything else rejected at config validation
- [ ] Evaluate comparisons and `&&` / `||` / `!` against the scope _(D1)_
- [ ] Non-boolean result, missing reference, or type mismatch → terminal `ExpressionError` _(D4)_
- [ ] Remove the unreachable `else` branch and the `"1"` shortcut
- [ ] Tests: each operator, precedence, parentheses, `null` vs missing, malformed input

### `log`

- [ ] `message` rendered as a template
- [ ] `fields` selects input paths; absent → whole input
- [ ] `level` config (`debug` / `info` / `warn` / `error`)
- [ ] Redact secret-named keys; bound depth, string length, total size; strip control characters
- [ ] Structured record (`runId`, `nodeId`, `attempt`, `level`, `message`, `data`) via injectable `context.logger` _(D6)_
- [ ] Output remains the unchanged, unredacted input

### `end`

- [ ] Config `output` mapping (optional JSON with templates) _(D8)_
- [ ] Final output JSON-safe and bounded
- [ ] Resolve the `selectedPort: "default"` vs zero-output-ports mismatch

---

## Suggested Implementation Order

1. **Part 0 tooling** (`vitest run`, `tsc` green) — makes every later step verifiable
2. **Part B shared foundations** (errors, expressions, sanitizers)
3. **Part B nodes** (pure and unit-testable; no DB needed)
4. **Part 0 engine fixes + Part A** — downstream jobs, attempt count, error classification, scope loading
5. **Crash recovery + multi-step + branching integration tests** (integrates everything)
6. **Docs:** rewrite PHASE_1_CHECKPOINT.md, refresh the handoff

---

## Files You'll Touch

```
apps/worker/src/main.ts                ← 3 TODOs (lines 103, 124, 140) + scope loading + result narrowing
apps/worker/src/crash-recovery.test.ts ← NEW file
packages/engine/src/planner.ts         ← fixes + new planner.test.ts
packages/engine/src/executor.ts        ← output / port checks
packages/database/src/queries.ts       ← completeStep, failStep, createRun
packages/schemas/src/workflow.ts       ← node name, context scope/logger, typed errors
packages/expressions/                  ← NEW package (pending D2)
packages/nodes/src/                    ← one file + test per node (pending D11)
*/package.json, */tsconfig.json        ← vitest run, project references
docs/PHASE_1_CHECKPOINT.md             ← Rewrite when complete
```

---

## Success Criteria

✅ All 59 existing unit tests still pass (or are deliberately replaced by stricter ones)  
✅ `tsc` passes in every package  
✅ Every Part B checkbox has a test  
✅ No node accepts a config it cannot execute; no bad input fails silently  
✅ New multi-step workflow test passes (trigger → set → log → end completes)  
✅ New branching test passes (true/false condition, only selected branch executes)  
✅ Crash recovery test passes (no duplicate execution after lease expiry)  
✅ `pnpm test` exits 0 (CI-friendly)  
✅ Docker compose stack still boots and login still works  
