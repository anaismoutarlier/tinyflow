# TinyFlow — Project Specification

**Status:** Proposed · **Version:** 1.0 · **Type:** Visual workflow builder + durable execution engine

## 1. Executive summary

TinyFlow is a compact, self-hostable workflow automation application. Users assemble nodes on a canvas, configure inputs and outputs, execute workflows, and inspect detailed run histories. The project is intentionally smaller than n8n: its engineering focus is **durable execution, retries, idempotency, concurrency, and debuggability**.

**Product promise:** “Build a small workflow, run it reliably, and understand exactly what happened.”

## 2. Goals and non-goals

### Goals

- Design directed workflows using a visual editor.
- Validate workflows before execution and persist immutable published versions.
- Execute sequential and branching workflows with durable state.
- Retry transient failures with backoff; show every attempt and its outcome.
- Prevent accidental duplicate side effects where supported by idempotency contracts.
- Provide per-node structured inputs, outputs, logs, and execution timing.
- Demonstrate security boundaries around external HTTP calls and secrets.

### Non-goals for MVP

- Marketplace of hundreds of integrations; arbitrary untrusted user code execution.
- General-purpose distributed orchestration at enterprise scale.
- Exactly-once delivery for external side effects (cannot generally be guaranteed).
- Loops, cycles, nested workflows, or unlimited parallel fan-out in v1.
- Multi-tenant billing or complex team management.

## 3. Core use cases

1. **Webhook triage:** Receive a webhook → validate payload → transform fields → branch on priority → send HTTP request → record result.
2. **Scheduled digest:** Cron trigger → fetch JSON API → filter items → format summary → send notification.
3. **Data sync:** Manual trigger → fetch records → map fields → upsert destination → retry temporary failures.
4. **Failure recovery:** Execute a workflow, deliberately fail a node, inspect attempt history, fix configuration, and rerun a new version.

## 4. Recommended node catalog

Build the engine around **typed node contracts** rather than implementing nodes as arbitrary callbacks embedded in the UI. Prioritize a small useful set before expanding.

### MVP nodes

| Node                 | Type      | Inputs/configuration                     | Outputs                    | Important semantics                                |
| -------------------- | --------- | ---------------------------------------- | -------------------------- | -------------------------------------------------- |
| **Manual Trigger**   | Trigger   | Optional initial JSON                    | Trigger payload            | Explicit user action; unique run ID                |
| **Webhook Trigger**  | Trigger   | Route token, auth/signature option       | HTTP request metadata/body | Authenticate, size-limit, deduplicate delivery IDs |
| **Schedule Trigger** | Trigger   | Cron expression, timezone                | Scheduled timestamp        | Handle DST, missed schedules, overlapping runs     |
| **Set / Map Fields** | Transform | Field mappings / literals / references   | JSON object                | No arbitrary eval; validate paths/types            |
| **Filter**           | Control   | Predicate over JSON fields               | Pass or stop               | Distinguish filtered-out from failure              |
| **If / Else**        | Control   | Boolean condition                        | `true` or `false` branch   | Exactly one branch chosen                          |
| **HTTP Request**     | Action    | Method, URL, headers, JSON body, timeout | Status, headers, body      | SSRF defense, retry policy, redaction              |
| **Delay**            | Control   | Duration / resume timestamp              | Unchanged payload          | Durable timer; no sleeping worker                  |
| **Log / Debug**      | Utility   | Message template, selected fields        | Pass-through               | Redact secrets; bounded output                     |
| **End / Return**     | Control   | Optional output mapping                  | Final workflow output      | Explicit successful termination                    |

**Recommended MVP order:** Manual Trigger → Set → If/Else → HTTP Request → Log → End, then Webhook, Filter, Delay, Schedule.

### Tier 2 — Valuable extensions

