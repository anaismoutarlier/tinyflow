# TinyFlow — Preliminary System Design

**Status:** Preliminary architecture proposal  
**Architecture:** Modular monolith, separate API and worker processes, PostgreSQL-backed durable execution  
**Primary stack:** Next.js, React Flow, ExpressJS, TypeScript, PostgreSQL

## 1. Architectural overview

Build TinyFlow as a modular monolith deployed as two independently running backend processes: an ExpressJS API server and a workflow worker. A Next.js application provides the visual editor and execution inspector. PostgreSQL is the authoritative store for workflow definitions, execution state, and queued jobs.

**Core principle:** PostgreSQL owns execution state. Workers perform work, but never become the sole source of truth about what happened.

```mermaid
flowchart TD
    UI[Next.js + React Flow\nCanvas, configuration, run inspector] --> API[ExpressJS API\nWorkflow management, triggers, run queries]
    API <--> DB[(PostgreSQL\nDefinitions, runs, steps, jobs)]
    WORKER[Worker process\nScheduling, node executors, retries] <--> DB
    WORKER --> EXT[External APIs / webhooks / notifications]
```

The browser communicates with the API, never directly with the database. Workers connect independently to PostgreSQL and invoke external services when executing nodes.

## 2. Technology choices

| Component          | Technology                         | Rationale                                                |
| ------------------ | ---------------------------------- | -------------------------------------------------------- |
| Frontend           | Next.js, TypeScript                | Workflow editor and dashboards                           |
| Canvas             | `@xyflow/react`                    | Drag-and-drop graph editing                              |
| Backend            | ExpressJS                          | Clear module boundaries and dependency injection         |
| Engine             | Standalone TypeScript package      | Reusable execution semantics                             |
| Worker             | Separate Node.js process           | Durable background execution, horizontal scaling         |
| Database and queue | PostgreSQL                         | Transactions, row locking, durable jobs                  |
| Validation         | Zod                                | Runtime validation for node configuration and graph data |
| Testing            | Vitest, Playwright, Testcontainers | Unit, UI, and database integration testing               |
| Deployment         | Render                             | Web services, background worker, managed PostgreSQL      |

Avoid Redis, RabbitMQ, and Kafka initially. PostgreSQL is sufficient for the first version's queue, scheduling, and retries.

## 3. Monorepo structure

```text
tinyflow/
├── apps/
│   ├── web/                  # Next.js + React Flow
│   ├── api/                  # ExpressJS HTTP server
│   └── worker/               # Background execution process
├── packages/
│   ├── engine/               # Graph traversal and execution semantics
│   ├── nodes/                # Node registry and implementations
│   ├── schemas/              # Shared types and Zod schemas
│   └── database/             # Queries, migrations, transactions
├── docs/
│   ├── architecture.md
│   └── decisions/
└── pnpm-workspace.yaml
```

- `engine` determines what should execute and when.
- `nodes` implements individual node behavior.
- `database` persists workflow and run state.
- `api` validates and authorizes HTTP requests.
- `worker` coordinates durable execution.

## 4. Workflow representation

A workflow is a directed acyclic graph (DAG) with typed nodes and named input/output ports.

```ts
interface WorkflowDefinition {
	schemaVersion: 1;
	id: string;
	version: number;
	nodes: WorkflowNode[];
	edges: WorkflowEdge[];
}

interface WorkflowNode {
	id: string;
	kind: string;
	config: Record<string, unknown>;
	position: { x: number; y: number };
}

interface WorkflowEdge {
	id: string;
	from: { nodeId: string; port: string };
	to: { nodeId: string; port: string };
}
```

The visual editor and engine use the same definition; the engine ignores presentation properties such as node positions. Publishing validates the graph and creates an **immutable version**. Every run references a published version, preventing subsequent edits from changing in-flight execution. The one exception, a test run of a draft, references an immutable snapshot of the draft instead (section 11.4).

**V1 constraints:** Exactly one trigger, no cycles, and no merge nodes.

## 5. Engine components

1. **Graph planner:** Validates the DAG, resolves dependencies, selects eligible downstream nodes, and marks unselected branches skipped.
2. **Job scheduler:** Persists runnable and delayed steps without executing them.
3. **Node executor:** Resolves inputs, validates configuration, invokes the node implementation, and returns a structured result.
4. **Execution state manager:** Validates transitions, records attempts, schedules retries, and atomically creates downstream jobs.

### Example flow

```mermaid
flowchart TD
    A[Webhook Trigger] --> B[Map Fields]
    B --> C{If / Else}
    C -->|true| D[HTTP Request: Priority Alert]
    C -->|false| E[Log: Normal Event]
```

Execution sequence:

1. API authenticates and validates the webhook request.
2. API creates a run tied to an immutable workflow version, persists the trigger payload, and enqueues the initial job in one transaction.
3. Worker claims the Map Fields job and executes it.
4. Worker persists its output and enqueues If / Else in one transaction.
5. If / Else selects one output port; the other branch is marked skipped.
6. The selected node executes.
7. The run succeeds once the active terminal path is complete.

**Critical invariant:** Persisting a step's success and scheduling its downstream jobs must happen atomically. A crash between those operations must not strand a run.

## 6. Node execution contract

```ts
interface NodeExecutionContext {
	runId: string;
	nodeId: string;
	attempt: number;
	idempotencyKey: string;
	signal: AbortSignal;
}

type NodeResult =
	| { type: "success"; output: unknown; selectedPort: string }
	| { type: "skipped"; reason: string }
	| { type: "wait"; resumeAt: Date };

interface NodeDefinition<TConfig> {
	kind: string;
	configSchema: z.ZodType<TConfig>;
	execute(config: TConfig, input: unknown, context: NodeExecutionContext): Promise<NodeResult>;
}
```

A static registry maps node kinds to implementations:

```ts
const registry = new NodeRegistry();
registry.register(manualTriggerNode);
registry.register(mapFieldsNode);
registry.register(ifElseNode);
registry.register(httpRequestNode);
registry.register(logNode);
registry.register(endNode);
```

`selectedPort` makes branching explicit (`true` or `false` for If / Else). Nodes should not mutate graph definitions or execution tables directly; the engine controls transitions.

## 7. PostgreSQL data model

| Table                | Responsibility                               |
| -------------------- | -------------------------------------------- |
| `workflows`          | Workflow identity, ownership, metadata       |
| `workflow_drafts`    | Mutable editable definition                  |
| `workflow_versions`  | Immutable published definitions              |
| `runs`               | Overall execution status                     |
| `step_executions`    | One logical execution per node               |
| `step_attempts`      | Individual attempts, errors, timing          |
| `jobs`               | Durable queue, availability, lease ownership |
| `trigger_deliveries` | Incoming event deduplication                 |
| `credentials`        | Encrypted external-service credentials       |

Separate `step_executions` from `step_attempts`: one HTTP step might need three attempts before succeeding, while the UI still shows one logical step with a three-attempt history.

### Run state machine

```text
QUEUED -> RUNNING <-> WAITING
   |          |
   |          +----> SUCCEEDED
   |          +----> FAILED
   +----------+----> CANCELED
```

A run that is canceled before a worker began its first step goes from `QUEUED` to `CANCELED` without running. A run enters `WAITING` when unfinished work is delayed. Individual attempts have their own running, success, retryable-failure, and terminal-failure states. Centralize transition validation; terminal runs must not become running again.

## 8. Worker claims, leases, and fencing

Workers claim eligible jobs using short PostgreSQL transactions and `FOR UPDATE SKIP LOCKED`.

