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
- OAuth flows and refresh tokens for external services (decided on 2026-12-10). A credential is a secret the user enters, in the first place an API key.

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
  queued -> canceled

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
- Credentials (decided on 2026-12-10, not built): `{{ credentials.<name> }}` is a reference to a credential by its name, not a value. It is accepted only in a node field that is declared for secrets, such as a header of the HTTP node, and the name is written out, not computed. A credential's name has the shape of a node's name, is unique for its owner, and cannot be changed after the credential is created. Details in [system-design.md §12.2](system-design.md#122-credentials).

## 8. API and UI

### Pages

- **Workflow list:** name, latest version, last run, success rate.
- **Canvas editor:** node palette, typed ports, drag/connect, configuration inspector, validation errors.
- **Run history:** searchable runs, status, trigger, duration, version.
- **Run inspector:** highlighted execution path, per-step attempts, input/output previews, retry timeline, sanitized errors.
- **Credentials:** create/update secrets, connection status, never reveal saved secret values.
    - Creating a credential asks for a name, the API key, and the host or hosts of the service it is for (for example `api.stripe.com`). The hosts are required: a credential is only ever attached to a request for one of them, over `https`. A host is an exact name; there are no patterns for subdomains.
    - The name is what a workflow uses to refer to the credential (`{{ credentials.stripe_live }}`). It is made of letters, digits, and underscores, is unique for its owner, and cannot be changed after creation; the form says so.
    - The list shows name, hosts, and dates. Where a node's configuration offers a credential, its hosts are shown with it.
    - The hosts can be edited, and the form asks for the secret again. The reasons are in [system-design.md §12.2](system-design.md#122-credentials) (decided on 2026-12-10).
    - A credential cannot be deleted while the latest published version of a workflow that is not archived names it. The refusal lists those workflows. Older versions, drafts, and runs under way do not hold a credential back; a step that needs a deleted credential fails with an error that says so. Replacing the secret is always possible.
    - API keys are the one kind of credential for now; the design leaves room for other kinds.

### HTTP API

The HTTP API is the only way to manage and start workflows. The visual editor, `curl`, and the end-to-end tests all go through it, so it is built in its own roadmap phase (Phase 2), before the nodes and the editor that depend on it. Conventions, the data model changes, and the decisions that were made are in [system-design.md §11](system-design.md#11-api-surface). The Phase 1 and Phase 2 endpoints below exist since 2026-12-04; what they do, with a `curl` walk-through and its output, is in [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md).

Every route under `/api` requires a session, except the webhook receiver. A user sees only their own workflows and runs. Validate all payloads and authorize workflow access on the server.

#### Already in place (Phase 1)

| Endpoint                                                | Purpose                                             |
| ------------------------------------------------------- | --------------------------------------------------- |
| `POST /auth/login`, `POST /auth/logout`, `GET /auth/me` | Session cookie login for the admin created by setup |
| `GET /health`                                           | Liveness check                                      |

#### Phase 2: workflows, drafts, and versions

| Endpoint                                   | Purpose                                                                                                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/workflows`                       | List the user's workflows: name, latest published version, when the draft last changed, last run. Paginated.                                                       |
| `POST /api/workflows`                      | Create a workflow with a name and a first draft. A `definition` in the body becomes the draft, which is also how a workflow is imported or duplicated.             |
| `GET /api/workflows/:id`                   | Workflow metadata: name, latest version, draft revision, whether it is archived.                                                                                   |
| `PATCH /api/workflows/:id`                 | Rename, archive, or restore. Archiving keeps the run history; there is no hard delete.                                                                             |
| `GET /api/workflows/:id/draft`             | The editable definition and its revision number.                                                                                                                   |
| `PUT /api/workflows/:id/draft`             | Save the draft. Only its shape is checked, so an unfinished graph can be saved. A save based on an outdated revision is refused instead of overwriting newer work. |
| `POST /api/workflows/:id/draft/validate`   | Check the saved draft for structural errors and return all of them (see [Validation rules](#validation-rules)). Changes nothing.                                   |
| `POST /api/workflows/validate`             | The same check for a definition sent in the body, for edits that are not saved yet. Stores nothing.                                                                |
| `POST /api/workflows/:id/publish`          | Validate the draft and store it as the next immutable version. An invalid draft is refused with the same error list the validate route returns.                    |
| `GET /api/workflows/:id/versions`          | Published versions with their numbers and dates.                                                                                                                   |
| `GET /api/workflows/:id/versions/:version` | The definition of one published version. The run inspector draws a run on this, not on the draft. It is also the export format.                                    |

#### Phase 2: runs

| Endpoint                             | Purpose                                                                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/workflows/:id/runs`       | Manual start: run a published version (the latest unless one is named) with an optional JSON payload. Answers at once with the run ID; the worker executes the run. |
| `POST /api/workflows/:id/draft/runs` | Test run: validate the current draft and run it with the given payload, without publishing. The run is marked as a test and executes a snapshot of the draft.       |
| `GET /api/runs`                      | Run history, newest first. Filters: workflow, status, test or production, time range. Paginated.                                                                    |
| `GET /api/runs/:runId`               | One run: status, test or production, workflow and version, timestamps, trigger payload, final output, and which step failed.                                        |
| `GET /api/runs/:runId/steps`         | The steps of a run with status and timing, and every attempt of each step (number, timing, error code, sanitized error).                                            |
| `GET /api/runs/:runId/steps/:stepId` | One step with its full input and output.                                                                                                                            |
| `POST /api/runs/:runId/cancel`       | Request cancellation. No further step starts; a step that is already running may finish, and its result is recorded.                                                |
| `POST /api/runs/:runId/rerun`        | "Rerun workflow": a new run with the same trigger payload, on the same version or on the latest published one. The original run is not changed.                     |

#### Phase 2: node catalog

| Endpoint              | Purpose                                                                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/node-types` | The node kinds the server can execute: category, input and output ports, and the configuration schema of each as JSON Schema. |

#### Later phases

| Phase | Endpoint                                                                                                     | Purpose                                                                                                                              |
| ----- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| 4     | `POST /api/hooks/:webhookToken`                                                                              | Webhook receiver. No session: the unguessable token is the credential. Optional signature check, size limit, delivery deduplication. |
| 4     | `POST /api/workflows/:id/webhook-token`                                                                      | Create or rotate the webhook token of a workflow.                                                                                    |
| 4     | `PATCH /api/workflows/:id` with `active`                                                                     | Switch the workflow's webhook or schedule trigger off and on again without archiving the workflow.                                   |
| 4     | `GET /api/runs/:runId/logs`                                                                                  | Log records written by the steps of a run, once they are persisted.                                                                  |
| 4     | `POST /api/runs/:runId/steps/:stepId/retry`                                                                  | "Retry step": continue a failed run from the failed step. Needs its own design first (see system design).                            |
| 4     | `GET /api/credentials`, `POST /api/credentials`, `PATCH /api/credentials/:id`, `DELETE /api/credentials/:id` | Credential management, moved here from Phase 6 on 2026-12-10. Create takes a name, the API key, and the allowed hosts; the name cannot be changed afterwards, and changing the hosts takes the key again. Delete is refused while the latest published version of an unarchived workflow names the credential. Responses never contain a secret value. |
| 5     | `POST /api/workflows/:id/versions/:version/restore`                                                          | Copy a published version back into the draft.                                                                                        |
| 5     | `GET /api/runs/:runId/events`                                                                                | Server-Sent Events for run progress. Only if polling turns out to be too slow for the inspector.                                     |
| 6     | `POST /auth/password`                                                                                        | Change the admin password.                                                                                                           |
| 6     | `GET /ready`, `GET /metrics`                                                                                 | Readiness (database reachable) and operational metrics for a deployment.                                                             |

Webhook URLs use unguessable tokens and optionally signed payload verification; protect against replay.

#### Considered and not planned

- **Export and import endpoints.** Reading a version (or the draft) is the export; creating a workflow with a `definition` is the import.
- **Expression preview endpoint.** The expression package has no dependencies and can run in the browser.
- **Hard delete of workflows or runs.** Archiving covers workflows. Removing old runs is a retention job, not a user action.
- **User management and API tokens.** There is one admin, and a session cookie works from `curl`.

## 9. Recommended technology stack

| Layer                 | Choice                           | Reason                                  |
| --------------------- | -------------------------------- | --------------------------------------- |
| Frontend              | React / Next.js, TypeScript      | Strong UI ecosystem                     |
| Canvas                | React Flow / `@xyflow/react`     | Node graph editing                      |
| API                   | Express or Fastify               | Typed backend, structured modules       |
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

The HTTP API (Phase 2) added what [system-design.md §11.6](system-design.md#116-what-phase-2-needs-from-the-data-model) lists: a revision counter on `workflow_drafts` for conflict detection, `archived_at` on `workflows`, a table for the draft snapshot a test run executes (which is also what marks a run as a test), and indexes for run history. Its access hardening added a table of failed logins. The tables as they are today are drawn in [database-diagram.md](database-diagram.md). `credentials` exists since the first migration and is not used yet; what it still needs (a name that is unique for its owner, a kind, the allowed hosts, a key ID) is in [system-design.md §12.2](system-design.md#122-credentials).

For durable dispatch, claim rows with `FOR UPDATE SKIP LOCKED` or equivalent, in short transactions. Use DB time for lease calculations. Avoid holding a transaction open during HTTP calls.

## 11. Security requirements

- SSRF protection for HTTP nodes: deny loopback, link-local, cloud metadata IPs, and private networks by default; revalidate DNS resolution and redirects; consider network-level egress restrictions. A string-only URL allowlist is insufficient.
- Limit request and response size, redirects, timeout, and allowed methods.
- Encrypt credentials at rest using an externally supplied encryption key; never expose in exports or logs.
- Credentials, as decided on 2026-12-10 ([system-design.md §12.2](system-design.md#122-credentials)): the key is never in the database; the API can store a secret and cannot read one back, only the worker can; a credential names the hosts it may be sent to, as exact names, and is attached to no request for another host or over plain `http`, redirects included; a run without a user present (webhook, schedule) uses the credentials of its owner.
- Redact authorization headers, cookies, tokens, and configured sensitive fields.
- Validate webhooks; rate-limit triggers; cap workflow runs and concurrency.
- Sanitize HTML/Markdown displayed in run inspector.
- Separate application-user authorization from the permissions of external workflow credentials.
- Database access: PostgreSQL is not reachable from outside the deployment's private network. The API, the worker, and the migrations connect with roles of their own; only the migration role may change the schema. Connections to a database that is not local use TLS.
- Row-level security: PostgreSQL itself returns and changes only the rows of the user a request was made for, so a query that forgets its owner filter leaks nothing. The owner filters in the queries stay. Details in [system-design.md §12.1](system-design.md#121-database-access).
- Limit failed logins; send the session cookie only over HTTPS unless a local setup opts out.
- For a public demo, use a restricted sandbox with mocked HTTP endpoints or an allowlisted domain; don't expose arbitrary outbound HTTP execution anonymously.

## 12. Observability and operational behavior

Track run throughput, queue depth, lease expirations, retry counts, node latency, error categories, and worker heartbeat. Use structured logs with `runId`, `stepId`, `attemptId` and trace/correlation IDs. Support graceful shutdown: stop claiming work, finish or relinquish leases, and resume safely after restart.

## 13. Testing plan

**Unit:** DAG validation, node schemas, expression parsing, branching, retry classification, backoff/jitter, state machine transition guards.

**Integration:** PostgreSQL transactions, worker claiming, duplicate webhook deliveries, concurrent workers, lease expiration, cancellation, delayed resume, version pinning.

**API:** every route with and without a session, another user's workflow answered like a missing one, malformed and oversized bodies, saving a draft from an outdated revision, publishing and test-running an invalid draft, starting a run twice with the same idempotency key.

**Fault injection:** kill worker after external action but before DB commit; simulate timeout/429/500; disconnect DB; restart scheduler; confirm no lost steps and document duplicate-side-effect limitations.

**End-to-end:** create workflow, connect nodes, publish, execute, inspect logs, retry failure, export/import.

**Property tests:** generated DAGs remain acyclic after validation; scheduler never executes a node before all required predecessors complete.

## 14. Roadmap

### Phase 1 — Engine without canvas (1–2 weekends)

- Versioned workflow JSON, DAG validator, manual trigger, Set, If/Else, Log, End, Postgres-backed run/step state, worker.
- Done: a worker executes a simple workflow and recovers it after a restart. Runs are created through the database layer; the HTTP API follows in Phase 2.

### Phase 2 — HTTP API (1–2 weekends)

- Workflows: list, create, read, rename, archive; read and save the draft with conflict detection; publish; list and read published versions.
- Validation: a route that reports every structural error of a draft (saved or not) without publishing it.
- Manual runs: start a published version from its manual trigger; test-run a draft without publishing; rerun a finished run.
- Run inspection: run history, run detail, steps with their attempts; cancellation, which the worker's writes to the database honor (the worker process itself needed no change).
- Node type catalog.
- Across all routes: ownership checks, one error format, payload limits, pagination.
- Access hardening (added 2026-12-04): database roles of their own for the migrations, the API, and the worker; TLS to a database that is not local; a limit on failed logins; Secure session cookies by default.
- Done: with nothing but `curl` and a session cookie, a user can create a workflow, save and validate a draft, publish it, start it, and read what every step did. A draft with structural errors can be neither published nor run, and the response says why. The API and the worker do this with database roles that cannot change the schema.
- Status (2026-12-04): implemented and under review. The walk-through that shows the criterion, with its output, is in [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md).

### Phase 3 — Row-level security (1 weekend)

Added on 2026-12-04, after a review of what protects the database. It comes before the phases that add tables (webhook tokens, step logs, credentials), so that those are written with policies from the start.

- Policies on every table that holds a user's data, so that the API's database role reads and changes only the rows of the user the request was made for. The API states that user once per transaction; the queries keep their owner filters.
- The paths that run without a user get their own narrow rules: login and session lookup in the API, and the worker.
- A test that fails when a table has no policy, so a table added later cannot be forgotten.
- Done: a query sent with the API's role and without an owner filter returns only the current user's rows, and none when no user is stated. The complete test suite passes with the policies switched on.
- Status (2026-12-09): implemented and under review. The walk-through that shows the criterion in `psql`, with its output, is in [PHASE_3_HANDOFF.md](PHASE_3_HANDOFF.md#the-walk-through); the suite has 2,381 tests and passes as the API's and the worker's roles.

### Phase 4 — Actions and reliability (2 weekends)

- HTTP node, retries with backoff, delay, lease renewal, webhook trigger with its receiver endpoint, idempotency, persisted step logs.
- Done: simulated transient failures recover; duplicates are controlled/documented.
- Credentials for the HTTP node, moved here from Phase 6 on 2026-12-10 so that the node does not ship without authentication: encrypted storage, the worker's use of them, and the credential endpoints. API keys only ([system-design.md §12.2](system-design.md#122-credentials)).
- Also built, decided in the plan: the Filter node (F2), "Retry step" (F3), and fault-injection tests at seams of the worker's store and the database pool (F35).
- Status (2026-12-17): implemented and under review. A 500 answered by the target is retried and the run succeeds; a worker killed in the middle of a request and during a delay is replaced after its lease, with the same idempotency key; a webhook delivery sent twice with one delivery ID gives one run; every attempt is in a sanitized trace with its category; what is guaranteed about side effects is written in one place ([system-design.md §9](system-design.md#what-is-guaranteed-about-side-effects)). The walk-through with its output is in [PHASE_4_HANDOFF.md](PHASE_4_HANDOFF.md#the-walk-through); the suite has 4,520 tests, 4,423 of them from the tree of the phase.

### Phase 5 — Visual product (1–2 weekends)

- React Flow editor, node palette, config inspector, validation feedback, run history/step trace. The editor is a client of the Phase 2 API and adds no workflow logic of its own.
- Done: create, publish, run, and debug a workflow without editing JSON.

### Phase 6 — Scheduling and polish (1–2 weekends)

- Schedule trigger, timezone handling, the page for managing credentials, public demo restrictions, CI, documentation, screenshots. The storage and the endpoints of credentials are built in Phase 4; the page follows [system-design.md §12.2](system-design.md#122-credentials): the user chooses the hosts a credential may be sent to when creating it.
- Done: deployed example workflows run reliably with restart recovery.

### Stretch

- Merge, Switch, For Each, JSON Schema Validate, PostgreSQL Upsert, notifications, Wait for Webhook, error handlers, per-workflow concurrency controls, execution replay with mocked external effects.

## 15. Acceptance criteria

- Visual editor supports at least the six foundational nodes and can publish valid acyclic workflows.
- A workflow can be created, edited, validated, published, started, and inspected through the HTTP API alone.
- The database enforces ownership as well: with the API's database role, a query without an owner filter still returns only the current user's rows.
- Each run is tied to a specific immutable workflow definition: a published version, or for a test run a snapshot of the draft taken when the run started.
- Retry and delay survive process restarts.
- Every attempt appears in a sanitized execution trace.
- Duplicate webhook deliveries do not create duplicate runs when a stable delivery ID is provided.
- A failed worker lease is reclaimable without two workers committing the same step transition.
- External side-effect guarantees are accurately documented.
- Tests cover crash recovery, concurrency, and invalid graph configurations.

## 16. Portfolio narrative

TinyFlow showcases workflow modeling, typed plugin/node APIs, durable orchestration, Postgres concurrency, idempotency, secure integrations, observability, and a polished React-based visual editor. The project should explicitly document what it **does not** guarantee, especially around external exactly-once side effects.