| Node                          | Purpose                     | Engineering challenge                                         |
| ----------------------------- | --------------------------- | ------------------------------------------------------------- |
| **JSON Schema Validate**      | Reject invalid payloads     | Versioned schemas and helpful errors                          |
| **Switch**                    | Multiple conditional routes | Deterministic first-match / default semantics                 |
| **Merge**                     | Join branches               | Join policy, skipped branches, partial failures               |
| **For Each**                  | Process array elements      | Bounded fan-out, per-item retries, concurrency                |
| **Wait for Webhook**          | Pause until external event  | Durable correlation IDs, expiration, authentication           |
| **PostgreSQL Query / Upsert** | Read/write structured data  | Parameterization, credential isolation, transaction semantics |
| **Email / Notification**      | Send a message              | At-least-once effects, provider idempotency                   |
| **Rate Limit**                | Throttle downstream actions | Distributed tokens and fairness                               |
| **Error Handler**             | Route failed steps          | Error typing, recovery boundaries                             |
| **Subworkflow**               | Reuse workflows             | Version pinning, recursion limits, trace linkage              |

### Tier 3 — Only if core engine is solid

- GitHub event/action node; Slack message node; Airtable-like table node; CSV parse/serialize; batch aggregation; human approval node; AI API request node with explicit cost/rate controls.
- **Code node:** Do not ship initially. If added, execute in an isolated process/container with strict CPU, memory, network, filesystem, and time limits. A `vm` context alone is not a security sandbox.

## 5. Workflow model

A workflow is a directed graph with one trigger node and one or more terminal paths. v1 graphs must be acyclic. Each edge connects a named output port to a named input port.

```ts
type NodeKind =
	| "manualTrigger"
	| "webhookTrigger"
	| "scheduleTrigger"
	| "set"
	| "filter"
	| "ifElse"
	| "httpRequest"
	| "delay"
	| "log"
	| "end";

interface WorkflowNode {
	id: string;
	kind: NodeKind;
	config: Record<string, unknown>;
	position: { x: number; y: number };
}

interface WorkflowEdge {
	id: string;
	from: { nodeId: string; port: string };
	to: { nodeId: string; port: string };
}

interface WorkflowDefinition {
	schemaVersion: 1;
	id: string;
	version: number;
	nodes: WorkflowNode[];
	edges: WorkflowEdge[];
}
```

### Validation rules

- Exactly one trigger for v1; trigger has no incoming edges.
- Every node ID and edge ID unique; all references valid.
- Graph acyclic; all nodes reachable from trigger or flagged as disconnected.
- Node port compatibility enforced by node registry.
- Every reachable nonterminal path eventually ends; branch outputs explicit.
- Required config fields validated; secrets referenced by ID, never embedded in exported JSON.
- Published versions immutable; editing creates a draft and a new published version.

## 6. Execution semantics

### Run and step state machines

```text
Workflow run:
  queued -> running -> succeeded
                   -> failed
                   -> canceled
                   -> waiting -> running

Node attempt:
  pending -> running -> succeeded
                     -> failed_retryable -> scheduled_retry -> running
                     -> failed_terminal
                     -> skipped
```

**Semantics:** At-least-once execution of work after crash recovery. External side effects may be repeated unless the action or destination supports idempotency. Never advertise exactly-once external effects.

- Run binds to an immutable workflow version and an immutable trigger payload.
- Each node receives a JSON input envelope and produces a JSON output envelope.
- Branch nodes choose one named output; unselected branches are marked skipped.
- Workers claim eligible steps through a durable queue/lease mechanism.
- Each claim has a lease expiry and fencing token/attempt number; stale workers cannot commit state after another worker reclaims it.
- State transition and enqueue of downstream work must be atomic (same DB transaction or transactional outbox).
- Delays and retry timers persist as timestamps, not in-memory timeouts.
- Cancellation prevents new steps from starting; in-flight side effects may still complete and must be reflected honestly.

### Retry policy

```ts
interface RetryPolicy {
	maxAttempts: number; // e.g. 3 total attempts
	initialDelayMs: number;
	multiplier: number; // exponential backoff
	maxDelayMs: number;
	jitter: "none" | "full";
	retryOn: string[]; // e.g. timeout, 429, 5xx
}
```

Retry only errors classified as transient. Persist each attempt's status, timestamps, error category, and next retry time. Honor `Retry-After` when appropriate. Cap attempts and total run lifetime.

### Idempotency