```sql
WITH claim AS (
  SELECT id
  FROM jobs
  WHERE available_at <= NOW()
    AND (
      lease_expires_at IS NULL
      OR lease_expires_at < NOW()
    )
  ORDER BY available_at, id
  FOR UPDATE SKIP LOCKED
  LIMIT 1
)
UPDATE jobs AS j
SET
  claimed_by = $1,
  lease_expires_at = NOW() + INTERVAL '30 seconds',
  lease_token = j.lease_token + 1
FROM claim
WHERE j.id = claim.id
RETURNING j.*;
```

Commit the claim before performing external work. Start with a configurable bounded worker concurrency, e.g. five jobs per worker.

If Worker A stops responding, its lease expires and Worker B can reclaim the job. If Worker A later wakes up, its completion transaction must verify the current lease token and owner. This **fencing** prevents stale workers from overwriting newer database state.

Fencing does **not** prevent duplicate external side effects; idempotency is a separate concern.

## 9. Retries, delays, and recovery

```ts
interface RetryPolicy {
	maxAttempts: number;
	initialDelayMs: number;
	multiplier: number;
	maxDelayMs: number;
	jitter: "none" | "full";
	retryOn: string[];
}
```

An HTTP node can retry timeouts, 429s, and selected 5xx responses, but should not normally retry 400 or 401 errors.

On retryable failure, atomically:

1. Persist the failed attempt.
2. Calculate the next retry time.
3. Mark the step as awaiting retry.
4. Reschedule the durable job.

Represent long waits as database timestamps, not in-process `setTimeout()` calls.

### Crash after external success

A worker may successfully send an HTTP request, crash before persisting the result, and cause a second worker to retry. The destination may process the request twice.

**Execution guarantee:** At-least-once attempts, not universal exactly-once side effects.

Generate a stable idempotency key for each logical step and forward it to external APIs that support idempotency. Document duplicate-effect risks for APIs that do not. An advanced editor could show idempotency warnings for nodes.

## 10. Inputs, outputs, and expressions

Support restricted references such as:

```text
{{ trigger.body.customerId }}
{{ nodes.fetchCustomer.output.email }}
{{ env.PUBLIC_BASE_URL }}
```

Use a restricted expression parser, **not JavaScript `eval`**. Distinguish missing values, explicit `null`, empty strings, invalid references, and references to skipped/unexecuted nodes.

In v1, references may only target earlier nodes on the active execution path. Store bounded, redactable input/output snapshots for debugging.

## 11. API surface

