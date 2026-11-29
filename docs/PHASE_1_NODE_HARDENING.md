# Phase 1 — Node Hardening: Review, Design Proposal, Open Decisions

**Status:** PROPOSAL — nothing here is implemented. Every item under [Decisions](#decisions-pending-approval) needs sign-off before coding starts.

**Date:** 2026-11-28 · **Scope:** the five nodes in `packages/nodes/src/index.ts` (`manualTrigger`, `set`, `ifElse`, `log`, `end`) plus the engine pieces they depend on.

The task checklist lives in [PHASE_1_TODO.md](PHASE_1_TODO.md). This document holds the reasoning.

---

## 1. Review findings

### 1.1 Per node

| Node            | Works today                         | Missing or unsafe                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `manualTrigger` | Passes the payload through          | Spec'd "optional initial JSON" config does not exist. A run without a payload produces `undefined`/`null` output. No JSON-safety or size check on the payload.                                                                                                                                                                                                     |
| `set`           | Shallow-merges literal fields       | No references (spec: "literals / references"). Field names are unvalidated: empty, duplicate, and `__proto__` all pass (`__proto__` replaces the object's prototype and the field disappears on serialization). `value` may be omitted. Arrays pass the object check and become `{"0":…,"1":…}`. `null` input throws an untyped error. No nested paths, no limits. |
| `ifElse`        | `true` / `"true"` / `"1"` → `true`  | No expression evaluation. Every other string — `"yes"`, `" TRUE "`, `"{{ input.x > 10 }}"` — **silently selects `false`**. Nothing is rejected at validation time. Unreachable `else` branch.                                                                                                                                                                      |
| `log`           | `console.log` + pass-through        | `fields` config is ignored. `message` is not a template. No redaction, no size bound, no control-character stripping (log injection). No run/node/attempt identifiers. Not testable (writes straight to `console`).                                                                                                                                                |
| `end`           | Passes the input through            | Spec'd "optional output mapping" does not exist. Returns `selectedPort: "default"` while declaring zero output ports.                                                                                                                                                                                                                                              |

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

## Decisions pending approval

Recommendation first in each row. Reply with the numbers you want changed; unmentioned rows are taken as approved.

| #   | Decision                              | Recommended                                                                                                                                               | Alternative                                                                                              |
| --- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| D1  | Expression power                      | Grammar above: paths, literals, comparisons, `&&` `\|\|` `!`, parentheses. No arithmetic, no functions. Matches the existing `ifElse` TODO and spec §7.   | Paths only, with conditions as structured config `{ left, operator, right }` — no parser, more UI work.  |
| D2  | Where expressions live                | New package `packages/expressions` (zero dependencies), so `engine`, `nodes`, and later `web` (editor validation) can all import it.                      | A folder inside `packages/engine`.                                                                       |
| D3  | How expressions name a node           | Add optional `name` to `WorkflowNode` (identifier-shaped, unique per workflow); `nodes.<name>.output…`. Unnamed nodes cannot be referenced.               | Reference by UUID (`nodes["<uuid>"]`), or relax `id` to a slug.                                          |
| D4  | Strictness                            | Strict: a missing path is a terminal error naming the path; `null` is a real value; no type coercion; `ifElse` requires a boolean result.                 | Lenient: missing → `null`, JavaScript-style truthiness.                                                  |
| D5  | `env.*` references                    | Leave out of Phase 1; add with an allowlist alongside credentials (Phase 4).                                                                              | Add now, restricted to an env-var prefix allowlist.                                                      |
| D6  | Where `log` entries go                | Structured record to an injectable `context.logger` (worker sink: JSON lines on stdout). Persist for the run inspector in Phase 2.                        | Persist now: migration `003` adding a `step_logs` table written inside `completeStep`.                   |
| D7  | `set` semantics                       | Dotted target paths; `null` input → `{}`; arrays/primitives are errors; `mode: merge \| replace` (default `merge`).                                       | Flat keys only, no `mode`.                                                                               |
| D8  | `manualTrigger` / `end` config        | Build both spec'd options now (`defaultPayload`, `output` mapping).                                                                                       | Keep both config-less; defer to Phase 2.                                                                 |
| D9  | Error classification (engine TODO #3) | Typed errors + `ZodError` are terminal. Unknown errors are retryable, capped at 3 attempts with the current fixed 5 s delay (Phase 2 adds `RetryPolicy`). | Unknown errors terminal in Phase 1.                                                                      |
| D10 | Joins (if/else → shared node)         | Validator rejects any node with more than one incoming edge (consistent with "no Merge in v1"); each branch needs its own `end`.                          | Allow joins of mutually exclusive branches; planner must prove exclusivity.                              |
| D11 | Package layout                        | One file per node plus a test file each (`set.ts`, `set.test.ts`, …); `index.ts` only re-exports.                                                         | Keep the single `index.ts`.                                                                              |
| D12 | Code style                            | Follow the tabs + double-quote style `index.ts` was just reformatted to, and commit a `.prettierrc` that encodes it.                                      | Keep the 2-space / single-quote style used by the rest of the code.                                      |

Numeric limits I would start with unless told otherwise: node output 256 KB, log entry 16 KB, logged string 1 000 chars, depth 8, expression 1 000 chars, `set` 100 fields, persisted error 1 000 chars.

---

## 3. Work order (after approval)

Tests first at every step, per the project's TDD rule.

1. **Tooling** — `vitest run` in test scripts; project references so `tsc` passes everywhere; fix whatever type errors then surface.
2. **Foundations** — typed errors, JSON-safety / redaction / bounding helpers, expressions module.
3. **Nodes** — the five nodes, each against its checklist in PHASE_1_TODO.md Part B.
4. **Engine** — planner fixes and tests, `completeStep` / `failStep` / `createRun` rework, scope loading in the worker, the three original TODOs.
5. **Proof** — multi-step, branching, and crash-recovery integration tests (`TEST_DATABASE_URL`).
6. **Docs** — rewrite PHASE_1_CHECKPOINT.md to match reality; refresh the handoff.

Then pause for the Phase 1 review.