- Trigger dedupe: unique `(workflowId, triggerSource, externalDeliveryId)` where available.
- Step execution key: stable `(runId, nodeId, logicalInvocation)`.
- Pass idempotency keys to supported external APIs; for unsupported destinations, warn that duplicates remain possible.
- Store request intent and result metadata; never store plaintext credentials in run logs.
- “Retry step” and “rerun workflow” must be distinct user actions with clear semantics.

### Parallelism (v1)

- Different independent branches may run concurrently, subject to per-workflow and global limits.
- No cyclic dependencies; v1 can avoid Merge until branch-join semantics are explicitly designed.
- For `For Each` later, enforce item count and concurrency caps.

## 7. Expression and data mapping system

Support safe references such as:

```text
{{ trigger.body.customerId }}
{{ nodes.fetchCustomer.output.email }}
{{ env.PUBLIC_BASE_URL }}
```

- Parse a constrained expression grammar; **do not use `eval` or `new Function`**.
- Require a referenced upstream node to have executed on the current path.
- Distinguish missing, null, and empty string.
- Provide editor autocomplete and static validation for known output schemas.
- Avoid accidental secret interpolation into logs or publicly visible outputs.

## 8. API and UI

### Pages

- **Workflow list:** name, latest version, last run, success rate.
- **Canvas editor:** node palette, typed ports, drag/connect, configuration inspector, validation errors.
- **Run history:** searchable runs, status, trigger, duration, version.
- **Run inspector:** highlighted execution path, per-step attempts, input/output previews, retry timeline, sanitized errors.
- **Credentials:** create/update secrets, connection status, never reveal saved secret values.

### Representative endpoints

```text
POST   /api/workflows
GET    /api/workflows/:id
PUT    /api/workflows/:id/draft
POST   /api/workflows/:id/publish
POST   /api/workflows/:id/runs
GET    /api/runs/:runId
GET    /api/runs/:runId/steps
POST   /api/runs/:runId/cancel
POST   /api/hooks/:webhookToken
GET    /api/node-types
```

Validate all payloads and authorize workflow access on the server. Webhook URLs should use unguessable tokens and optionally signed payload verification; protect against replay.

## 9. Recommended technology stack

| Layer                 | Choice                           | Reason                                  |
| --------------------- | -------------------------------- | --------------------------------------- |
| Frontend              | React / Next.js, TypeScript      | Strong UI ecosystem                     |
| Canvas                | React Flow / `@xyflow/react`     | Node graph editing                      |
| API                   | NestJS or Fastify                | Typed backend, structured modules       |
| Worker                | Node.js TypeScript process       | Shared node contracts                   |
| Persistence           | PostgreSQL                       | Durable run state, transactions, leases |
| Queue                 | PostgreSQL job table initially   | Avoid extra infrastructure for MVP      |
| Cache / rate limiting | Redis later                      | Only when required by measurement       |
| Validation            | Zod                              | Workflow and node config schemas        |
| Tests                 | Vitest + Playwright              | Engine and UI coverage                  |
| CI                    | GitHub Actions                   | Repeatable checks                       |
| Deployment            | Render (web + worker + Postgres) | Demonstrates real service configuration |

**Architecture:** A modular monolith with separate API and worker processes sharing the database is enough. Avoid premature microservices.

```text
React canvas -> API -> PostgreSQL (definitions, runs, steps, jobs)
                    ^
                    |
               Worker process -> external services
                    |
             persisted retries / timers
```

## 10. Persistence model

Suggested tables:

- `workflows(id, owner_id, name, created_at)`
- `workflow_versions(id, workflow_id, version, definition_json, published_at)`
- `workflow_drafts(workflow_id, definition_json, updated_at)`
- `runs(id, workflow_version_id, status, trigger_payload, started_at, finished_at, cancellation_requested_at)`
- `step_executions(id, run_id, node_id, status, input_json, output_json, next_attempt_at)`
- `step_attempts(id, step_execution_id, attempt_no, lease_token, started_at, finished_at, error_code, sanitized_error)`
- `jobs(id, step_execution_id, available_at, claimed_by, lease_expires_at, lease_token)`
- `trigger_deliveries(workflow_id, source, delivery_id, run_id, unique...)`
- `credentials(id, owner_id, provider, encrypted_secret, created_at)`