The HTTP API is the only way to manage and start workflows. The visual editor, `curl`, and the end-to-end tests are all clients of it. It is built in Phase 2, before the nodes and the editor that depend on it. The endpoint list with one line per route is in [spec.md §8](spec.md#http-api); this section describes how the routes behave and what they need from the rest of the system.

> **Status (2026-12-04): implemented, under review.** Proposed on 2026-11-29; the decisions in [11.8](#118-decisions) were approved as recommended on 2026-12-01. Everything in sections 11.1 to 11.6 was built in Phase 2 and is tested; the text was corrected wherever the implementation settled a detail. What the code does, with a `curl` walk-through and its output, is in [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md). Section 11.7 lists what later phases add.

### 11.1 Role and layering

- The API validates, authorizes, reads, and writes. It never executes a node, claims a job, or changes the state of a step. Starting a run means inserting the run, its trigger step, and one job in a single transaction (`DatabaseClient.createRun`); a worker does the rest.
- Routes live in one router per resource (`workflows`, `runs`, `nodeTypes`), built like the existing `createAuthRouter`. A handler parses the request, calls one `DatabaseClient` method, and shapes the response.
- SQL stays in `packages/database`. Every query that reads or changes a workflow or a run takes the owner's user ID as a parameter. There is no unscoped variant a route could call by mistake.
- Structural validation is `validateWorkflow(definition, registry)` from `packages/engine`, with the registry filled by `registerBuiltinNodes`. The API process holds a registry for validation and for the node catalog, and never calls `execute`.
- Request and response schemas are Zod schemas in `packages/schemas`, so the web app can reuse them in Phase 5.

### 11.2 Conventions

| Topic         | Rule                                                                                                                                                                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth          | Everything under `/api` sits behind `requireAuth`, except `POST /api/hooks/:webhookToken` (Phase 4). `/auth/*` and `/health` stay where they are.                                                                                                               |
| Ownership     | A workflow belongs to `workflows.owner_id`; a run belongs to the owner of its workflow. A resource of another user is answered exactly like a missing one: `404`. So is an ID that is not a UUID.                                                               |
| Errors        | `{ "error": "<message>", "code": "<CODE>", "details": [...] }`. `error` stays a string, so the existing auth responses remain valid; `code` is what clients branch on; `details` is optional.                                                                   |
| Status codes  | `400` malformed request (Zod issues in `details`). `401` no session. `404` unknown or not owned. `409` the request is fine but the resource is in the wrong state. `413` body too large. `422` the draft has structural errors (validator errors in `details`). `429 RATE_LIMITED` with a `Retry-After` header, at the login only: too many failed logins from the client's address (§12.1). |
| Success codes | `200` read or update. `201` with a `Location` header for a created workflow or version. `202` for a created run, because nothing has executed yet, and for a cancel that waits for a step to end (§11.4).                                                                                                           |
| Collections   | `{ "<plural>": [...], "nextCursor": "<opaque>" \| null }`, with `?limit=` (default 50, at most 200) and `?cursor=`. Keyset pagination on `(created_at, id)`, so a list stays stable while runs are being created. The steps of a run are the exception: all of them in one answer (§11.4).                                               |
| Body limits   | Workflow definitions up to 1 MB. Trigger payloads up to 256 KiB, the limit a step output already has (`LIMITS.nodeOutputBytes`), checked with the same `findJsonProblem` the executor uses. A payload with a `__proto__` key is refused. The statuses are in §11.4. |
| Browsers      | Mutating routes accept only `Content-Type: application/json`, and the session cookie is `SameSite=Lax`. The API sends no CORS headers: in Phase 5 the web app reaches it through a same-origin proxy.                                                           |
| Progress      | Clients poll `GET /api/runs/:runId`. Server-Sent Events are considered only if polling proves too slow for the inspector.                                                                                                                                       |

### 11.3 Workflows, drafts, and versions

| Endpoint                                   | Behavior                                                                                                                                                                                                                                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/workflows`                       | The user's workflows with name, latest published version number, draft `updatedAt`, and the last run (status and time). Archived workflows only with `?archived=true`.                                                                                                              |
| `POST /api/workflows`                      | Body `{ name, definition? }`. Inserts the workflow and its draft in one transaction. Without a definition the draft is empty (`nodes: []`, `edges: []`), which is a valid shape and an invalid structure. `201`.                                                                    |
| `GET /api/workflows/:id`                   | Metadata only: name, latest version, draft revision, `archivedAt`. The definition is fetched separately because it can be large.                                                                                                                                                    |
| `PATCH /api/workflows/:id`                 | Body `{ name?, archived? }`. An archived workflow keeps its versions and runs, can still be read, and refuses new runs, saves, and publishes with `409 WORKFLOW_ARCHIVED`.                                                                                                          |
| `GET /api/workflows/:id/draft`             | `{ definition, revision, updatedAt }`.                                                                                                                                                                                                                                              |
| `PUT /api/workflows/:id/draft`             | Body `{ definition, revision }`. The definition must parse with `WorkflowDefinitionSchema` (`400` otherwise). The update is `... WHERE revision = $given`; no row updated means someone saved in between: `409 DRAFT_CONFLICT` with the current revision. Returns the new revision. |
| `POST /api/workflows/:id/draft/validate`   | Runs the validator on the saved draft. Always `200` with `{ valid, errors }`: an invalid draft is a successful answer to the question.                                                                                                                                              |
| `POST /api/workflows/validate`             | Body `{ definition }`. Same answer for a definition that is not saved. Needs a session, but no workflow.                                                                                                                                                                            |
| `POST /api/workflows/:id/publish`          | Body `{ revision? }`. In one transaction: lock the workflow row, read the draft (`409 DRAFT_CONFLICT` if a revision was given and no longer matches), validate (`422 WORKFLOW_INVALID`), insert the version with `max(version) + 1`. `201 { version, publishedAt }`.                |
| `GET /api/workflows/:id/versions`          | `{ version, publishedAt }` per version, newest first. Paginated.                                                                                                                                                                                                                    |
| `GET /api/workflows/:id/versions/:version` | `{ version, publishedAt, definition }`.                                                                                                                                                                                                                                             |

Notes:

- **The server owns `id` and `version` inside a definition.** `definition.id` must equal the workflow ID in the URL (`400 VALIDATION_FAILED` at `["definition", "id"]` otherwise); on create, the server writes the new ID into the definition, which is what makes import and duplication work. `definition.version` in a draft is ignored: a draft is always stored with version `0`, and the number is set when publishing.
- **Unknown keys inside a definition are dropped, not refused.** The request body itself is strict (an unknown top-level key is a `400`). A key the schema does not know inside the definition, a node, a node's `position`, or an edge is left out of what is stored. A node's `config` is kept as sent.
- **What PostgreSQL cannot store is a `400 VALIDATION_FAILED`:** a NUL character or an unpaired surrogate in the name or anywhere in the definition, a `__proto__` key, nesting deeper than 64 levels. The issue names the body field, and its message says where inside it the problem is.
- **Saving.** A conflict carries the current revision as `details: [{ "revision": n }]`. An archived workflow answers `409 WORKFLOW_ARCHIVED` whatever the revision. An archived workflow can still be renamed and restored. A `PATCH` that changes nothing (`{}`) is a `400`.
- **The list.** `?archived=true` returns only the archived workflows; without it, only the others. The last run includes test runs and is `{ id, status, mode, createdAt }` with `mode` `published` or `test`. A `limit` outside 1 to 200, a `cursor` the API did not hand out, and an unknown query parameter are a `400`.
- **The draft stays after publishing.** It remains the editable copy. Publishing an unchanged draft creates another version; this is not deduplicated. A publish changes nothing but the list of versions: the draft keeps its revision, its `updatedAt`, and `version: 0`, and the workflow's `updatedAt` does not move.
- **Publishing.** The body is empty, `{}`, or `{ revision }`. Refusals come in this order: `404`, `409 WORKFLOW_ARCHIVED`, `409 DRAFT_CONFLICT` (with `details: [{ "revision": n }]`, as on a save), `422 WORKFLOW_INVALID` with the list the validate route returns as `errors` in `details`. The answer is `201 { version, publishedAt }` with `Location: /api/workflows/:id/versions/:version`. The row lock is `FOR NO KEY UPDATE`: a publish and a save, an archive, a start of a run, or another publish wait for each other (a start locks the same row `FOR SHARE`, see §11.4). The lock leaves the foreign-key lock of an insert into `runs` or `draft_snapshots` alone. `publishedAt` is the time the version was written under that lock, so a higher version is never dated earlier.
- **Validating the saved draft** takes no body or `{}`, and is allowed on an archived workflow, because it changes nothing. A stored draft that does not parse with `WorkflowDefinitionSchema` is a `500` on validate and on publish; a draft written through the API cannot be in that state.
- **Versions.** The list is paged like every collection: `{ versions, nextCursor }`, newest first, with `limit` and `cursor`. Its cursor is not interchangeable with the cursor of another list. A version's `definition` is the draft as it was, with `version` set to the version's number. In the path, only digits without a leading zero up to 2,147,483,647 name a version; anything else, and a version that does not exist, is a `404` "Version not found" on the caller's own workflow. Versions of an archived workflow can still be read.
- **The unique key `(workflow_id, version)` is the backstop** for two publishes at the same moment; the row lock is what normally prevents them.
- **The database package does not depend on the engine.** The publish route passes the validator in (`publishDraft(owner, id, { revision, validate })`); it runs inside the transaction, on the draft that transaction read.

#### Validation

A definition is checked at three levels, and the API reports them differently on purpose.

| Level     | What is checked                                                                                                               | Checked by                               | Reported as                                                                          |
| --------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------ |
| Shape     | It is a workflow document at all: `schemaVersion`, UUIDs, node and edge fields, node name syntax.                             | `WorkflowDefinitionSchema` (Zod)         | `400 VALIDATION_FAILED`. Such a document cannot be saved as a draft.                 |
| Structure | One trigger, no cycles, no unreachable nodes, valid edges and ports, no joins, node configs parse, references point upstream. | `validateWorkflow(definition, registry)` | Data: `{ valid, errors }` from the validate routes; `422` from publish and test run. |
| Run time  | Whether the data a run sees matches what the expressions expect (a field that is missing, a condition that is not a boolean). | The nodes, when they execute             | A failed step in the run.                                                            |

A draft may be structurally invalid, because it is work in progress. A published version and the snapshot of a test run never are.

The validator collects every error instead of stopping at the first, and each error says where it is:

```json
{
	"valid": false,
	"errors": [
		{ "code": "UNREACHABLE_NODE", "nodeId": "…", "message": "…" },
		{ "code": "INVALID_NODE_CONFIG", "nodeId": "…", "message": "…" },
		{ "code": "INVALID_TARGET_PORT", "edgeId": "…", "message": "…" }
	]
}
```

The codes are those of `GraphValidator`: `NO_TRIGGER`, `MULTIPLE_TRIGGERS`, `TRIGGER_HAS_INCOMING`, `DUPLICATE_NODE_ID`, `DUPLICATE_NODE_NAME`, `DUPLICATE_EDGE_ID`, `INVALID_EDGE_SOURCE`, `INVALID_EDGE_TARGET`, `CYCLE_DETECTED`, `UNREACHABLE_NODE`, `MULTIPLE_INCOMING_EDGES`, `UNKNOWN_NODE_KIND`, `INVALID_NODE_CONFIG`, `INVALID_REFERENCE`, `INVALID_SOURCE_PORT`, `INVALID_TARGET_PORT`. They are part of the API contract from Phase 2 on: the editor attaches them to nodes and edges.

### 11.4 Runs

| Endpoint                             | Behavior                                                                                                                                                                                                                                                   |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/workflows/:id/runs`       | Body `{ payload?, version? }`. Runs the latest published version, or the one that is named. Refused with `409` when the workflow is archived (`WORKFLOW_ARCHIVED`), has no published version (`NOT_PUBLISHED`), or its trigger is not a manual trigger (`TRIGGER_NOT_MANUAL`), and with `404` when the named version does not exist. Otherwise `202 { runId, status: "queued", mode: "published" }`. |
| `POST /api/workflows/:id/draft/runs` | Body `{ payload?, revision? }`. Checks the revision if one is given (`409 DRAFT_CONFLICT`), validates the draft (`422 WORKFLOW_INVALID`), stores a snapshot of it, and creates a run on the snapshot, all in one transaction. `202 { runId, status: "queued", mode: "test" }`. |
| `GET /api/runs`                      | The caller's runs across all their workflows, newest first, paged. Filters `workflowId`, `status`, `mode`, `createdAfter`, `createdBefore`. Returns summaries: `{ id, workflowId, workflowName, version, mode, status, rerunOfRunId, createdAt, startedAt, finishedAt, cancellationRequestedAt }`. |
| `GET /api/runs/:runId`               | The summary plus `payload`, `outputs` (one entry per End step that succeeded), and `failedStep`: for a failed run the node, error code, and sanitized error of the step whose failure ended it.                                                          |
| `GET /api/runs/:runId/steps`         | `{ steps }`, all of them, not paged. Per step: `{ id, nodeId, nodeName, nodeKind, status, createdAt, startedAt, finishedAt, attempts }`, an attempt being `{ attemptNo, status, startedAt, finishedAt, errorCode, error }`. Attempts are inline; a step has at most a handful. Inputs and outputs are left out here. |
| `GET /api/runs/:runId/steps/:stepId` | One step with `input` and `output`. `404` "Step not found" for a step the run does not have.                                                                                                                                                               |
| `POST /api/runs/:runId/cancel`       | No body. Answers with the run's summary: `200` when the run is canceled at once or was already canceled, `202` when a step is still executing and the run is canceled once it has ended. `409 RUN_FINISHED` when the run already succeeded or failed. See "Canceling a run, in detail" below. |
| `POST /api/runs/:runId/rerun`        | Body `{ version?: "same" \| "latest" }`, default `"same"`. A new run with the stored trigger payload and a link to the run it repeats. The original run is not touched. `409 RUN_NOT_FINISHED` while the run is queued, running, or waiting. `202` with the body of a start. |

**Manual start and test run are different things.** A manual start runs something that was published, and it is the workflow's real trigger: it is only allowed when the trigger node is a `manualTrigger`. A test run executes the draft as it is right now and stands in for whatever trigger the draft has, with a payload written by hand. That keeps a webhook-triggered workflow (Phase 4) from being started through a side door, while it can still be tried out before it is published.

**A test run still executes an immutable definition.** The draft can change one second after the run started, so the run cannot point at the draft. Starting a test run copies the draft into a `draft_snapshots` row, and the run references that row instead of a published version. The worker reads the definition from whichever of the two the run references and needs no other change.

**A test run is a real run.** It goes through the same queue and the same worker, and its side effects are real. Nothing is mocked. What "test" changes is that no version is created and that the run is labeled, so run history and statistics can leave it out.

**Repeated starts.** A client may send an `Idempotency-Key` header with a start. The key is stored in `trigger_deliveries` (source `api`) in the transaction that creates the run; a second request with the same key returns the first run instead of creating another. This uses the table that webhook deduplication will use in Phase 4.

**Starting a run, in detail.** The three routes that start a run (manual start, test run, rerun) follow the same rules:

- **The answer** is `202 { runId, status: "queued", mode }` on all three, with `mode` `published` or `test`. There is no `Location` header; the ID is in the body.
- **The request is checked before anything is looked up:** the body (strict, as everywhere), then the payload, then the `Idempotency-Key` header. A bad request is a `400` or `413` whether or not the workflow or run exists. An ID in the path that is not a UUID is a `404` before that, as on every route.
- **The payload** may be any JSON value. A missing payload and `null` both mean "no payload" and are stored as SQL `NULL`; a manual trigger then starts from its `defaultPayload`, or from `{}`. A payload PostgreSQL cannot store (a NUL character, an unpaired surrogate, a `__proto__` key, nesting deeper than 64 levels) is a `400 VALIDATION_FAILED` at `["payload"]`. One of more than 262,144 bytes as UTF-8 JSON is a `413 PAYLOAD_TOO_LARGE`. One with both problems is a `400`. The limit is the limit of a node's output, because the payload becomes the output of the trigger node: what a start accepts, a worker can run.
- **The order of the refusals** after the request: `404`, then a repeated key (see below), then the state. Manual start: `409 WORKFLOW_ARCHIVED`, `409 NOT_PUBLISHED`, `404` "Version not found" for a named version the workflow does not have, `409 TRIGGER_NOT_MANUAL`. A workflow that was never published answers `NOT_PUBLISHED` also when a version is named. Test run: `409 WORKFLOW_ARCHIVED`, `409 DRAFT_CONFLICT` with `details: [{ "revision": n }]`, `422 WORKFLOW_INVALID` with the list the validate route returns. Rerun: `409 WORKFLOW_ARCHIVED`, `409 RUN_NOT_FINISHED`, `409 NOT_PUBLISHED` (only with `"latest"`).
- **The idempotency key** has 1 to 255 characters; an empty or longer header is a `400 VALIDATION_FAILED` at `["Idempotency-Key"]`. A key is unique per workflow and shared by the three routes. A request with a key that was used before is answered `200` with the body of a start: the run that key started, its current status, and its `mode`, which shows what kind of start it was. The body of the repeated request is not compared with the first one and not used. The repeated key is answered after the `404` and before the state checks, so a retry of a start that succeeded gets its run back even when the workflow was archived or the draft changed since. The key is written last in the transaction: a start that is refused leaves no key behind. Of several requests with one key at the same moment, one is answered `202` and the others `200`, with the same run.
- **Rerun.** The body is empty, `{}`, or `{ version }`. `"same"` runs what the run executed: its version, or for a test run the same snapshot, as a test run again (no new snapshot is taken). `"latest"` runs the latest published version, also for a test run, and is then a `published` run. The payload is copied from the original in SQL and not checked again. The new run links to the run named in the path, also when that run is itself a rerun. A run is finished when it succeeded, failed, or was canceled. The kind of the trigger is not checked: a rerun repeats a run that existed. A run that does not exist, one of another user's workflow, and an ID that is not a UUID are a `404` "Run not found".
- **Locks.** Each start is one transaction that locks the workflow row `FOR SHARE`, as a save does. A start therefore waits for an archive, a restore, or a publish in flight, and then sees its result: a start that waited for a publish runs the version that publish created. Starts do not wait for each other unless they carry the same key, and a manual start or a rerun does not wait for a save. A test run also locks the draft row `FOR SHARE`: a test run and a save wait for each other, so no save changes the draft between its validation and the copy into `draft_snapshots`. A rerun reads its run after it has the lock and does not lock the run.
- **A stored version or snapshot that cannot be started** (it does not parse with `WorkflowDefinitionSchema`, or it does not have exactly one trigger node) is a `500`, logged, and nothing is stored. A version published through the API cannot be in that state.
- **The database package still does not depend on the engine.** The routes pass in the function that names the trigger node of a stored definition (`findTrigger`), and for a test run the validator, as a publish does. Both run inside the transaction. What a trigger kind is, is defined once, in the engine (`findTriggerNodes`).

**Reading runs, in detail.** The four `GET` routes change nothing and take no lock. Each is answered from one statement, so a run is never shown half before and half after a step finished.

- **A run** is `{ id, workflowId, workflowName, version, mode, status, rerunOfRunId, createdAt, startedAt, finishedAt, cancellationRequestedAt }`. `workflowName` is the name the workflow has now. `version` is the number of the version the run executes and `null` for a test run; `mode` is `test` when the run references a snapshot. `startedAt` is `null` while the run is queued, `finishedAt` until it succeeded, failed, or was canceled. `cancellationRequestedAt` is the time a cancel was first asked for and `null` for a run nobody asked to cancel; it stays once the run is `canceled`.
- **The list** holds the runs of every workflow of the caller, archived ones included, newest first, as `{ runs, nextCursor }` with `limit` and `cursor` (§11.2). The filters narrow it and combine: `workflowId`, `status` (one of the six), `mode` (`published` or `test`), `createdAfter` (the moment itself is included), `createdBefore` (it is not). A time is ISO 8601 with `Z` or an offset; a date without a time, a time without a zone, and a date that does not exist are a `400`. In a URL the `+` of an offset is written `%2B`. A `workflowId` that is not a UUID is a `400`, like any bad parameter, and so is a parameter the route does not know. A `workflowId` of a workflow that does not exist or belongs to someone else matches no run: the answer is an empty page, not a `404`.
- **The detail** adds three fields. `payload` is what the run was started with, `null` for none. `outputs` is `[{ nodeId, nodeName, output }]` with one entry per End step that succeeded, in the order of the steps; a run that is still running has the ones so far, and a failed run keeps the ones it has. `failedStep` is `{ id, nodeId, nodeName, nodeKind, errorCode, error }`, or `null` unless the run is `failed`.
- **The step that failed is the one whose failure ended the run.** When a run fails, the steps that were waiting for a retry or were abandoned are closed as `failed_terminal` too, so a failed run can hold several. The one that is reported has a last attempt that is `failed_terminal`, finished at the moment the run did (one transaction writes both), and does not carry the code `ATTEMPT_ABANDONED`. `errorCode` and `error` are those of that attempt. The error was sanitized by the worker before it was stored and is at most 1,000 characters long.
- **Node name and kind** come from the definition the run executed, its version or its snapshot, and are read from the stored JSON without parsing it as a workflow. `nodeName` is `null` for a node without a name; name and kind are both `null` for a node the stored definition does not hold. A run whose stored definition is unreadable (the worker fails it with `WORKFLOW_INVALID`) can therefore still be read; these routes never answer `500` for what was stored.
- **A step** is `{ id, nodeId, nodeName, nodeKind, status, createdAt, startedAt, finishedAt, attempts }`. `startedAt` is the start of its first attempt and `null` for a step that never ran. `finishedAt` is the time it became `succeeded`, `skipped`, or `failed_terminal`, and `null` before. The steps of a branch that was not taken are in the list as `skipped`, without attempts. Steps come in the order they were created; steps that were created together have the same `createdAt`.
- **An attempt** is `{ attemptNo, status, startedAt, finishedAt, errorCode, error }`, listed by `attemptNo`. `status` is `running`, `succeeded`, `failed_retryable`, or `failed_terminal`. A step that is waiting for a retry is `failed_retryable`, as its last attempt is; neither has ended the run.
- **The step list is not paged**, the one exception to the collection rule: a run has at most one step per node, and a run view wants all of them. It takes no query parameter; any is a `400`.
- **The step detail** adds `input` and `output`, `null` for none. On a run of the caller, a step ID that is unknown, is not a UUID, or belongs to another run is a `404` "Step not found". A run that does not exist or belongs to someone else is "Run not found" on all four routes, whatever the step ID.
- **Known limit: the list across workflows has no index.** `runs (workflow_id, created_at DESC, id)` serves the list of one workflow. Without `workflowId`, the runs of the caller's workflows are read and sorted for every page. Measured on 200,000 runs of two owners: about 20 ms for a page across workflows, 0.2 ms for a page of one workflow. An index on `runs (created_at DESC, id DESC)` would help only while one owner holds most of the runs; an owner column on `runs` is what a deployment with many owners would need. Neither is part of Phase 2.

**Cancellation.** An endpoint that only set `runs.cancellation_requested_at` would promise something the system does not do, so the phase includes the other half:

1. `cancelRun` takes the run lock (the same lock order as every other transition: run, then job), sets `cancellation_requested_at`, removes the jobs that no worker holds, and closes their steps: `skipped` for a step that never ran, `failed_terminal` for one that was waiting for a retry. If no job is left, the run becomes `canceled` in the same transaction.
2. A step that a worker is executing at that moment is allowed to finish. Its transaction records the real result, creates no downstream steps, and moves the run to `canceled` when it removed the run's last job. If the step fails, it is not retried.
3. The step's side effect may already have happened. The step shows `succeeded` inside a `canceled` run, which is the honest picture.

**Canceling a run, in detail.**

- **The request** has no body, or `{}`; any key is a `400 VALIDATION_FAILED`, checked before the run is looked up. An `Idempotency-Key` header is not read: a cancel can be repeated as it is. An ID in the path that is not a UUID is a `404` before that, as on every route.
- **The answer** is the run as the list shows it. `200`: its status is `canceled`, by this request or an earlier one. `202`: a worker is still executing a step; the run keeps the status it had (`queued` or `running`) and has `cancellationRequestedAt` set. A client polls `GET /api/runs/:runId` until the status is `canceled`.
- **The refusals,** after the request: `404` "Run not found" for a run that does not exist or belongs to someone else, then `409 RUN_FINISHED` for a run that succeeded or failed, with a message that names the status ("Run has already succeeded and cannot be canceled") and no `details`. Nothing is written for a refused cancel. A run of an archived workflow can be canceled: archiving refuses saves, publishes, and starts, and stopping a run stays possible.
- **A repeated cancel** while the run is still stopping is a `202` again, and `cancellationRequestedAt` keeps the first time. It closes the jobs whose lease has ended since, so it can be the request that finishes the cancel. Once the run is `canceled` the answer is `200` with the same body every time, and nothing changes.
- **A run nobody is working on** is canceled at once, and `finishedAt` equals `cancellationRequestedAt`. A queued run that no worker took has a `skipped` trigger step and no `startedAt`. Between two steps, the step that was next becomes `skipped`. A step that was waiting for a retry becomes `failed_terminal`; its last attempt stays `failed_retryable`, with its error.
- **A step that succeeds after the cancel** keeps its output, and its attempt is `succeeded`. No row is created for any node after it: no next steps, and no `skipped` rows for a branch that was not taken. The step list ends where the run stopped. The run becomes `canceled` also when that step was the last one of the run; `outputs` then holds the output of an End step in a canceled run.
- **A step that fails after the cancel** records its real error and is `failed_terminal`, whether or not the error could have been retried. The run is `canceled`, not `failed`, and `failedStep` stays `null`: that failure did not end the run. The step list shows the error.
- **A job that was claimed but not begun** is refused when its worker calls `beginAttempt`: the job is removed, and the step is `skipped` if it never ran and `failed_terminal` if it had earlier attempts. A run that was `queued` stays `queued` until then and never becomes `running`.
- **Several branches in flight.** The run becomes `canceled` in the transaction that removes its last job: the cancel itself, or the `beginAttempt`, `completeStep`, or `failStep` of the last worker that held one. A `canceled` run therefore never has a step still executing. `finishedAt` is the time of that transaction.
- **A job whose lease has ended** counts as held by nobody, as when a run fails: the job is removed, the attempt is closed with the code `ATTEMPT_ABANDONED`, and the step is `failed_terminal`. A worker that is alive but past its lease gets a `FencingError` at its write, and its result is dropped. Every write of a worker on a run with a cancel requested closes such jobs too, so a dead branch does not keep the run waiting for a second request.
- **A worker that died while its lease is live** leaves the run with a cancel requested and its old status until the lease ends. Then a worker that claims the job is refused, or a repeated cancel removes it. With no worker running, the repeated cancel is what finishes it.
- **The node that is executing is not interrupted.** Its abort signal fires only when the lease ends, and the worker was not changed for this phase. Interrupting a node belongs with lease renewal in Phase 4.
- **From the request on, the run can only end `canceled`.** No transaction moves it to `succeeded` or `failed`. Until it is `canceled` it is not finished: a rerun of it is a `409 RUN_NOT_FINISHED`. A canceled run can be rerun.
- **Locks.** `cancelRun` is one transaction that locks the run `FOR UPDATE`, as each write of a worker does, and then the jobs. It does not lock the workflow. A cancel and a worker's write on the same run happen one after the other, in either order, and both orders end in `canceled`.

**Rerun and retry step.** Rerun is cheap and safe: a new run, the same payload, an explicit choice between the same version and the latest. "Retry step" (continuing a failed run from the step that failed) is not part of Phase 2. It would move a `failed` run back to `running`, which the run state machine in section 7 forbids, so it needs its own decision in Phase 4.

### 11.5 Node catalog

`GET /api/node-types` returns one entry per node kind in the registry, not per entry in `NodeKindSchema`: a kind without an implementation is not offered.

```json
{
	"nodeTypes": [
		{
			"kind": "ifElse",
			"category": "control",
			"ports": { "inputs": ["default"], "outputs": ["true", "false"] },
			"configSchema": { "type": "object", "properties": { "condition": {} }, "required": ["condition"] }
		}
	]
}
```

`configSchema` is JSON Schema generated from the node's Zod schema. It is a hint for building forms. Rules that JSON Schema cannot express (a condition must be a parsable expression, two `set` fields must not overlap) are only enforced by the validator, which stays the authority. `category` is a new field on `NodeDefinition`.

### 11.6 What Phase 2 needs from the data model

One migration (`004`):

| Change                                                                                                     | Needed for                                                                      |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `workflow_drafts.revision INTEGER NOT NULL DEFAULT 1`, incremented on every save                           | Detecting a save based on an outdated draft                                     |
| `workflows.archived_at TIMESTAMPTZ`                                                                        | Archiving                                                                       |
| `draft_snapshots (id, workflow_id, definition_json, created_at)`                                           | The immutable definition a test run executes                                    |
| `runs.draft_snapshot_id`, `runs.workflow_version_id` becomes nullable, and a check that exactly one is set | Binding a run to a version or to a snapshot, never to both or neither           |
| `runs.workflow_id`, filled from the version for existing rows                                              | Ownership checks and run history per workflow without going through the version |
| `runs.rerun_of_run_id`                                                                                     | Showing that a run repeats another one                                          |
| Indexes: `runs (workflow_id, created_at DESC, id)`, `workflows (owner_id, created_at DESC, id)`            | Run history and the workflow list                                               |

Whether a run is a test run follows from which of the two references is set; there is no separate column that could disagree with it.

New `DatabaseClient` methods, each with tests against a real PostgreSQL: `createWorkflow`, `listWorkflows`, `getWorkflow`, `updateWorkflow`, `getDraft`, `saveDraft`, `publishDraft`, `listVersions`, `getVersion`, `startRun`, `createTestRun`, `rerunRun`, `listRuns`, `getRun`, `listSteps`, `getStep`, `cancelRun`. The three start methods take the owner, the optional idempotency key, and (for a rerun) the run to repeat; `createRun` keeps its Phase 1 signature for the queue tests; the four share one insert. `loadStepContext` changes for snapshots; `beginAttempt`, `completeStep`, and `failStep` change for cancellation.

### 11.7 Endpoints of later phases

| Phase | Endpoint                                            | What it needs                                                                                                                                                                                                                              |
| ----- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 4     | `POST /api/hooks/:webhookToken`                     | Mounted outside `requireAuth` with its own body parser: the raw body is needed to verify a signature, and the size limit differs. Answers `202`. Deduplicates on `trigger_deliveries`. Needs a place to store a hashed token per workflow. |
| 4     | `POST /api/workflows/:id/webhook-token`             | Creates or rotates the token. The token is shown once.                                                                                                                                                                                     |
| 4     | `PATCH /api/workflows/:id` with `active`            | A webhook or schedule trigger fires without a user present, so there must be a way to stop it that is not archiving. Not needed while every start is manual.                                                                               |
| 4     | `GET /api/runs/:runId/logs`                         | A `step_logs` table written by the worker's `NodeLogger`; today log records only go to stdout.                                                                                                                                             |
| 4     | `POST /api/runs/:runId/steps/:stepId/retry`         | A decision on reopening failed runs (see 11.4).                                                                                                                                                                                            |
| 5     | `POST /api/workflows/:id/versions/:version/restore` | Copies a version into the draft and increments the revision.                                                                                                                                                                               |
| 5     | A way to read the definition a test run executed    | A run of a published version names its version, which can be read. A test run references a `draft_snapshots` row that no route returns, and the draft may have changed since. The editor will want to show what a test run ran.            |
| 5     | `GET /api/runs/:runId/events`                       | Server-Sent Events; only if polling is not enough.                                                                                                                                                                                         |
| 6     | `/api/credentials` (list, create, update, delete)   | Encryption key handling; responses carry metadata only. Deleting a credential that a published version references needs a rule.                                                                                                            |
| 6     | `POST /auth/password`, `GET /ready`, `GET /metrics` | Password change; readiness that checks the database; queue depth, lease expirations, and retry counts for a deployment.                                                                                                                    |

Scheduling adds no CRUD: a schedule is the configuration of a `scheduleTrigger` node in a published version, switched on and off with `active`.

Endpoints that were considered and left out (export and import, expression preview, hard delete, user management, API tokens) are listed with the reasons in [spec.md §8](spec.md#considered-and-not-planned).

### 11.8 Decisions

Proposed on 2026-11-29 and approved on 2026-12-01, each as recommended; none is open. The text above follows the recommendation in each row, and the alternatives are kept as the record of what was weighed. The choices the design did not settle (P1 to P6) and the decisions made before each step are in [PHASE_2_PLAN.md §2.2](PHASE_2_PLAN.md#22-new-choices-the-design-does-not-settle) and [PHASE_2_HANDOFF.md §5](PHASE_2_HANDOFF.md#5-the-steps-findings-and-approved-decisions).

| #   | Decision                               | Recommendation                                                                                                                    | Alternative                                                                                                                                                                |
| --- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | Where the API phase goes               | Phase 2, directly after the engine. Actions and reliability, the editor, and scheduling follow it (Phases 4 to 6 since row-level security became Phase 3 on 2026-12-04).                     | After actions and reliability. The webhook trigger and the fault-injection tests would then have no public way to create or start a workflow.                              |
| A2  | What a test run of a draft executes    | A copy of the draft in a `draft_snapshots` table; a run references a version or a snapshot.                                       | (b) Store snapshots as unnumbered rows in `workflow_versions`: no worker change, but every version query must filter them out. (c) No draft runs: publish first, then run. |
| A3  | Which workflows can be started by hand | A manual start requires a `manualTrigger`. A test run may stand in for any trigger kind.                                          | Any published workflow can be started by hand with a payload.                                                                                                              |
| A4  | What a draft save accepts              | Shape only; structure is enforced at publish and test run. A stale revision is refused with `409`.                                | Refuse structurally invalid drafts (unfinished work cannot be saved), or last write wins without a revision.                                                               |
| A5  | Removing workflows                     | Archive through `PATCH`; no hard delete.                                                                                          | `DELETE` that removes the workflow with its versions and run history, refused while a run is active.                                                                       |
| A6  | Cancellation                           | Endpoint and worker support together in Phase 2.                                                                                  | Move both to Phase 4 and ship Phase 2 without a cancel route.                                                                                                              |
| A7  | Rerun and retry step                   | Rerun in Phase 2, linked to the original run. Retry step in Phase 4 after its own design.                                         | Neither in Phase 2, or both.                                                                                                                                               |
| A8  | Error format                           | `{ error, code, details? }` with `error` as a string; `404` for resources of other users; `422` for a structurally invalid draft. | A nested `{ error: { code, message } }`, which changes the existing auth responses and their tests.                                                                        |
| A9  | Config schemas in the node catalog     | JSON Schema generated with `zod-to-json-schema` (a new dependency), documented as a hint.                                         | Hand-written field descriptions per node, or only kind and ports in Phase 2 and schemas with the editor.                                                                   |
| A10 | Validate routes                        | Two: the saved draft, and a definition in the body.                                                                               | Only the saved draft; the editor saves before it validates.                                                                                                                |
| A11 | `Idempotency-Key` on run starts        | Support it in Phase 2 on top of `trigger_deliveries`.                                                                             | Leave it out until webhooks need the table.                                                                                                                                |

## 12. Security boundaries

| Risk                                  | Mitigation                                                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| SSRF from HTTP nodes                  | Network egress restrictions, URL validation, deny internal/metadata endpoints                                |
| Leaked secrets in run logs            | Encrypted credentials, structured redaction                                                                  |
| Unauthenticated webhooks              | Unguessable tokens, optional signatures and replay protection                                                |
| Unbounded execution                   | Timeouts, concurrency and payload caps                                                                       |
| Malicious expressions                 | Restricted grammar, no `eval`                                                                                |
| Arbitrary code execution              | No Code node in v1                                                                                           |
| The database reached without the API  | PostgreSQL on a private network only, a password per role, TLS when the database is not local (section 12.1) |
| A compromised API or worker process   | Database roles of their own that cannot change the schema and reach only the tables they need (section 12.1) |
| A query that forgets its owner filter | Row-level security (Phase 3)                                                                                 |
| Password guessing at the login        | bcrypt, one answer for an unknown user and a wrong password, a limit on failed logins (section 12.1)        |

For a public demo, do not allow anonymous users to send arbitrary outbound HTTP requests. Use mocked endpoints or a strict allowlist.

### 12.1 Database access

Reviewed on 2026-12-04, at the end of Phase 2 step 7; this section describes the state after step 8 (access hardening), built the same day. What stands between a caller and the data:

| Layer      | What it does | What it does not do |
| ---------- | ------------ | ------------------- |
| Network    | In `docker-compose.yml` the `postgres` service publishes no port. Only the `api`, `worker`, and `setup` containers reach it, and only `api` publishes one. A connection string with `sslmode=verify-full` encrypts the connection and checks the server's certificate. | A PostgreSQL that runs on the host for development listens on `localhost:5432`; the passwords are then the only protection. TLS is not enforced: a connection string without `sslmode` connects unencrypted, also to a remote host. |
| Credential | Three roles, each with a password of its own from `.env`, which is neither in git nor in the image. The owner of the tables is used by the setup wizard only. The API connects as `tinyflow_api`, the worker as `tinyflow_worker`: no superuser, no schema changes, and only the table privileges listed below. | A service that is given the owner's connection string runs with the owner's rights; it logs a warning at startup and is not refused. Within its tables, a role reads and writes every user's rows. |
| API        | The session check comes before anything else under `/api`. Every `DatabaseClient` method a route calls takes the owner's ID and filters on it. All values are bound parameters. Strict schemas, size limits. | The owner filter is application code. No policy backs it: PostgreSQL would run a query written without it (Phase 3). |
| Login      | bcrypt (cost 12), the same answer and the same bcrypt work for an unknown user and a wrong password, a session token stored only as its SHA-256 hash, an `httpOnly`, `SameSite=Lax`, and `Secure` cookie, and a limit on failed logins per client address. | The limit does not stop an attacker with many addresses. `COOKIE_SECURE=false` takes `Secure` off for `http://localhost`, and nothing checks that it is used only there. |

Two paths to the data are not routes, by design: the worker (its queue methods `claimJob`, `beginAttempt`, `loadStepContext`, `completeStep`, and `failStep` take no owner) and the setup wizard (migrations, role passwords, the admin user). Whoever holds the owner's `DATABASE_URL` has everything; whoever holds the API's or the worker's connection string has the rows of the tables below.

**The roles.** Migration `005_access_hardening.sql` creates `tinyflow_api` and `tinyflow_worker` when they do not exist, without a login, and grants them `USAGE` on the schema and these privileges. It also revokes `CREATE` on the schema from `PUBLIC`.

| Table | `tinyflow_api` | `tinyflow_worker` |
| ----- | -------------- | ----------------- |
| `users` | `SELECT` | none |
| `sessions` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` | none |
| `login_failures` | `SELECT`, `INSERT`, `DELETE` | none |
| `workflows`, `workflow_drafts` | `SELECT`, `INSERT`, `UPDATE` | none |
| `workflow_versions`, `draft_snapshots` | `SELECT`, `INSERT` | `SELECT` |
| `runs` | `SELECT`, `INSERT`, `UPDATE` | `SELECT`, `UPDATE` |
| `step_executions` | `SELECT`, `INSERT`, `UPDATE` | `SELECT`, `INSERT`, `UPDATE` |
| `step_attempts` | `SELECT`, `UPDATE` | `SELECT`, `INSERT`, `UPDATE` |
| `jobs` | `SELECT`, `INSERT`, `DELETE` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` |
| `trigger_deliveries` | `SELECT`, `INSERT`, `UPDATE` | none |
| `credentials`, `schema_migrations` | none | none |

- **Each of the 46 privileges is needed.** Taken away one at a time, every one of them makes tests of the API or the worker suite fail (measured on 2026-12-04). The suites themselves connect as the two roles: `createTestDatabase` hands out a pool for each role besides the owner's, and only seeding uses the owner's. `packages/database/src/__tests__/roles.test.ts` pins the table above, privilege by privilege, and what is refused: schema changes, `TRUNCATE`, creating roles, and every table marked "none".
- **What the grants still allow.** The API's role can cancel runs, which is why it updates `step_executions` and `step_attempts` and deletes `jobs`. Neither role can delete a workflow, a version, a run, or a step; neither can write `users`, so a compromised API cannot create an admin or change a password hash. It can read the password hashes, which the login needs.
- **Roles belong to the server, grants to the schema the migration ran in.** The role names are fixed. Two installations on one PostgreSQL server share the two roles and their passwords. A later migration that adds a table must grant on it; nothing is granted by default.
- **How a role gets its login.** The setup wizard, after the migrations, runs `ALTER ROLE … LOGIN PASSWORD …` for each role whose password it was given (`TINYFLOW_API_DB_PASSWORD`, `TINYFLOW_WORKER_DB_PASSWORD`, or a prompt), on every run, so a second run changes a password. A role without a password is left as it is. The statement carries the password; a server that logs statements logs it. The role that runs the wizard needs `CREATEROLE` (the `postgres` image's user is a superuser). A role password has at least 8 characters from `A–Z a–z 0–9 - . _ ~`, because `docker-compose.yml` puts it into a connection string unchanged.
- **Which connection string a process reads.** The CLI and the migrations: `DATABASE_URL`, the owner's. The API: `API_DATABASE_URL`; the worker: `WORKER_DATABASE_URL`; each falls back to `DATABASE_URL` when its own is not set. Under compose there is no fallback in practice: the file gives each service only its own string and refuses to start without the two passwords. The fallback is for a process started by hand or by another orchestration.
- **The check at startup.** The API and the worker ask PostgreSQL once who they are (`checkRole`) and log a warning when the role is a superuser or may create tables in its schema. They start either way.

**TLS.** No code sets an `ssl` option; the connection string decides. With `pg` 8.23.1, `sslmode=verify-full` means an encrypted connection with the certificate checked against the certificate authorities Node.js trusts, or against `sslrootcert`. The same holds today for `prefer`, `require`, and `verify-ca`, and `pg` warns that its next major version will weaken those three to what libpq does; `verify-full` is therefore the one to write. `sslmode=no-verify` encrypts without checking the certificate. A test pins these readings. No real TLS connection has been made yet; the first is at deployment (Phase 6).

**The limit on failed logins.** `LoginLimiter` in `packages/auth`, on the table `login_failures` (`address`, `failed_at`) of migration `005`:

- Ten failures within fifteen minutes from one client address, then `429 RATE_LIMITED` with `Retry-After` (the seconds until the oldest failure leaves the window) for every login from that address, the right password included. The message is "Too many failed logins from this address. Try again later."; there are no `details`.
- An attempt is recorded before bcrypt runs and deleted with the address's other rows when the login succeeds. Logins that arrive together therefore cannot pass the limit, and a refused login costs no bcrypt work and is not counted, so the block ends fifteen minutes after the tenth failure however often the client tries.
- A body that is not a username and a password is a `400` and is not counted.
- Not per username: with one admin, anyone could lock the admin out by failing on purpose. From another address the admin logs in while the first is blocked.
- Rows older than the window are deleted on every attempt, for all addresses. Every attempt takes one advisory lock for the length of a short transaction; logins are serialized by it, which is fine at ten per address and would not be for a public sign-in.
- **The address** is Express's `req.ip`. `TRUST_PROXY` (a number of proxies or a list of addresses) is handed to Express's `trust proxy`; without it the address is the one that connected, and `X-Forwarded-For` is ignored. `TRUST_PROXY=true` is refused at startup: it would let a client name any address as its own.

**The cookie.** `Secure` unless `COOKIE_SECURE=false`; `NODE_ENV` is no longer looked at. Any other value than `true`, `false`, or empty stops the API at startup. Compose passes the variable through without a default; `.env.example` sets `false` for the quick start on `http://localhost`, and the API logs a warning while it is off.

**Phase 3: row-level security.** The owner check moves into PostgreSQL as a second line behind the filters in the queries, which stay (two independent checks, and the queries remain correct for a role that policies do not apply to).

- **Which tables.** All that hold a user's data. `workflows`, `credentials`, and `sessions` carry `owner_id`. `workflow_drafts`, `workflow_versions`, `draft_snapshots`, `runs`, and `trigger_deliveries` belong to a workflow; `step_executions`, `step_attempts`, and `jobs` belong to a run. `users` holds the password hashes.
- **How the API says who is asking.** Once per transaction, with a transaction-local setting (`set_config(…, true)`), so that a pooled connection never carries one request's user into the next. A policy compares a row's owner with that setting. A transaction that states no user sees no rows.
- **Paths without a user.** The login reads `users` by username and the session check reads `sessions` by token hash before any user is known; the worker has none at all. Each gets a narrow rule of its own.
- **A table cannot be forgotten.** A test reads the catalog and fails for a table without row-level security, so the tables of later phases (webhook tokens, step logs, credentials) get their policies when they are created.

To decide in the plan of that phase, before any code: how a table without `owner_id` gets its policy (a lookup of the parent row in the policy, or an owner column copied onto each table, which costs a migration and buys a cheaper check); whether the worker's role is exempt (`BYPASSRLS`) or gets policies of its own; how login and session lookup work before a user is known; what the methods that are a single statement today do (they run on the pool without a transaction); and what the policies cost on the list queries, measured.

What it will not do: protect against someone who holds the migration role's password, or the worker's if the worker is exempt. It turns "every query must remember the filter" into "a query that forgets it returns nothing".

## 13. Deployment on Render

```mermaid
flowchart TD
    WEB[Next.js Web Service] --> API[ExpressJS API Service]
    API <--> PG[(Managed PostgreSQL)]
    WORKER[Background Worker] <--> PG
```

Begin with one API and one worker. Scaling worker replicas later exercises the lease and concurrency model without redesigning the system.

The API and the worker each connect to the managed PostgreSQL with their own database role, over TLS (section 12.1).

For scheduled workflows, workers can discover due schedules and create runs transactionally, using unique schedule-occurrence keys to deduplicate scheduling.

## 14. Implementation roadmap

The phases are the ones in [spec.md §14](spec.md#14-roadmap). An earlier version of this section split the engine into an in-memory phase and a durable phase; both are covered by Phase 1.

### Phase 1 — Engine and durable execution

- Workflow validation and node registry.
- Manual Trigger, Set, If / Else, Log, and End nodes; restricted expressions.
- PostgreSQL schema and migrations; runs, steps, attempts, and jobs.
- Worker claiming, leases, fencing, restart recovery.

### Phase 2 — HTTP API

- Workflow, draft, and version endpoints; publishing.
- Structural validation of a draft as a route of its own.
- Manual starts, test runs of a draft, rerun, cancellation.
- Run history, run detail, steps with attempts.
- Node type catalog; one error format, ownership checks, limits, pagination.
- Migration `004` and the database queries behind the routes (section 11.6).
- Access hardening, added on 2026-12-04: database roles for the migrations, the API, and the worker; TLS to a database that is not local; a limit on failed logins; `Secure` cookies by default (section 12.1).

### Phase 3 — Row-level security

Added on 2026-12-04 (section 12.1). It comes before the phases that add tables.

- Policies on every table that holds a user's data; the API's role is subject to them.
- The user of a request stated once per transaction; the owner filters stay in the queries.
- Narrow rules for the paths without a user: login, session lookup, the worker.
- A test that fails for a table without a policy, and the complete suite run under the application roles.

### Phase 4 — Real actions and reliability

- HTTP Request, retries with backoff, delays, lease renewal, idempotency.
- Webhook trigger with its receiver endpoint; persisted step logs.
- Fault-injection tests for crash scenarios.

### Phase 5 — Visual editor and debugging

- React Flow editor and node configuration, as a client of the Phase 2 API.
- Publishing, validation feedback, and run history in the UI.
- Step-level traces and error inspection.

### Phase 6 — Scheduling and operations

- Cron triggers and credentials, with the credential endpoints.
- Metrics, readiness, graceful shutdown, deployment.
- Documentation and architectural decision records.

## 15. Recommended architecture decision records

1. **ADR-001:** PostgreSQL job queue instead of Redis/BullMQ.
2. **ADR-002:** Immutable published workflow versions.
3. **ADR-003:** At-least-once execution and idempotency contracts.
4. **ADR-004:** Separate step executions and attempts.
5. **ADR-005:** Lease-based worker claiming with fencing tokens.
6. **ADR-006:** Restricted expressions instead of arbitrary JavaScript.
7. **ADR-007:** No Merge or For Each nodes in v1.
8. **ADR-008:** Modular monolith instead of microservices.
9. **ADR-009:** Separate database roles, and row-level security behind owner-scoped queries.

## 16. Highest-priority engineering invariants

1. **Atomic transitions:** A completed node and its downstream jobs are committed together.
2. **Crash recovery:** A worker can die at any point without permanently losing runnable work.
3. **Consistent semantics:** Branching, skipped paths, retries, and terminal states are deterministic and explainable.

These properties are more important to the portfolio value of TinyFlow than implementing a large catalog of integrations. The target is a credible workflow orchestration system with a polished visual interface—not merely a drag-and-drop demo.
