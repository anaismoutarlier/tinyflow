# Phase 1 — Node Hardening: Review, Design, Decisions

**Status:** APPROVED and IMPLEMENTED. Decisions D1–D12 were approved as recommended on 2026-11-28 and the design below is built and tested. Sections 1–3 are kept as written at proposal time (section 1 describes the code _before_ this work). One decision was added afterwards: [D13](#amendment-d13-optional-data), the `??` default operator. [Section 4](#4-implementation-notes) lists where the implementation goes beyond or differs from the proposal — those are the points to look at in the Phase 1 review.

**Date:** 2026-11-28 · **Scope:** the five nodes in `packages/nodes/src/` (`manualTrigger`, `set`, `ifElse`, `log`, `end`) plus the engine pieces they depend on.

The task checklist lives in [PHASE_1_TODO.md](PHASE_1_TODO.md); the resulting state of the code is in [PHASE_1_CHECKPOINT.md](PHASE_1_CHECKPOINT.md). This document holds the reasoning.

**Phase numbers:** this document uses the roadmap as it was on 2026-11-28. The roadmap revision of 2026-11-29 inserted the HTTP API as Phase 2, and the one of 2026-12-04 inserted row-level security as Phase 3, so "Phase 2" below (HTTP node, delay, retries, persisted logs) is now Phase 4, and "Phase 4" (credentials, scheduling) is now Phase 6. See [spec.md §14](spec.md#14-roadmap).

---

## 1. Review findings

### 1.1 Per node

| Node            | Works today                        | Missing or unsafe                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `manualTrigger` | Passes the payload through         | Spec'd "optional initial JSON" config does not exist. A run without a payload produces `undefined`/`null` output. No JSON-safety or size check on the payload.                                                                                                                                                                                                     |
| `set`           | Shallow-merges literal fields      | No references (spec: "literals / references"). Field names are unvalidated: empty, duplicate, and `__proto__` all pass (`__proto__` replaces the object's prototype and the field disappears on serialization). `value` may be omitted. Arrays pass the object check and become `{"0":…,"1":…}`. `null` input throws an untyped error. No nested paths, no limits. |
| `ifElse`        | `true` / `"true"` / `"1"` → `true` | No expression evaluation. Every other string — `"yes"`, `" TRUE "`, `"{{ input.x > 10 }}"` — **silently selects `false`**. Nothing is rejected at validation time. Unreachable `else` branch.                                                                                                                                                                      |
| `log`           | `console.log` + pass-through       | `fields` config is ignored. `message` is not a template. No redaction, no size bound, no control-character stripping (log injection). No run/node/attempt identifiers. Not testable (writes straight to `console`).                                                                                                                                                |
| `end`           | Passes the input through           | Spec'd "optional output mapping" does not exist. Returns `selectedPort: "default"` while declaring zero output ports.                                                                                                                                                                                                                                              |

Common to all five: config schemas are non-strict (misspelled keys are silently dropped), errors are plain `Error` (the worker cannot tell a bad config from a transient fault), and outputs are persisted without a JSON-safety or size check.

Not in scope here: `webhookTrigger`, `scheduleTrigger`, `filter`, `httpRequest`, `delay` are declared in `NodeKindSchema` but have no implementation. They stay in Phase 2 / Phase 4 per the roadmap; `filter` will reuse the condition evaluator built for `ifElse`.

### 1.2 Engine gaps that block node work

Found while tracing how nodes are invoked. The handoff's "3 surgical TODOs" understate the remaining engine work:

1. **No data scope reaches a node.** `NodeExecutionContext` carries ids only. `{{ trigger.x }}` and `{{ nodes.a.output.y }}` cannot be resolved until the worker loads the run's trigger payload and prior step outputs and passes them in.
2. **Node ids are UUIDs** (`WorkflowNodeSchema`), so the spec's `nodes.fetchCustomer.output.email` has nothing to refer to.
3. **`GraphPlanner.plan()` / `.downstream()` do not exist** (the handoff's snippet assumes them). The planner has `findEligibleSteps`, `findSkippedBranches`, `isRunTerminal`, and no tests.
4. **`isRunTerminal` is wrong:** `isReachable` walks _incoming_ edges starting from the trigger, which has none, so every `end` node is judged unreachable and the method returns `true` for any run.
5. **Joins break:** `findSkippedBranches` skips every descendant of an unselected port, including a node also reachable from the selected branch (if/else → shared `end`).
6. **`completeStep`** accepts only `{ step_execution_id }` for downstream work: it cannot create the downstream `step_executions` rows (with input), mark skipped steps, or move the run to `running` / `succeeded`. `attempt_no` is hard-coded to `1` here and in `failStep`.
7. **`createRun` is invalid SQL** (`INSERT … VALUES … WHERE id = $2`) and hard-codes `node_id = 'trigger'`. Any integration test needs it fixed.
8. **`failStep`** writes `String(error)` into `VARCHAR(1000)`; a longer message fails the failure transaction itself and the job loops on lease expiry. There is no attempt cap, so a deterministic failure retries every 5 s forever.
9. **Worker** reads `result.output` without narrowing the `NodeResult` union (`skipped` / `wait` have no `output`).
10. **Tooling:** `pnpm test` starts vitest in watch mode (it did not exit when run from a script), and `tsc` fails in `packages/engine` and `packages/nodes` with TS6059 (no project references), so nothing is typechecked — item 9 is invisible today.

---

## 2. Proposed design

### 2.1 Expressions (new shared module)

A hand-written tokenizer and recursive-descent parser. No `eval`, no `new Function`.

```text
template   := text ( "{{" expr "}}" text )*
expr       := or
or         := and ( "||" and )*
and        := unary ( "&&" unary )*
unary      := "!" unary | comparison
comparison := primary ( ( "==" | "!=" | ">" | ">=" | "<" | "<=" ) primary )?
primary    := literal | path | "(" expr ")"
literal    := number | string | "true" | "false" | "null"
path       := root ( "." ident | "[" ( integer | string ) "]" )*
root       := "input" | "trigger" | "nodes"
```

- **Scope:** `input` = this step's input; `trigger` = the run's trigger payload; `nodes.<name>.output` = output of a step that already succeeded in this run.
- **Typed results:** a string that is exactly one `{{ … }}` resolves to the raw value (number, object, …). Mixed text interpolates to a string (objects as compact JSON).
- **Path safety:** own properties only; `__proto__`, `prototype`, `constructor` rejected; caps on expression length and path depth.
- **API:** `parseTemplate`, `evaluate`, `renderTemplate`, `resolveDeep` (walks a JSON tree and resolves every string), `collectReferences` (for static validation).
- **Static validation:** every template in a node config parses, and every `nodes.<name>` reference names an ancestor of the referencing node.

### 2.2 Shared hardening helpers

- **Typed errors:** `TinyFlowError { code, retryable }` with `NodeConfigError`, `NodeInputError`, `ExpressionError` (all terminal).
- **JSON safety:** `assertJsonSafe(value, { maxBytes })` — rejects `undefined`, `NaN`/`Infinity`, `BigInt`, functions, cycles, oversized values. Applied by the executor to every node output.
- **Redaction:** recursive, key-name based (`password`, `secret`, `token`, `authorization`, `cookie`, `api_key`, `credential`, `private_key`; case-insensitive) → `"[REDACTED]"`. Applied to log entries and persisted error strings only, never to step outputs (that would corrupt downstream data).
- **Bounding:** max depth, max string length, max total size, with an explicit truncation marker.
- **Executor checks:** `selectedPort` must be one of the node's declared output ports.

### 2.3 Per-node target behavior

**`manualTrigger`** — config `{ defaultPayload?: Json }`, strict. Output is the run payload, or `defaultPayload` when the run has none, or `{}`. Payload must be JSON-safe and within the size cap.

**`set`** — config `{ mode?: "merge" | "replace", fields: [{ name, value }] }`, strict.

- `name` is a target path (`a.b.c`), validated at config time; duplicates and forbidden segments rejected; intermediate objects created; writing through a non-object is an error.
- `value` is required JSON; strings inside it may contain templates and are resolved with `resolveDeep`.
- Input `null`/`undefined` is treated as `{}`; arrays and primitives raise `NodeInputError`.
- Limits on field count and output size.

**`ifElse`** — config `{ condition: boolean | string }`, strict.

- A string must be a single `{{ expr }}` template, or the literal `"true"` / `"false"`. Anything else is a config error at validation time.
- The expression must evaluate to a boolean; any other type is a terminal `ExpressionError`.
- Output is the unchanged input; `selectedPort` is `"true"` or `"false"`.

**`log`** — config `{ level?: "debug" | "info" | "warn" | "error", message?: string, fields?: string[] }`, strict.

- `message` is rendered as a template; `fields` are input paths (same path syntax) selecting what is logged; no `fields` logs the whole input.
- The entry is redacted, bounded, and stripped of control characters, then written as one structured record (`runId`, `nodeId`, `attempt`, `level`, `message`, `data`) to `context.logger`.
- Output is the unchanged, unredacted input.

**`end`** — config `{ output?: Json }`, strict. With `output`, the final value is `resolveDeep(output, scope)`; without it, the input passes through. Result is JSON-safe and bounded. The run's final output is the end step's `output_json`.

---

## Decisions

**Approved 2026-11-28:** all twelve, as recommended (the "Recommended" column is what was built).

| #   | Decision                              | Recommended                                                                                                                                               | Alternative                                                                                             |
| --- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| D1  | Expression power                      | Grammar above: paths, literals, comparisons, `&&` `\|\|` `!`, parentheses. No arithmetic, no functions. Matches the existing `ifElse` TODO and spec §7.   | Paths only, with conditions as structured config `{ left, operator, right }` — no parser, more UI work. |
| D2  | Where expressions live                | New package `packages/expressions` (zero dependencies), so `engine`, `nodes`, and later `web` (editor validation) can all import it.                      | A folder inside `packages/engine`.                                                                      |
| D3  | How expressions name a node           | Add optional `name` to `WorkflowNode` (identifier-shaped, unique per workflow); `nodes.<name>.output…`. Unnamed nodes cannot be referenced.               | Reference by UUID (`nodes["<uuid>"]`), or relax `id` to a slug.                                         |
| D4  | Strictness                            | Strict: a missing path is a terminal error naming the path; `null` is a real value; no type coercion; `ifElse` requires a boolean result.                 | Lenient: missing → `null`, JavaScript-style truthiness.                                                 |
| D5  | `env.*` references                    | Leave out of Phase 1; add with an allowlist alongside credentials (Phase 4).                                                                              | Add now, restricted to an env-var prefix allowlist.                                                     |
| D6  | Where `log` entries go                | Structured record to an injectable `context.logger` (worker sink: JSON lines on stdout). Persist for the run inspector in Phase 2.                        | Persist now: migration `003` adding a `step_logs` table written inside `completeStep`.                  |
| D7  | `set` semantics                       | Dotted target paths; `null` input → `{}`; arrays/primitives are errors; `mode: merge \| replace` (default `merge`).                                       | Flat keys only, no `mode`.                                                                              |
| D8  | `manualTrigger` / `end` config        | Build both spec'd options now (`defaultPayload`, `output` mapping).                                                                                       | Keep both config-less; defer to Phase 2.                                                                |
| D9  | Error classification (engine TODO #3) | Typed errors + `ZodError` are terminal. Unknown errors are retryable, capped at 3 attempts with the current fixed 5 s delay (Phase 2 adds `RetryPolicy`). | Unknown errors terminal in Phase 1.                                                                     |
| D10 | Joins (if/else → shared node)         | Validator rejects any node with more than one incoming edge (consistent with "no Merge in v1"); each branch needs its own `end`.                          | Allow joins of mutually exclusive branches; planner must prove exclusivity.                             |
| D11 | Package layout                        | One file per node plus a test file each (`set.ts`, `__tests__/set.test.ts`, …); `index.ts` only re-exports.                                              | Keep the single `index.ts`.                                                                             |
| D12 | Code style                            | Follow the tabs + double-quote style `index.ts` was just reformatted to, and commit a `.prettierrc` that encodes it.                                      | Keep the 2-space / single-quote style used by the rest of the code.                                     |

Numeric limits as built: node output 256 KB, log entry 16 KB, logged string 1 000 chars, log depth 8, expression 1 000 chars, path depth 32, `set` 100 fields, `log` 100 fields, persisted error 1 000 chars. They live in `LIMITS` (`packages/engine/src/sanitize.ts`) and next to the code they bound.

### Amendment D13: optional data

**Approved 2026-11-28**, after the first implementation and in response to a review question.

D4 as built left no way to work with optional data: `{{ input.coupon == null }}` fails when `coupon` is absent, so an `ifElse` could not test for a field that may not be there, and `set` could not fill one in. Making references lenient would have fixed that at the cost D4 was chosen to avoid (a typo silently becoming "empty").

| #   | Decision      | Approved                                                                                                                                                                                              | Alternative                                              |
| --- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| D13 | Optional data | Strict stays the default (D4 unchanged). One explicit opt-out is added to the D1 grammar: `reference ?? default` yields the default when the reference is missing or `null`. Nothing else is lenient. | Lenient references (missing → `null`), rejected with D4. |

Grammar as built (replaces the `comparison` rule in section 2.1):

```text
comparison := value ( ( "==" | "!=" | ">" | ">=" | "<" | "<=" ) value )?
value      := primary ( "??" value )?        the left side must be a path
```

The approval covered the operator and its meaning. How it parses and where it stops are judgment calls, listed in [section 4](#expressions).

---

## 3. Work order

Tests first at every step, per the project's TDD rule.

1. **Tooling** — `vitest run` in test scripts; project references so `tsc` passes everywhere; fix whatever type errors then surface.
2. **Foundations** — typed errors, JSON-safety / redaction / bounding helpers, expressions module.
3. **Nodes** — the five nodes, each against its checklist in PHASE_1_TODO.md Part B.
4. **Engine** — planner fixes and tests, `completeStep` / `failStep` / `createRun` rework, scope loading in the worker, the three original TODOs.
5. **Proof** — multi-step, branching, and crash-recovery integration tests (`TEST_DATABASE_URL`).
6. **Docs** — rewrite PHASE_1_CHECKPOINT.md to match reality; refresh the handoff.

Then pause for the Phase 1 review. All six steps are done.

---

## 4. Implementation notes

Choices made while building that the proposal did not spell out. None changes an approved decision, but each is a judgment call and can be reversed.

### Expressions

- **No `.length`, no functions, no arithmetic** — exactly the D1 grammar. `input.items.length` is a missing-reference error, not the array length.
- **`??` binds tighter than everything else, which is not JavaScript's precedence.** `{{ input.discount ?? 0 > 5 }}` means `(input.discount ?? 0) > 5`, and `{{ !input.flag ?? false }}` means `!(input.flag ?? false)`. In JavaScript the first would read `input.discount ?? (0 > 5)`. The reason: a default belongs to the reference written next to it, and the common case (compare an optional field) then needs no parentheses. The cost: someone who knows JavaScript may expect the other reading. The alternative is JavaScript's precedence, with parentheses required in every comparison.
- **The left side of `??` must be a reference.** `0 ?? 1`, `(input.a > 1) ?? false` and `(input.a ?? 1) ?? 2` are syntax errors. A default exists to forgive missing data, and only a reference reads data; allowing a whole sub-expression on the left would forgive every reference inside it without showing which.
- **`null` counts as missing for `??`** (as in JavaScript and SQL's `COALESCE`): `{{ input.note ?? "-" }}` yields `"-"` for `note: null`. Present falsy values (`0`, `""`, `false`) are kept. Everywhere else `null` is still an ordinary value. Whether a field exists is therefore written `{{ (input.coupon ?? null) == null }}`, which cannot tell "absent" from "present and null".
- **"Missing" includes reading through something that is not there**: `input.user.age ?? 0` yields `0` when `user` is absent, `null`, or not an object, and `input.items[3] ?? null` covers a short array.
- **A node without output is not covered.** `{{ nodes.fetch.output.id ?? 0 }}` still fails with `EXPR_MISSING_REFERENCE` when `fetch` produced no output in this run, and the validator still rejects it with `INVALID_REFERENCE` when `fetch` is not upstream. That is a mistake in the workflow, not optional data. Only the path _inside_ the node's output can be defaulted.
- **Only the reference directly left of `??` is forgiven.** The default is evaluated only when needed and is itself strict: `{{ input.a ?? input.b }}` fails when both are missing. Defaults chain right to left (`input.a ?? trigger.a ?? "none"`), up to the nesting limit of 32. The result is not coerced, so `ifElse` still requires a boolean.
- **`log` redacts by path, not by outcome.** `token={{ input.auth.token ?? "none" }}` is logged as `token=[REDACTED]` even when the default was used, because either side naming a secret hides the whole expression.
- **`__proto__`, `prototype`, `constructor` cannot be addressed**: they are rejected as path segments in expressions, as `set` target segments, and as node names. In addition, a trigger payload or node output that contains an own key named `__proto__` is rejected outright as not safely storable.

### Nodes

- **`set`, `mode: "replace"`**: the input is not used at all, so any input (including an array or a primitive) is accepted. In `merge` mode, arrays and primitives are a `NodeInputError` as decided in D7.
- **`set` targets are object properties only.** An array index in a target (`items[0].name`) is a config error; build the array as a value instead. Exact duplicates are a config error, and so is a field that would overwrite an earlier one (`a.b` followed by `a`). The reverse order (`a`, then `a.b`) is allowed: the later field writes into the earlier one.
- **`set` values are resolved against the node's original input**, not against fields written earlier in the same node.
- **`ifElse` string conditions are exact**: `true`, `false`, or one `{{ … }}`. `" true "`, `"TRUE"`, and `"{{ a }} and {{ b }}"` are config errors. A constant such as `{{ 1 }}` is rejected at config time because it can never be a boolean.
- **`log`, missing field**: a path listed in `fields` that does not exist in the input is logged as `"[missing]"`. The step does not fail — a log node should not be able to break a run over an absent optional field. A missing reference in `message` _does_ fail the step (D4), unless it has a default (`{{ input.coupon ?? "none" }}`, D13).
- **`log`, redaction in `message`**: an expression is rendered as `[REDACTED]` when any segment of its path looks secret (`{{ input.user.password }}`, `{{ nodes.apiKey.output }}`). Key-based redaction of the `data` object would not catch a secret interpolated into the message text.
- **`end`** returns `selectedPort: null`; the executor accepts `null` only from a node that declares no output ports.

### Engine

- **Planner API replaced.** `findEligibleSteps`, `findSkippedBranches`, and `isRunTerminal` are gone. `planNext(definition, nodeId, selectedPort)` returns `{ next, skipped }` for one finished step; whether the run is finished is decided in SQL inside `completeStep`, under the run lock.
- **`findJsonProblem`** (returns a description or `null`) replaced the proposed `assertJsonSafe`; callers choose the error type.
- **Zod is a dev dependency** of `engine` and `apps/worker` (test fixtures only). The engine's own code handles validation issues structurally and does not import zod.

### Database (migration `003_step_durability.sql`)

- Adds `step_attempts.error_code`.
- Adds three **unique indexes**: one step per `(run_id, node_id)`, one job per step, one attempt per `(step, attempt_no)`. The first is what makes "schedule the next step" idempotent (`ON CONFLICT DO NOTHING`). It replaces the non-unique `idx_step_executions_run_node`, which is dropped.
- **Fencing checks the token only, not the clock.** A worker whose lease has expired but whose job nobody else has claimed may still commit; that is safe (it is still the only writer) and avoids throwing away finished work.
- **Crashed attempts count toward the attempt limit.** When a job is claimed while an attempt is still marked running, that attempt is closed as `ATTEMPT_ABANDONED`. A step that kills its worker three times fails with `MAX_ATTEMPTS_EXCEEDED` on the fourth claim without being executed again.
- **Settling a failed run:** steps that never ran become `skipped`; steps that ran without succeeding (waiting for a retry, or abandoned) become `failed_terminal`. A step that is executing on another worker at that moment keeps its own result when it finishes, but schedules nothing.
- `loadStepContext` loads the outputs of **all** succeeded steps of the run; the worker narrows them to the node's ancestors. Fine for small runs, worth revisiting when runs get large.

### Worker

- **The idempotency key is `runId:nodeId`, without the attempt number.** The old handoff suggested including the attempt; that would defeat the purpose (a retry must look like the same request). This matches `system-design.md`: "a stable idempotency key for each logical step".
- **`trigger` in expressions is the trigger node's _output_** (payload after `defaultPayload` and validation), not the raw `runs.trigger_payload_json`.
- **Lease expiry aborts `context.signal`.** There is no heartbeat / lease renewal in Phase 1, so a node must finish within `leaseSeconds` (30). See non-guarantees in the checkpoint.
- **`wait` results** fail the step with `WAIT_UNSUPPORTED` (terminal) until the delay node arrives in Phase 2. A `skipped` result marks the step and everything downstream of it skipped.
- **The worker no longer owns the database pool.** `WorkflowWorker` takes a `store`; `main.ts` creates the pool and closes it after `worker.stop()`.

### Tooling and style

- `.prettierrc` encodes D12 (tabs, double quotes). `printWidth: 140` is a guess from the reformatted file.
- A root `tsconfig.json` with project references makes `pnpm typecheck` (`tsc -b`) cover every package; build output goes to each package's `dist/` (git-ignored).