Indexes: runnable jobs by `(available_at, lease_expires_at)`, run steps by `(run_id, node_id)`, workflow versions unique `(workflow_id, version)`, webhook delivery dedupe unique key.

For durable dispatch, claim rows with `FOR UPDATE SKIP LOCKED` or equivalent, in short transactions. Use DB time for lease calculations. Avoid holding a transaction open during HTTP calls.

## 11. Security requirements

- SSRF protection for HTTP nodes: deny loopback, link-local, cloud metadata IPs, and private networks by default; revalidate DNS resolution and redirects; consider network-level egress restrictions. A string-only URL allowlist is insufficient.
- Limit request and response size, redirects, timeout, and allowed methods.
- Encrypt credentials at rest using an externally supplied encryption key; never expose in exports or logs.
- Redact authorization headers, cookies, tokens, and configured sensitive fields.
- Validate webhooks; rate-limit triggers; cap workflow runs and concurrency.
- Sanitize HTML/Markdown displayed in run inspector.
- Separate application-user authorization from the permissions of external workflow credentials.
- For a public demo, use a restricted sandbox with mocked HTTP endpoints or an allowlisted domain; don't expose arbitrary outbound HTTP execution anonymously.

## 12. Observability and operational behavior

Track run throughput, queue depth, lease expirations, retry counts, node latency, error categories, and worker heartbeat. Use structured logs with `runId`, `stepId`, `attemptId` and trace/correlation IDs. Support graceful shutdown: stop claiming work, finish or relinquish leases, and resume safely after restart.

## 13. Testing plan

**Unit:** DAG validation, node schemas, expression parsing, branching, retry classification, backoff/jitter, state machine transition guards.

**Integration:** PostgreSQL transactions, worker claiming, duplicate webhook deliveries, concurrent workers, lease expiration, cancellation, delayed resume, version pinning.

**Fault injection:** kill worker after external action but before DB commit; simulate timeout/429/500; disconnect DB; restart scheduler; confirm no lost steps and document duplicate-side-effect limitations.

**End-to-end:** create workflow, connect nodes, publish, execute, inspect logs, retry failure, export/import.

**Property tests:** generated DAGs remain acyclic after validation; scheduler never executes a node before all required predecessors complete.

## 14. Roadmap

### Phase 1 — Engine without canvas (1–2 weekends)

- Versioned workflow JSON, DAG validator, manual trigger, Set, If/Else, Log, End, Postgres-backed run/step state, worker.
- Done: CLI/API can execute and recover a simple workflow after worker restart.

### Phase 2 — Actions and reliability (2 weekends)

- HTTP node, retries, delay, durable leases, webhook trigger, idempotency, run inspector API.
- Done: simulated transient failures recover; duplicates are controlled/documented.

### Phase 3 — Visual product (1–2 weekends)

- React Flow editor, node palette, config inspector, validation feedback, run history/step trace.
- Done: create, publish, run, and debug a workflow without editing JSON.

### Phase 4 — Scheduling and polish (1–2 weekends)

- Schedule trigger, timezone handling, credential management, public demo restrictions, CI, documentation, screenshots.
- Done: deployed example workflows run reliably with restart recovery.

### Stretch

- Merge, Switch, For Each, JSON Schema Validate, PostgreSQL Upsert, notifications, Wait for Webhook, error handlers, per-workflow concurrency controls, execution replay with mocked external effects.

## 15. Acceptance criteria

- Visual editor supports at least the six foundational nodes and can publish valid acyclic workflows.
- Each run is tied to a specific immutable workflow version.
- Retry and delay survive process restarts.
- Every attempt appears in a sanitized execution trace.
- Duplicate webhook deliveries do not create duplicate runs when a stable delivery ID is provided.
- A failed worker lease is reclaimable without two workers committing the same step transition.
- External side-effect guarantees are accurately documented.
- Tests cover crash recovery, concurrency, and invalid graph configurations.

## 16. Portfolio narrative

TinyFlow showcases workflow modeling, typed plugin/node APIs, durable orchestration, Postgres concurrency, idempotency, secure integrations, observability, and a polished React-based visual editor. The project should explicitly document what it **does not** guarantee, especially around external exactly-once side effects.
