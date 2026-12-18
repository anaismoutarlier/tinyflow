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

As it stands after Phase 4 (`packages/schemas/src/workflow.ts`):

```ts
interface NodeExecutionContext {
	runId: string;
	nodeId: string;
	attempt: number; // the attempt's number in the trace; continues across a retry of the step
	idempotencyKey: string; // `<runId>:<nodeId>`, the same on every attempt of the step
	signal: AbortSignal; // fires when the lease is lost, a cancel arrives, or the attempt's time is up
	scope: ExpressionScope; // what {{ expressions }} in the config can read
	logger: NodeLogger; // one record at a time, to stdout and to the step's log
	credentials: CredentialResolver; // the secret of a named credential, for one request to one destination
}

type NodeResult =
	| { type: "success"; output: unknown; selectedPort: string | null }
	| { type: "skipped"; reason: string }
	| ({ type: "wait"; output: unknown } & ({ delayMs: number } | { resumeAt: Date }));

interface NodeDefinition<TConfig> {
	kind: NodeKind;
	category: NodeCategory; // trigger, transform, control, utility, action
	configSchema: z.ZodType<TConfig>;
	ports: { inputs: string[]; outputs: string[] };
	references?(config: TConfig): PathReference[]; // the paths the config reads, for validation
	secretFields?: string[]; // the config paths that may name a credential (decision F28)
	credentialProblems?(config: TConfig, credentials: KnownCredential[]): string[]; // a destination written out that a credential does not accept (C4)
	defaultRetry?: RetryPolicy; // the policy of the kind; one attempt when left out (F17)
	execute(config: TConfig, input: unknown, context: NodeExecutionContext): Promise<NodeResult>;
}
```

`registerBuiltinNodes(registry, options?)` fills a registry with the nine kinds that exist, in the order the node catalog lists them: `manualTrigger`, `webhookTrigger`, `set`, `ifElse`, `filter`, `delay`, `httpRequest`, `log`, `end`. The options carry the exceptions of `HTTP_ALLOWED_PRIVATE_HOSTS` (F7), which the HTTP Request node needs; the API and the worker both pass them. `scheduleTrigger` is in `NodeKindSchema` and has no implementation yet (Phase 6).

- **`selectedPort`** makes branching explicit (`true` or `false` for If / Else, `pass` for a Filter). `null` means that the run continues on no port: the steps below are created as `skipped` and the run can still succeed. The End node answers it because it has no port; a Filter whose condition does not hold answers it on purpose (F36).
- **`wait`** ends the step for the node (F21): the output is stored at once, the step becomes `waiting` with its `resume_at` (the database's clock plus `delayMs`, or `resumeAt` itself), and when that time comes a worker creates the next steps from the stored output without calling the node again. A node with several output ports cannot answer `wait`, since no port is stored across it.
- **A node sends the secret it resolves and keeps it nowhere.** `credentials.resolve(name, destination)` is asked once per request a node sends, redirects included; it refuses a destination the credential does not name, and the worker scrubs the resolved values from the step's output, error, and log records before they are stored (section 12.2).
- **Nodes never touch execution state.** They do not mutate graph definitions or execution tables; the engine controls every transition, and the worker decides what a failure means from the error's `category` and the node's retry policy (section 9).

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
| `trigger_deliveries` | Incoming event deduplication: the `Idempotency-Key` of a start, the delivery ID of a webhook request |
| `step_logs`          | What a step said while it ran, and what the worker decided about its attempts (Phase 4) |
| `webhooks`           | One row per workflow with a webhook: the hashed token and the signing secret (Phase 4) |
| `credentials`        | A user's access to external services: metadata in the clear, the secret sealed for the worker's key (Phase 4, section 12.2) |

Separate `step_executions` from `step_attempts`: one HTTP step might need three attempts before succeeding, while the UI still shows one logical step with a three-attempt history. Phase 4 made the split do more work: an attempt carries the category of its error and the time of the retry it led to, a step carries the time it waits until (`resume_at`), the status it was closed from when its run failed (`closed_from`), and the attempt number its latest "Retry step" started after (`attempts_before_retry`); a run records how it was started (`trigger_source`) and when it was last reopened (`reopened_at`). Migrations `009` to `015` added them; every column is in [database-diagram.md](database-diagram.md).

**Every row names its owner.** Each of these tables has an `owner_id`, and so do `draft_snapshots` and `sessions`. `workflows`, `sessions`, and `credentials` had the column from the start; migration `006` (Phase 3) added it to the other eight, `NOT NULL` and filled from the parent row; `step_logs` (migration `011`) and `webhooks` (`014`) were created with it. A composite foreign key ties it to the owner of the parent: a draft, a version, a snapshot, a run, and a trigger delivery to their workflow's; a step to its run's; an attempt and a job to their step's. A row therefore cannot belong to another user than the row above it, and the owner of a row below a workflow cannot be changed. The policies of row-level security compare this one column with the user a transaction has stated (section 12.1), and `runs (owner_id, created_at DESC, id DESC)` is the index behind the run list across workflows (section 11.4). Every column, key, and index is in [database-diagram.md](database-diagram.md).

### Run state machine

```text
QUEUED -> RUNNING <-> WAITING
   |          |  ^
   |          |  | retry step (Phase 4, F34)
   |          +----> SUCCEEDED
   |          +----> FAILED --+
   +----------+----> CANCELED
```

A run that is canceled before a worker began its first step goes from `QUEUED` to `CANCELED` without running. A run is `WAITING` when it has unfinished steps and none of them is running or due (F16): a Delay node's timer, or the backoff before a retry. It is `RUNNING` again when a worker begins the next attempt. Individual attempts have their own running, success, retryable-failure, and terminal-failure states; a step has, beside the statuses of Phase 1, `waiting` (F21). Centralize transition validation; terminal runs must not become running again, with one exception since Phase 4: a `FAILED` run is reopened by "Retry step" (section 11.4, decisions F3 and F34 of [PHASE_4_PLAN.md](PHASE_4_PLAN.md)), on the owner's request and at a step that failed for good. The retry revives, beside the named step, every step the run's end had closed (`closed_from` says which), so a branch the failure cut short runs again, and a step a Filter or If / Else skipped stays skipped. A run reopened that way fails again if a step that failed for good still stands when its work ends (F56). A `CANCELED` run is never reopened.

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

Commit the claim before performing external work. A worker holds up to `WORKER_CONCURRENCY` jobs at a time (5 unless set; decision F11), each with a lease, a signal, and renewals of its own, and claims the next as soon as one ends.

If Worker A stops responding, its lease expires and Worker B can reclaim the job. If Worker A later wakes up, its completion transaction must verify the current lease token and owner. This **fencing** prevents stale workers from overwriting newer database state.

Fencing does **not** prevent duplicate external side effects; idempotency is a separate concern (section 9).

**Lease renewal (Phase 4, F20).** A lease is 30 seconds, and an HTTP request may take two minutes, so the worker renews the lease of a job every third of it while the node runs. `DatabaseClient.renewLease` is one statement: it extends `lease_expires_at` on the database's clock where job, worker, and token still match, and answers whether a cancel was requested for the run. Three answers, three outcomes:

- **No row:** the lease is lost (another worker has the job, or the run is gone). The node's signal is aborted, and nothing the node answers afterwards is recorded; the write would fail the fencing check anyway.
- **A cancel requested:** the signal is aborted with that reason, the attempt is closed as `ATTEMPT_CANCELED` (category `canceled`, which no policy retries), and the run ends `canceled` by the rules of section 11.4. This is what makes a cancel reach a node that is executing; in Phase 2 it waited for the node to end.
- **The database unreachable:** renewal is tried again, after the pause for a storage error and never later than a third of the lease, until the lease ends on the worker's clock; then the signal is aborted and nothing is recorded. The worker counts the lease from when the claim or the renewal was sent, so its idea of the lease ends no later than the database's.

An attempt runs at most `ATTEMPT_TIMEOUT_SECONDS` (300 unless set): then the signal is aborted and the step fails with `ATTEMPT_TIMEOUT`, category `timeout`, which a policy may retry. A node that ignores its signal goes on inside the process until it ends, and its result is dropped. On shutdown the worker claims nothing new, gives the jobs in hand `SHUTDOWN_GRACE_SECONDS` (30), and lets the rest go: their leases run out and the next worker closes the attempt as abandoned and starts the step again. `docker-compose.yml` gives the worker a `stop_grace_period` above that.

`lockRun`, which every write of the worker begins with, tells two cases apart when it finds no run: the job is gone (a lost lease, a `FencingError`) or the job is there and its run cannot be read, which is `RUN_NOT_VISIBLE`, an error that names the worker's policies of migration `008`. The second is a storage error, logged once per lease until the policy is back, and never a failure of the step.

## 9. Retries, delays, and recovery

Built in Phase 4 (decisions F17 to F19, F21, F46 of [PHASE_4_PLAN.md](PHASE_4_PLAN.md)).

```ts
interface RetryPolicy {
	maxAttempts: number; // 1 to 10
	initialDelayMs: number; // 100 ms to 1 h
	multiplier: number; // 1 to 10
	maxDelayMs: number; // up to 1 h
	jitter: "none" | "full";
	retryOn: ErrorCategory[];
}
```

**Every failed attempt has a category beside its code,** stated by the node on the error it throws and stored on the attempt: transient ones (`timeout`, `network`, `rate_limited`, `server_error`) and ones that a retry would only repeat (`client_error`, `validation`, `configuration`, `refused`, `too_large`, `canceled`, `unknown`). Two more are written by the worker and the database alone: `abandoned` (an attempt lost with its worker) and `expired` (the run outlived its life). `retryOn` lists categories, never codes, and may name any category but the last three.

**A policy belongs to a node kind, and a node may override it** within the bounds above (`retry` on a node of a definition; the validator reports `INVALID_RETRY_POLICY`). `httpRequest` has 3 attempts, 1 s, factor 2, at most 60 s, full jitter, on the four transient categories. Every other kind has one attempt: an unknown error in a Set node is a bug, and a retry repeats it (this replaced decision D9 of Phase 1). The HTTP Request node therefore retries timeouts, 429s, and 5xx answers, and not a 400 or a 401.

**On a retryable failure, in one transaction:** the failed attempt is persisted with its category; the time of the retry is computed as `NOW()` plus the delay the worker hands over, so that a worker whose clock is off schedules the same time as one whose clock is right; it is stored on the attempt (`retry_at`) and as the job's `available_at`; the step is `failed_retryable`. A `Retry-After` on a 429 or a 503 is honored when the policy retries the attempt anyway: the wait is the larger of it and the backoff, at most an hour. A run is `waiting` while nothing in it is running or due.

**An attempt lost with its worker does not count against the policy.** The next `beginAttempt` on the job closes it as `ATTEMPT_ABANDONED`, category `abandoned`, and the step is tried again at once, up to `MAX_ABANDONED_ATTEMPTS` (3) such losses per step, then `MAX_ATTEMPTS_EXCEEDED`. Without this, every kind with one attempt would fail its run whenever a worker restarts. A storage error while the worker loads a step's data is treated the same way: nothing is recorded, and the lease runs out.

**A run lives at most `RUN_LIFETIME_DAYS` (30)** from its creation, or from its last "Retry step". A retry or a delay that would end later, and an attempt begun after that day, fail the step with `RUN_LIFETIME_EXCEEDED`, category `expired`; the message keeps the code and the message of the error the attempt had, so the run's `failedStep` says why.

**Long waits are database timestamps, not in-process timers** (F21). A Delay node answers `wait`; the step is parked `waiting` with `resume_at`, its job moves to that time, and whichever worker is alive then finishes the step from the stored output without calling the node. No attempt is spent on waking up, and a worker killed during the wait changes nothing: the walk-through of [PHASE_4_HANDOFF.md](PHASE_4_HANDOFF.md#the-walk-through) shows a delay continuing at its stored time after the only worker was killed and started again.

### What is guaranteed about side effects

This is the one place where it is written down; the README and the handoff point here.

- **At-least-once attempts, not exactly-once effects.** A worker may send a request, die before persisting the result, and a second worker sends the request again once the lease has run out. The destination may process it twice. Nothing in TinyFlow can prevent that; what it does is make the repeat recognizable.
- **The idempotency key is stable.** Every step has `<runId>:<nodeId>`, the same on every attempt of the step, after an abandoned attempt, and after "Retry step"; a rerun is a new run and has a new one. The HTTP Request node sends it as `Idempotency-Key` on `POST`, `PUT`, `PATCH`, and `DELETE` unless the node switches it off or renames the header (F14, F53). A service that honors the header acts once and answers the repeat as it answered the first; a service that ignores it acts twice. Both were asserted in the fault suite (step 11) and shown by hand (the handoff, parts 2 and 3: the target saw the same key twice after a 500 and after the worker was killed mid-request, and acted once).
- **A request that is refused is never sent.** The address rules (section 12), a credential's host list, and a missing credential are checked before anything leaves the worker; such a failure is `refused` or `configuration`, not retried, and has no side effect.
- **The result of a step and the creation of the steps below it are one transaction**, as since Phase 1. A step is never half done from the run's point of view: either its output is stored and its successors exist, or nothing is and the step runs again.
- **A Delay may start again.** A worker lost between the node's answer and the write that parks the step leaves an abandoned attempt; the duration starts over on the next attempt. A Delay has no other effect.
- **A canceled run lets the step that is executing finish**, and its effect may already have happened: the step shows `succeeded` inside a `canceled` run. Since Phase 4 the node is told to stop within a third of a lease (section 8), so most such steps end sooner and record `ATTEMPT_CANCELED`.
- **A retried step repeats its effect only if the first attempt did not record a success.** "Retry step" is allowed only for a step that is `failed_terminal`; a succeeded step is never re-executed by it, and the untaken branches stay as they were.
- **No request leaves the API.** The API validates, seals, and records; every outbound request is the worker's.

The editor of Phase 5 may show a warning on a write to a service that may not honor the key; today the documents carry it.

## 10. Inputs, outputs, and expressions

Support restricted references such as:

```text
{{ trigger.body.customerId }}
{{ nodes.fetchCustomer.output.email }}
{{ env.PUBLIC_BASE_URL }}
```

Use a restricted expression parser, **not JavaScript `eval`**. Distinguish missing values, explicit `null`, empty strings, invalid references, and references to skipped/unexecuted nodes.

In v1, references may only target earlier nodes on the active execution path. Store bounded, redactable input/output snapshots for debugging.

A fourth scope exists since Phase 4: `{{ credentials.<name> }}`. Unlike the three above it does not yield a value. It is a reference to a credential by its name, which only a field a node declares for secrets accepts (`secretFields`; the header values of the HTTP Request node), and which the worker resolves when the request is made (section 12.2). It parses only as `credentials.<name>` alone between the braces, with text around it allowed in the field: a name in brackets, anything below the name, a comparison, a negation, or a default around it is a syntax error, so no data can choose a credential. Anywhere else, a Log node's message included, it is `EXPR_CREDENTIAL_NOT_ALLOWED`; the validator reports it at publish as `CREDENTIAL_NOT_ALLOWED`. A credential's name is fixed when it is created, for that reason. `{{ env.NAME }}` is still refused (decision F12).

## 11. API surface

The HTTP API is the only way to manage and start workflows. The visual editor, `curl`, and the end-to-end tests are all clients of it. It is built in Phase 2, before the nodes and the editor that depend on it. The endpoint list with one line per route is in [spec.md §8](spec.md#http-api); this section describes how the routes behave and what they need from the rest of the system.

> **Status (2026-12-17): implemented, under review.** Proposed on 2026-11-29; the decisions in [11.8](#118-decisions) were approved as recommended on 2026-12-01. Everything in sections 11.1 to 11.6 was built in Phase 2 and is tested; the text was corrected wherever the implementation settled a detail. What the code does, with a `curl` walk-through and its output, is in [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md). Phase 4 added the routes of [11.7](#117-endpoints-of-phase-4-and-later-phases) (the webhook receiver and its two routes, the run's logs, "Retry step", credentials) and changed what the run routes show (attempt categories and retry times, waiting steps); [PHASE_4_HANDOFF.md](PHASE_4_HANDOFF.md) shows them by hand.

### 11.1 Role and layering

- The API validates, authorizes, reads, and writes. It never executes a node, claims a job, or changes the state of a step. Starting a run means inserting the run, its trigger step, and one job in a single transaction (`DatabaseClient.startRun`, `createTestRun`, `rerunRun`, or since Phase 4 `startWebhookRun`); a worker does the rest. The one thing the API seals is a credential's secret, with a key that cannot open it (section 12.2); it sends no request to anyone.
- Routes live in one router per resource (`workflows`, `runs`, `nodeTypes`, and since Phase 4 `webhooks`, `credentials`, and the receiver `hooks`), built like the existing `createAuthRouter`. A handler parses the request, calls one `DatabaseClient` method, and shapes the response.
- SQL stays in `packages/database`. Every query that reads or changes a workflow or a run takes the owner's user ID as a parameter. There is no unscoped variant a route could call by mistake. Since Phase 3 each of these methods also states that user to PostgreSQL at the start of its transaction, and the database shows the transaction no other user's rows (section 12.1).
- Structural validation is `validateWorkflow(definition, registry)` from `packages/engine`, with the registry filled by `registerBuiltinNodes`. The API process holds a registry for validation and for the node catalog, and never calls `execute`.
- Request and response schemas are Zod schemas in `packages/schemas`, so the web app can reuse them in Phase 5.

### 11.2 Conventions

| Topic         | Rule                                                                                                                                                                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth          | Everything under `/api` sits behind `requireAuth`, except `POST /api/hooks/:webhookToken` (Phase 4). `/auth/*` and `/health` stay where they are.                                                                                                               |
| Ownership     | A workflow belongs to `workflows.owner_id`; a run belongs to the owner of its workflow. A resource of another user is answered exactly like a missing one: `404`. So is an ID that is not a UUID.                                                               |
| Errors        | `{ "error": "<message>", "code": "<CODE>", "details": [...] }`. `error` stays a string, so the existing auth responses remain valid; `code` is what clients branch on; `details` is optional.                                                                   |
| Status codes  | `400` malformed request (Zod issues in `details`). `401` no session, or a webhook request whose signature is missing or wrong (`INVALID_SIGNATURE`). `404` unknown or not owned. `409` the request is fine but the resource is in the wrong state. `413` body too large. `415` a body that is not JSON. `422` the draft has structural errors (validator errors in `details`). `429 RATE_LIMITED` with a `Retry-After` header: too many failed logins from the client's address (§12.1), or too many webhook starts of one workflow (§11.7). `503 CREDENTIALS_NOT_CONFIGURED` from the credential routes of an installation without a key (§12.2). |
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
| `GET /api/workflows/:id`                   | Metadata only: name, latest version, draft revision, `archivedAt`, and since Phase 4 `active` and `webhook` (`{ createdAt, rotatedAt, hasSecret }`, or `null` without a token; never the token or the secret). The definition is fetched separately because it can be large.        |
| `PATCH /api/workflows/:id`                 | Body `{ name?, archived?, active? }`. An archived workflow keeps its versions and runs, can still be read, and refuses new runs, saves, and publishes with `409 WORKFLOW_ARCHIVED`. `active: false` (Phase 4) switches the webhook off and nothing else: the workflow refuses webhook starts with `409 WORKFLOW_INACTIVE` and can still be edited, published, and started by hand. |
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

The codes are those of `GraphValidator`: `NO_TRIGGER`, `MULTIPLE_TRIGGERS`, `TRIGGER_HAS_INCOMING`, `DUPLICATE_NODE_ID`, `DUPLICATE_NODE_NAME`, `DUPLICATE_EDGE_ID`, `INVALID_EDGE_SOURCE`, `INVALID_EDGE_TARGET`, `CYCLE_DETECTED`, `UNREACHABLE_NODE`, `MULTIPLE_INCOMING_EDGES`, `UNKNOWN_NODE_KIND`, `INVALID_NODE_CONFIG`, `INVALID_REFERENCE`, `INVALID_SOURCE_PORT`, `INVALID_TARGET_PORT`. They are part of the API contract from Phase 2 on: the editor attaches them to nodes and edges. Phase 4 added four: `INVALID_RETRY_POLICY` (a node's `retry` outside its bounds, F41), `CREDENTIAL_NOT_ALLOWED` (a `{{ credentials.<name> }}` in a field that takes no secret, or with a computed name), `CREDENTIAL_NOT_FOUND` (a name the owner has no credential for), and `CREDENTIAL_HOST_NOT_ALLOWED` (a URL written out whose host and port the credential does not name). The last two need the owner's credentials: the two validate routes read them when the definition names one, and publish and test run take them `FOR SHARE` in their transaction, so no delete passes a publish that names a credential (F29). A URL written out with a loopback, private, link-local, or metadata address is an `INVALID_NODE_CONFIG` of the HTTP Request node unless its `host:port` is an exception of `HTTP_ALLOWED_PRIVATE_HOSTS`, which the API reads for this check alone (F47).

### 11.4 Runs

| Endpoint                             | Behavior                                                                                                                                                                                                                                                   |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/workflows/:id/runs`       | Body `{ payload?, version? }`. Runs the latest published version, or the one that is named. Refused with `409` when the workflow is archived (`WORKFLOW_ARCHIVED`), has no published version (`NOT_PUBLISHED`), or its trigger is not a manual trigger (`TRIGGER_NOT_MANUAL`), and with `404` when the named version does not exist. Otherwise `202 { runId, status: "queued", mode: "published" }`. |
| `POST /api/workflows/:id/draft/runs` | Body `{ payload?, revision? }`. Checks the revision if one is given (`409 DRAFT_CONFLICT`), validates the draft (`422 WORKFLOW_INVALID`), stores a snapshot of it, and creates a run on the snapshot, all in one transaction. `202 { runId, status: "queued", mode: "test" }`. |
| `GET /api/runs`                      | The caller's runs across all their workflows, newest first, paged. Filters `workflowId`, `status`, `mode`, `createdAfter`, `createdBefore`. Returns summaries: `{ id, workflowId, workflowName, version, mode, status, rerunOfRunId, createdAt, startedAt, finishedAt, cancellationRequestedAt }`. |
| `GET /api/runs/:runId`               | The summary plus `payload`, `outputs` (one entry per End step that succeeded), and `failedStep`: for a failed run the node, error code, and sanitized error of the step whose failure ended it.                                                          |
| `GET /api/runs/:runId/steps`         | `{ steps }`, all of them, not paged. Per step: `{ id, nodeId, nodeName, nodeKind, status, createdAt, startedAt, finishedAt, resumeAt, attempts }`, an attempt being `{ attemptNo, status, startedAt, finishedAt, errorCode, errorCategory, error, retryAt }`. Attempts are inline; a step has at most a handful. Inputs and outputs are left out here. |
| `GET /api/runs/:runId/steps/:stepId` | One step with `input` and `output`. `404` "Step not found" for a step the run does not have.                                                                                                                                                               |
| `GET /api/runs/:runId/logs`          | Phase 4. The records of the run's steps, oldest first, paged: `{ logs, nextCursor }` with `stepId`, `level` (that level and above), `cursor`, `limit`. A record is `{ id, stepId, attemptNo, source, level, message, data, createdAt }`, `source` being `node` (what the node logged) or `worker` (a failure with its code and category and the time of the retry, a wait and its end, a cancel, a lost job). Sanitized before it was stored, and scrubbed of the secrets the step used. |
| `POST /api/runs/:runId/cancel`       | No body. Answers with the run's summary: `200` when the run is canceled at once or was already canceled, `202` when a step is still executing and the run is canceled once it has ended. `409 RUN_FINISHED` when the run already succeeded or failed. See "Canceling a run, in detail" below. |
| `POST /api/runs/:runId/rerun`        | Body `{ version?: "same" \| "latest" }`, default `"same"`. A new run with the stored trigger payload and a link to the run it repeats. The original run is not touched. `409 RUN_NOT_FINISHED` while the run is queued, running, or waiting. `202` with the body of a start. |
| `POST /api/runs/:runId/steps/:stepId/retry` | Phase 4 (F34). No body. Reopens a `failed` run at a step that is `failed_terminal`: `202` with the run's summary, `running` again. `404` "Step not found" for a step of another run; `409 RUN_NOT_FAILED` (a run that succeeded, is canceled, or is not over), `409 STEP_NOT_FAILED` (a step that did not fail for good). See "Retry step, in detail" below. |

**Manual start and test run are different things.** A manual start runs something that was published, and it is the workflow's real trigger: it is only allowed when the trigger node is a `manualTrigger`. A test run executes the draft as it is right now and stands in for whatever trigger the draft has, with a payload written by hand. That keeps a webhook-triggered workflow (Phase 4) from being started through a side door, while it can still be tried out before it is published.

**A test run still executes an immutable definition.** The draft can change one second after the run started, so the run cannot point at the draft. Starting a test run copies the draft into a `draft_snapshots` row, and the run references that row instead of a published version. The worker reads the definition from whichever of the two the run references and needs no other change.

**A test run is a real run.** It goes through the same queue and the same worker, and its side effects are real. Nothing is mocked. What "test" changes is that no version is created and that the run is labeled, so run history and statistics can leave it out.

**Repeated starts.** A client may send an `Idempotency-Key` header with a start. The key is stored in `trigger_deliveries` (source `api`) in the transaction that creates the run; a second request with the same key returns the first run instead of creating another. This uses the table that webhook deduplication will use in Phase 4.

**Starting a run, in detail.** The three routes that start a run with a session (manual start, test run, rerun) follow the same rules; the webhook receiver (section 11.7) is the fourth start, shares the insert and the deduplication, and differs only in how it finds the owner and in its own refusals:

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
- **A step** is `{ id, nodeId, nodeName, nodeKind, status, createdAt, startedAt, finishedAt, resumeAt, attempts }`. `startedAt` is the start of its first attempt and `null` for a step that never ran. `finishedAt` is the time it became `succeeded`, `skipped`, or `failed_terminal`, and `null` before. `status` has one value more since Phase 4, `waiting`: a Delay node's step between its node's answer and its time, with `resumeAt` set (`null` on every other step). The steps of a branch that was not taken are in the list as `skipped`, without attempts, and so are the steps below a Filter that stopped the run. Steps come in the order they were created; steps that were created together have the same `createdAt`.
- **An attempt** is `{ attemptNo, status, startedAt, finishedAt, errorCode, errorCategory, error, retryAt }`, listed by `attemptNo`. `status` is `running`, `succeeded`, `failed_retryable`, or `failed_terminal`. A step that is waiting for a retry is `failed_retryable`, as its last attempt is, with `retryAt` the time the database scheduled (F19); neither has ended the run. `errorCategory` is the category of section 9 (`null` on a succeeded attempt), and `ATTEMPT_ABANDONED` with the category `abandoned` is an attempt that was lost with its worker. Attempt numbers continue across "Retry step": the trace of a step holds every attempt it ever had.
- **The step list is not paged**, the one exception to the collection rule: a run has at most one step per node, and a run view wants all of them. It takes no query parameter; any is a `400`.
- **The step detail** adds `input` and `output`, `null` for none. On a run of the caller, a step ID that is unknown, is not a UUID, or belongs to another run is a `404` "Step not found". A run that does not exist or belongs to someone else is "Run not found" on all four routes, whatever the step ID.
- **Two indexes serve the list.** `runs (workflow_id, created_at DESC, id DESC)` serves the list of one workflow, `runs (owner_id, created_at DESC, id DESC)` the list across workflows. Both are read in the order of the list, so a page costs the rows of that page wherever in the list it is. Measured on 200,000 runs of two owners (2026-12-09): 0.2 to 0.3 ms for a page across workflows, 0.1 to 0.2 ms for a page of one workflow. The second index and the owner column it needs came with Phase 3 (migration `006`); at the end of Phase 2 the list across workflows was a known limit, read and sorted in full for every page, at about 20 ms on the same data.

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
- **The node that is executing is told to stop** since Phase 4 (F20): the worker learns of the cancel at its next lease renewal, within a third of a lease, aborts the node's signal, and records `ATTEMPT_CANCELED`. In Phase 2 the node ran to its end. A node that ignores its signal still runs to its end inside the process, and what it answers is dropped. A waiting step (a Delay) is closed by a cancel as a step that waits for a retry is: `failed_terminal`, with its output and its succeeded attempt kept.
- **From the request on, the run can only end `canceled`.** No transaction moves it to `succeeded` or `failed`. Until it is `canceled` it is not finished: a rerun of it is a `409 RUN_NOT_FINISHED`. A canceled run can be rerun.
- **Locks.** `cancelRun` is one transaction that locks the run `FOR UPDATE`, as each write of a worker does, and then the jobs. It does not lock the workflow. A cancel and a worker's write on the same run happen one after the other, in either order, and both orders end in `canceled`.

**Rerun and retry step.** Rerun is cheap and safe: a new run, the same payload, an explicit choice between the same version and the latest. "Retry step" (continuing a failed run from the step that failed) came with Phase 4, after its own decision (F3, F34 to F36 and F54 to F56 of [PHASE_4_PLAN.md](PHASE_4_PLAN.md)): it is the one transition that moves a `failed` run back to `running` (section 7).

**Retry step, in detail.**

- **The request** is `POST /api/runs/:runId/steps/:stepId/retry` with no body. The refusals come in the order run, step, run's state, step's state: `404` "Run not found", `404` "Step not found" (a step of another run, or an ID that is no UUID, before any query), `409 RUN_NOT_FAILED` naming the run's status (a canceled run is not reopened), `409 STEP_NOT_FAILED` naming the step's status. The answer is `202` with the run's summary, `running` again.
- **In one transaction under the run's lock:** the run is `running`, `reopened_at` is set, and `finished_at` is cleared; the named step is `pending` with a new job due now; and every step the end of the run had closed comes back as well (`closed_from` marks them): `pending`, `running`, and `failed_retryable` as `pending` with a job due now (a dropped backoff is not resumed), `waiting` as `waiting` with its job at its time, or now if that has passed. A step a Filter or If / Else skipped has no mark and stays skipped. Two retries at the same moment leave one job.
- **The trace continues.** Attempt numbers go on from where they were, the retry policy and the cap on abandoned attempts count the attempts after the retry (`attempts_before_retry`), and the idempotency key is the same, so a service that honors it recognizes the request (F14). The life of the run counts from `reopened_at`.
- **The definition does not change.** The run executes the version or snapshot it had; a changed definition needs a rerun. A replaced secret does take effect, since a credential is read when the step runs (C5): the handoff shows a run that failed on a wrong key and succeeded once the key was put back and the step retried.
- **A step that completed after its run had failed** (a worker was still executing it when another step failed the run) has its plan recorded as rows born closed: `skipped`, marked `pending`, with their input and no job (F54). A retry revives them like every other closed step, so nothing below such a step is lost. A run that failed before migration `015` has no marks and reopens its named step only.
- **The run can fail again** (F56): when the reopened work ends while another step that failed for good still stands, the run is `failed`, not `succeeded`, and that step is retried in its turn.
- **Reopening is not shown yet:** `reopened_at` is stored and not in the run's summary. The editor of Phase 5 decides whether it wants it.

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

`configSchema` is JSON Schema generated from the node's Zod schema. It is a hint for building forms. Rules that JSON Schema cannot express (a condition must be a parsable expression, two `set` fields must not overlap, the caps and address rules of a URL) are only enforced by the validator, which stays the authority. `category` is one of `trigger`, `transform`, `control`, `utility`, and `action` (the last one came with the HTTP Request node). Since Phase 4 an entry also carries `defaultRetry`, the retry policy of the kind (section 9), and `secretFields`, the config paths that accept `{{ credentials.<name> }}` (`["headers.*"]` for `httpRequest`, `[]` for a kind that sends no secret), so that the editor knows where a credential may be chosen.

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

New `DatabaseClient` methods, each with tests against a real PostgreSQL: `createWorkflow`, `listWorkflows`, `getWorkflow`, `updateWorkflow`, `getDraft`, `saveDraft`, `publishDraft`, `listVersions`, `getVersion`, `startRun`, `createTestRun`, `rerunRun`, `listRuns`, `getRun`, `listSteps`, `getStep`, `cancelRun`. The three start methods take the owner, the optional idempotency key, and (for a rerun) the run to repeat; the three share one insert. (`createRun`, the Phase 1 method that the queue tests used to seed a run, was kept through Phase 2. It names no owner, so it left `DatabaseClient` in Phase 3 and is the test helper `seedRun` in `packages/database/src/testing.ts`.) `loadStepContext` changes for snapshots; `beginAttempt`, `completeStep`, and `failStep` change for cancellation.

### 11.7 Endpoints of Phase 4 and later phases

**Built in Phase 4** (2026-12-11 to 2026-12-17). The decisions are F4, F10, F22, F31 to F34 of [PHASE_4_PLAN.md](PHASE_4_PLAN.md); the credential routes follow section 12.2.

| Endpoint                                                   | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/hooks/:webhookToken`                            | The webhook receiver, mounted before `requireAuth` with a parser of its own that keeps the raw body (JSON, at most 256 KB, a scalar allowed). The token (32 random bytes in base64url) is hashed and looked up through `webhook_lookup`, a function the API's role may call and that answers the workflow, its owner, and the signing secret; the run is then started as that owner, like every other start. It runs the latest published version, whose trigger must be a `webhookTrigger`. The trigger's payload is `{ body, headers, query }` without `authorization`, `proxy-authorization`, `cookie`, and the signature header. **Answers, in this order:** `404` for a token nobody has (or one that does not look like a token, before the body is read); `415`, `413`, `400` for the body; `409 NOT_PUBLISHED`; `409 TRIGGER_NOT_WEBHOOK`; `401 INVALID_SIGNATURE` (the signature is missing or wrong, or the trigger requires one and no secret is stored); `200` with the first run for a delivery handled before; `409 WORKFLOW_ARCHIVED`; `409 WORKFLOW_INACTIVE`; `429 RATE_LIMITED` with `Retry-After`; `202 { runId, status: "queued", mode: "published" }`. |
| The signature                                              | The trigger node's config says whether one is required and how it is read: `signature: { header, prefix?, encoding }` (`hex` or `base64`, a prefix such as `sha256=`). It is an HMAC-SHA256 of the raw body with the workflow's signing secret, compared in constant time; the same JSON with other spacing fails. Signatures over a timestamp (`t=…,v1=…`) are not built (F32).                                                                                                                                                                                                                                                                                                                             |
| Deduplication                                              | The trigger's config names the header that carries the delivery ID (`deliveryIdHeader`); a value of 1 to 255 characters is stored in `trigger_deliveries` with the source `webhook`, and a request with a delivery ID seen before is answered `200` with that run, whatever the state of the workflow is now, also when the two arrive at the same moment. Without the header every request is a run.                                                                                                                                                                                                                                                                                              |
| Limits (F10)                                               | Per workflow, counted in the transaction of the start on the runs with `trigger_source = 'webhook'`: `WEBHOOK_RUNS_PER_MINUTE` (60) and `WEBHOOK_MAX_UNFINISHED_RUNS` (100), settings of the API. `Retry-After` is the time until the oldest counted run leaves the minute, or 60 s for the cap. Requests at the same moment can pass the limit by a few. Manual starts are not counted.                                                                                                                                                                                                                                                                                                                 |
| `POST /api/workflows/:id/webhook-token`                    | Creates or rotates the token: `201 { token, createdAt, rotatedAt }`, the token shown once and stored as its SHA-256. A rotated token stops working at once; the secret stays. A token can be made for a workflow without a version. No route removes a token: `active: false` is the switch.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `PUT /api/workflows/:id/webhook-secret`                    | Body `{ secret }` (16 to 256 printable characters) answers `{ secretSetAt }`; an empty body makes a secret of 43 characters and answers `{ secretSetAt, secret }`, shown once. `409 WEBHOOK_NOT_CREATED` without a token. `DELETE` on the same path removes the secret (`204`, also when there is none).                                                                                                                                                                                                                                                                                                                                                                                            |
| `PATCH /api/workflows/:id` with `active`                   | Section 11.3. A webhook fires without a user present, so there is a way to stop it that is not archiving.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GET /api/runs/:runId/logs`                                | Section 11.4. The `step_logs` table of migration `011`, written by the worker in batches (with each lease renewal, before an attempt's result, and when the job ends), so that an attempt that crashes keeps its records up to the last batch; 100 records of the node per attempt, then one that says the rest was cut; a write that fails never fails the step. stdout keeps receiving every record.                                                                                                                                                                                                                                                                                             |
| `POST /api/runs/:runId/steps/:stepId/retry`                | Section 11.4, "Retry step, in detail".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET`, `POST /api/credentials`; `PATCH`, `DELETE /api/credentials/:id` | Section 12.2. `GET` lists the owner's credentials by name, `POST { name, allowedHosts, secret }` answers `201` with the metadata (`409 CREDENTIAL_NAME_TAKEN`), `PATCH { secret }` or `{ secret, allowedHosts }` replaces the secret (the name cannot be changed, C9), `DELETE` answers `204` or `409 CREDENTIAL_IN_USE` with `details: [{ id, name, version }]` of the workflows whose latest published version names it (C11). The metadata is `{ id, name, kind, allowedHosts, createdAt, updatedAt }` and nothing else; no response and no log line carries a secret. All four answer `503 CREDENTIALS_NOT_CONFIGURED` when the API has no `CREDENTIALS_PUBLIC_KEY`. |

`runs.trigger_source` (`manual`, `test`, `rerun`, `webhook`) records how every run began since migration `014`; the API does not show it yet.

**Later phases.**

| Phase | Endpoint                                            | What it needs                                                                                                                                                                                                                              |
| ----- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 5     | `POST /api/workflows/:id/versions/:version/restore` | Copies a version into the draft and increments the revision.                                                                                                                                                                               |
| 5     | A way to read the definition a test run executed    | A run of a published version names its version, which can be read. A test run references a `draft_snapshots` row that no route returns, and the draft may have changed since. The editor will want to show what a test run ran.            |
| 5     | `GET /api/runs/:runId/events`                       | Server-Sent Events; only if polling is not enough.                                                                                                                                                                                         |
| 5     | `trigger_source` and `reopened_at` in the run's records | Stored since Phase 4 and not shown. The run inspector decides whether it wants them.                                                                                                                                                   |
| 6     | `POST /auth/password`, `GET /ready`, `GET /metrics` | Password change; readiness that checks the database; queue depth, lease expirations, and retry counts for a deployment.                                                                                                                    |
| 6     | A test of a credential's connection                 | The API cannot read a secret, so a test is a job for the worker (F8).                                                                                                                                                                      |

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
| SSRF from HTTP nodes                  | Built in Phase 4 (F25, F48): `http` and `https` only; every address that is not globally reachable is refused (loopback, private ranges, link-local with the metadata address, the documentation and reserved ranges, and the IPv6 forms that carry one of them); a name is refused when any one of its addresses is; the check sits in the connection's lookup, so the address checked is the one connected to, and each redirect is checked again. A URL written out with such an address is refused at publish. The only way around it is `HTTP_ALLOWED_PRIVATE_HOSTS`, exact `host:port` pairs in the environment of both services (F7), which both report at startup. |
| Leaked secrets in run logs            | A credential is a reference in expressions, not a value (section 12.2); the worker scrubs the secrets a step used, by exact value, from its output, error, and log records before they are stored; `redactText` removes what looks like a secret from every log record and error message; the names of response headers are kept and `set-cookie` is stored as `[REDACTED]`; a failed request logs the method, host, and status, never a header value or a path (F50). |
| A credential sent to the wrong place  | Each credential names the hosts it may be sent to; the worker refuses any other, redirects included, before anything is sent (section 12.2) |
| Stored secrets read through the API   | The API holds only the key that seals; the worker holds the one that opens; the API's role cannot read the column (section 12.2)              |
| Unauthenticated webhooks              | A token of 32 random bytes, stored hashed and shown once; an HMAC of the raw body when the trigger requires it; a delivery ID that deduplicates; a switch per workflow; limits per workflow on runs per minute and unfinished runs (section 11.7) |
| Unbounded execution                   | A request takes at most 120 s and an attempt 5 minutes; an answer is read up to 256 KB; a run lives 30 days; a worker holds 5 jobs; 100 log records per attempt; payloads and bodies capped (sections 8, 9, 11.7) |
| Malicious expressions                 | Restricted grammar, no `eval`                                                                                |
| Arbitrary code execution              | No Code node in v1                                                                                           |
| The database reached without the API  | PostgreSQL on a private network only, a password per role, TLS when the database is not local (section 12.1) |
| A compromised API or worker process   | Database roles of their own that cannot change the schema and reach only the tables they need (section 12.1) |
| A query that forgets its owner filter | Row-level security: the API's role is shown only the rows of the user its transaction states (section 12.1)  |
| Password guessing at the login        | bcrypt, one answer for an unknown user and a wrong password, a limit on failed logins (section 12.1)        |

For a public demo, do not allow anonymous users to send arbitrary outbound HTTP requests. The address rules above keep a workflow away from what stands beside the worker, not away from the public internet; an allowlist of hosts for a whole installation is the restriction of Phase 6, to be added on top.

### 12.1 Database access

Reviewed on 2026-12-04, at the end of Phase 2 step 7. This section describes the state after step 8 of that phase (access hardening), built the same day, after Phase 3 (row-level security), finished on 2026-12-09, and after Phase 4 (finished on 2026-12-17), which added two tables, two functions, and the privileges of the two roles on them by the rules of Phase 3. What stands between a caller and the data:

| Layer      | What it does | What it does not do |
| ---------- | ------------ | ------------------- |
| Network    | In `docker-compose.yml` the `postgres` service publishes no port. Only the `api`, `worker`, and `setup` containers reach it, and only `api` publishes one. A connection string with `sslmode=verify-full` encrypts the connection and checks the server's certificate. | A PostgreSQL that runs on the host for development listens on `localhost:5432`; the passwords are then the only protection. TLS is not enforced: a connection string without `sslmode` connects unencrypted, also to a remote host. |
| Credential | Three roles, each with a password of its own from `.env`, which is neither in git nor in the image. The owner of the tables is used by the setup wizard only. The API connects as `tinyflow_api`, the worker as `tinyflow_worker`: no superuser, no schema changes, and only the table privileges listed below. | A service that is given the owner's connection string runs with the owner's rights; it logs warnings at startup and is not refused. A privilege names a table and a command, not rows; the rows are the next layer. |
| Rows       | Row-level security on the fourteen tables that have an `owner_id`. PostgreSQL shows the API's role the rows of the user its transaction has stated and no others, whatever the statement's `WHERE` says, and refuses a row written for another user. With no user stated it shows none. The API's role has no privilege on `users` and `sessions`; seven functions hand it one user, one session, or one webhook at a time, and hand the worker one credential for one run. | It does not check that the stated user is the right one: the API's role can state any user, and the session check is what decides. It does not limit the worker, whose policy reaches every row of its seven tables, and it does not apply to the owner of the tables or to a superuser. |
| API        | The session check comes before anything else under `/api`. Every `DatabaseClient` method a route calls takes the owner's ID, states it to PostgreSQL for its transaction, and filters on it. All values are bound parameters. Strict schemas, size limits. | The session check and the owner filter are application code. A query written without the filter now finds only the stated user's rows; a method that stated the wrong user would have nothing behind it. |
| Login      | bcrypt (cost 12), the same answer and the same bcrypt work for an unknown user and a wrong password, a session token stored only as its SHA-256 hash, an `httpOnly`, `SameSite=Lax`, and `Secure` cookie, and a limit on failed logins per client address. | The limit does not stop an attacker with many addresses. `COOKIE_SECURE=false` takes `Secure` off for `http://localhost`, and nothing checks that it is used only there. |

Two paths to the data are not routes, by design: the worker (its queue methods `claimJob`, `renewLease`, `beginAttempt`, `loadStepContext`, `completeStep`, `parkStep`, `failStep`, `appendStepLogs`, and `credentialForRun` take no owner) and the setup wizard (migrations, role passwords, the admin user, the re-sealing of credentials). Whoever holds the owner's `DATABASE_URL` has everything but the secrets of credentials, which are sealed for the worker's key. Whoever holds the worker's connection string has every user's rows in the worker's seven tables, and through `credential_for_run` the sealed secret of any credential a run's owner has; with the worker's private key as well, every secret. Whoever holds the API's has the rows of each user whose ID they can state, and `login_lookup` answers the ID and the password hash for a username they know; they cannot list the users, the hashes, or the sessions, and cannot read a sealed secret, a webhook token, or a signing secret from the tables.

**The roles.** Migration `005_access_hardening.sql` creates `tinyflow_api` and `tinyflow_worker` when they do not exist, without a login, and grants them `USAGE` on the schema and privileges on the tables. It also revokes `CREATE` on the schema from `PUBLIC`. Migration `007_login_functions.sql` (Phase 3) takes the API's privileges on `users` and `sessions` away again. Phase 4 granted on what it added: `011` (`step_logs`), `012` (`credentials`, per column), `014` (`webhooks`, per column). What the two roles have since:

| Table | `tinyflow_api` | `tinyflow_worker` |
| ----- | -------------- | ----------------- |
| `users`, `sessions` | none (five functions, below) | none |
| `login_failures` | `SELECT`, `INSERT`, `DELETE` | none |
| `workflows`, `workflow_drafts` | `SELECT`, `INSERT`, `UPDATE` | none |
| `workflow_versions`, `draft_snapshots` | `SELECT`, `INSERT` | `SELECT` |
| `runs` | `SELECT`, `INSERT`, `UPDATE` | `SELECT`, `UPDATE` |
| `step_executions` | `SELECT`, `INSERT`, `UPDATE` | `SELECT`, `INSERT`, `UPDATE` |
| `step_attempts` | `SELECT`, `UPDATE` | `SELECT`, `INSERT`, `UPDATE` |
| `jobs` | `SELECT`, `INSERT`, `DELETE` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` |
| `trigger_deliveries` | `SELECT`, `INSERT`, `UPDATE` | none |
| `step_logs` (Phase 4) | `SELECT` | `INSERT` |
| `webhooks` (Phase 4) | `INSERT`, `UPDATE`, `DELETE`; `SELECT` on every column but `token_hash` and `signing_secret` (`webhook_lookup`, below) | none |
| `credentials` (Phase 4) | `INSERT`, `DELETE`; `SELECT` on every column but `encrypted_secret`; `UPDATE` of `allowed_hosts`, `key_id`, `encrypted_secret`, `updated_at` | none (`credential_for_run`, below) |
| `schema_migrations` | none | none |

- **Each privilege is needed.** Migration `005` granted 46. Taken away one at a time, every one of them made tests of the API or the worker suite fail (measured on 2026-12-04). Migration `007` revoked five from the API's role, which left the API 27 and the worker 14; Phase 4 added 6 for the API and 1 for the worker, counted table by table (a privilege on some columns counts as one), which makes 33 and 15. The suites themselves connect as the two roles: `createTestDatabase` hands out a pool for each role besides the owner's, and only seeding uses the owner's. `packages/database/src/__tests__/roles.test.ts` pins the table above, privilege by privilege, and what is refused: schema changes, `TRUNCATE`, creating roles, every table marked "none", and the columns the API's role may not read.
- **What the grants still allow.** The API's role can cancel runs, which is why it updates `step_executions` and `step_attempts` and deletes `jobs`. Neither role can delete a workflow, a version, a run, or a step; neither can read or write `users`, so a compromised API cannot create an admin, change a password hash, or list the users and their hashes. It gets the hash of one user at a time, for a username it names, which the login needs. It can write a credential and never read its secret back, and it can tell that a webhook has a secret (`secret_set_at`) without reading it; the worker reaches a credential only through `credential_for_run`, which answers for the owner of a run that exists, and reaches `webhooks` not at all. `checkRole` does not see a privilege that is granted per column.
- **Roles belong to the server, grants to the schema the migration ran in.** The role names are fixed. Two installations on one PostgreSQL server share the two roles and their passwords. A later migration that adds a table must grant on it; nothing is granted by default.
- **How a role gets its login.** The setup wizard, after the migrations, runs `ALTER ROLE … LOGIN PASSWORD …` for each role whose password it was given (`TINYFLOW_API_DB_PASSWORD`, `TINYFLOW_WORKER_DB_PASSWORD`, or a prompt), on every run, so a second run changes a password. A role without a password is left as it is. The statement carries the password; a server that logs statements logs it. The role that runs the wizard needs `CREATEROLE` (the `postgres` image's user is a superuser). A role password has at least 8 characters from `A–Z a–z 0–9 - . _ ~`, because `docker-compose.yml` puts it into a connection string unchanged.
- **Which connection string a process reads.** The CLI and the migrations: `DATABASE_URL`, the owner's. The API: `API_DATABASE_URL`; the worker: `WORKER_DATABASE_URL`; each falls back to `DATABASE_URL` when its own is not set. Under compose there is no fallback in practice: the file gives each service only its own string and refuses to start without the two passwords. The fallback is for a process started by hand or by another orchestration.
- **The check at startup.** The API and the worker ask PostgreSQL once who they are (`checkRole`) and log a warning for each thing that is wrong with the role. A role that can do too much: a superuser, or a role that may create tables in its schema; and a role that row-level security does not apply to (a superuser, a role with `BYPASSRLS`, the owner of the tables). A process started with only `DATABASE_URL` as the `postgres` user gets both. A role that reaches too little: one with a privilege on a table that has row-level security and no policy for it. PostgreSQL shows such a role no row and reports no error, so a worker in that state would look idle; the warning names the tables. The services start either way.

**TLS.** No code sets an `ssl` option; the connection string decides. With `pg` 8.23.1, `sslmode=verify-full` means an encrypted connection with the certificate checked against the certificate authorities Node.js trusts, or against `sslrootcert`. The same holds today for `prefer`, `require`, and `verify-ca`, and `pg` warns that its next major version will weaken those three to what libpq does; `verify-full` is therefore the one to write. `sslmode=no-verify` encrypts without checking the certificate. A test pins these readings. No real TLS connection has been made yet; the first is at deployment (Phase 6).

**The limit on failed logins.** `LoginLimiter` in `packages/auth`, on the table `login_failures` (`address`, `failed_at`) of migration `005`:

- Ten failures within fifteen minutes from one client address, then `429 RATE_LIMITED` with `Retry-After` (the seconds until the oldest failure leaves the window) for every login from that address, the right password included. The message is "Too many failed logins from this address. Try again later."; there are no `details`.
- An attempt is recorded before bcrypt runs and deleted with the address's other rows when the login succeeds. Logins that arrive together therefore cannot pass the limit, and a refused login costs no bcrypt work and is not counted, so the block ends fifteen minutes after the tenth failure however often the client tries.
- A body that is not a username and a password is a `400` and is not counted.
- Not per username: with one admin, anyone could lock the admin out by failing on purpose. From another address the admin logs in while the first is blocked.
- Rows older than the window are deleted on every attempt, for all addresses. Every attempt takes one advisory lock for the length of a short transaction; logins are serialized by it, which is fine at ten per address and would not be for a public sign-in.
- **The address** is Express's `req.ip`. `TRUST_PROXY` (a number of proxies or a list of addresses) is handed to Express's `trust proxy`; without it the address is the one that connected, and `X-Forwarded-For` is ignored. `TRUST_PROXY=true` is refused at startup: it would let a client name any address as its own.

**The cookie.** `Secure` unless `COOKIE_SECURE=false`; `NODE_ENV` is no longer looked at. Any other value than `true`, `false`, or empty stops the API at startup. Compose passes the variable through without a default; `.env.example` sets `false` for the quick start on `http://localhost`, and the API logs a warning while it is off.

**Row-level security (Phase 3).** PostgreSQL makes the owner check as well, as a second line behind the filters in the queries, which stay: two independent checks, and the queries remain correct for a role that policies do not apply to. Three migrations built it. The tables, the functions, and the policies are listed in full in [database-diagram.md](database-diagram.md#row-level-security), the decisions behind them (R1 to R12) are in [PHASE_3_PLAN.md](PHASE_3_PLAN.md), and [PHASE_3_HANDOFF.md](PHASE_3_HANDOFF.md) shows all of it by hand, with the output.

- **An owner on every table** (migration `006`). The twelve tables that hold a user's data each have an `owner_id` (section 7). A policy is therefore a comparison of one column and looks up no parent row.
- **Login and sessions through functions** (migration `007`). The login reads a user by name and the session check reads a session by its token hash before any user is known, so a policy keyed on a user cannot serve them. The API has no privilege on `users` and `sessions` instead, and calls five functions: `login_lookup`, `session_create`, `session_validate`, `session_destroy`, and `sessions_delete_expired`. Each is `SECURITY DEFINER` with a pinned `search_path` and may be executed by `tinyflow_api` only. Each reaches one row, for the username or the hash it is given; the last one is the exception, deletes the expired sessions of every user, and is not called yet. Phase 4 added two in the same manner: `webhook_lookup(token_hash)` for the API's role (a webhook request arrives with a token and no user, like a login) and `credential_for_run(run_id, name)` for the worker's role, which answers the sealed credential of that name among those of the run's owner.
- **The policies** (migration `008`, and the migrations that created the two tables since). Row-level security is on for the fourteen tables and forced on none. `api_own_rows`, for `tinyflow_api` on thirteen of them: `owner_id` equals the user the transaction has stated. It holds for writing too: an `INSERT` for another user and an `UPDATE` that hands a row to another user are refused. `users` has no policy, as no service role is meant to read it. `worker_all_rows`, for `tinyflow_worker` on the seven tables it has privileges on: every row. The worker takes the next job, whoever it belongs to, and has no user to state.
- **How the API says who is asking.** `DatabaseClient.asUser` begins a transaction with `SELECT set_config('tinyflow.user_id', $1, true)`, and each of the methods that take an owner's ID runs inside it (seventeen after Phase 3, ten more since Phase 4, pinned by `statedUser.test.ts`). The setting lasts for that transaction, so a pooled connection never carries one request's user into the next. A statement outside such a transaction finds no row and can add none; PostgreSQL does not report the first as an error. The webhook receiver finds the owner through `webhook_lookup` first and then starts the run inside `asUser` as that owner.
- **What it does not apply to.** The role that owns the tables (the migrations, the setup wizard, and the five functions run as it), a superuser, and a role with `BYPASSRLS`. The check at startup tells a service that connects as one of them.
- **A table cannot be forgotten.** `packages/database/src/__tests__/catalog.test.ts` has one line per table and per function and compares the whole catalog with its list. It fails for a table that is not listed, for a table of a user's data without row-level security, and for a policy or a function that differs from its line. The two tables of Phase 4 (`step_logs`, `webhooks`) got their policies in the migration that created them, and the test was what asked for their lines. `rls.test.ts` shows what the policies do, table by table, as each role.
- **The tests were tested.** Each policy was dropped in turn, each policy of the API was opened to every row, and row-level security was switched off on each table: 40 changes, with the suites run after each, and every one was noticed. A policy that is opened is noticed by these two files only. The 737 tests of the API pass on such a database, because every query still has its filter.

**What it costs.** Measured on 2026-12-09 on a database built by the migrations, with two users, 80 workflows, 200,000 runs, 400,000 steps, and as many attempts, on a PostgreSQL 16 on the same machine. The first table is the execution time of the statements `DatabaseClient` sends, as `tinyflow_api` with the user stated and as the owner of the tables, to whom no policy applies.

| Statement | `tinyflow_api`, user stated | Owner of the tables |
| --------- | --------------------------- | ------------------- |
| Run list across workflows, a page of 50 | 0.18 – 0.31 ms | 0.15 – 0.18 ms |
| Run list of one workflow, a page of 50 | 0.12 – 0.15 ms | 0.10 – 0.13 ms |
| Steps of one run | 0.17 – 0.23 ms | 0.18 – 0.36 ms |
| Workflow list, 40 workflows | 0.27 – 0.38 ms | 0.21 – 0.28 ms |
| One workflow | 0.06 – 0.10 ms | 0.05 – 0.10 ms |
| The run list with its owner filter taken out | 0.18 – 0.28 ms, the stated user's runs | 52 – 57 ms, the runs of both users |
| `count(*)` of `step_executions` | 46 – 48 ms, counts 200,000 | 14 – 16 ms, counts 400,000 |

- **The queries of the API cost what they cost before,** within a few hundredths of a millisecond. Each reads by a key or a page of an index, and the policy's condition is one more comparison on the rows it reads.
- **A query that forgets its filter is served by the policy,** from the same index (`idx_runs_owner_created`). As the owner of the tables the same statement reads and sorts every run.
- **A statement that reads a whole table pays for every row:** three times as long for half the rows. No statement of the API does that.
- **Stating the user is the cost that shows.** A method that was one statement is four round trips: `BEGIN`, the `set_config`, the statement, `COMMIT`. Through `pg` on the same machine, the median of 2,000 calls: 0.6 to 0.85 ms for one statement on the pool, 1.7 to 1.9 ms for the four, 1.7 to 2.1 ms for `getWorkflow`, 2.4 to 2.9 ms for `listRuns` across workflows. That is 1.0 to 1.2 ms per call of a method. A route that calls two methods pays twice, and a database on another host makes each of the three added round trips as long as the way there.

**What it does not do.** It does not protect against someone who holds the owner's password, and whoever holds the worker's reaches every user's rows in the worker's six tables. It does not check that the API states the right user: the API's role can state any user, and the session check decides whose ID a request carries. It turns "every query must remember the filter" into "a query that forgets it finds the rows of the stated user only, and none when no user is stated".

### 12.2 Credentials

> **Status (2026-12-17): built, under review.** The first five decisions below (C1 to C5) were discussed and agreed on 2026-12-10; C6 to C11 were decided the same day. On the name of a credential the decision changed during that day: it was first a label that could be renamed, with references by ID, and was then taken back. What stands is C9: the name is fixed when the credential is created, and it is what an expression uses. Phase 4 built all of it in its steps 6 and 7 (migrations `012` and `013`; decisions F26 to F30 of [PHASE_4_PLAN.md](PHASE_4_PLAN.md) settle the details) and showed it by hand in [PHASE_4_HANDOFF.md](PHASE_4_HANDOFF.md): a credential created through the API, `psql` as the API's role refused the secret column, a request sent with the secret, a refused host, a replaced secret taking effect on "Retry step", and the keys replaced with `credentials-reseal`. The three points that were open at the end of this section are closed; what remains is under "What it does not do".

A credential is a user's access to an external service. A node inside a workflow uses it for a request it makes, in the first place the HTTP Request node. It is not part of what a trigger receives, and no node hands it to another node.

**Runs without a user present.** A run started by a webhook or a schedule uses its owner's credentials although no one is logged in. Nothing more is needed for that than what Phase 3 built: every run carries its `owner_id`, and the worker finds a credential by its name among those of the run's owner. Publishing a version that names a credential is the owner's consent to its use by the runs of that version. Two things follow from it, and they shape the rest:

- The key that decrypts cannot depend on anything the user knows or holds (a password, a session). The server holds it.
- The secret is used in a run whose input an outsider may control. A webhook's body is whatever its caller sends.

| #   | Decision | What it means |
| --- | -------- | ------------- |
| C1  | Secrets are encrypted in the application, with a key that never enters the database | Authenticated encryption (AES-256-GCM) with a fresh nonce for every write. The credential's ID, its owner, its name (C9), its kind (C7), and its allowed hosts (C4) are part of what is authenticated, so a stored secret cannot be moved to another row, another user, another name, or other hosts. A key ID is stored with the ciphertext, so that the key can be replaced. Not `pgcrypto`: the key would travel inside SQL and reach the server's logs. |
| C2  | The API can store a secret and cannot read one back; only the worker can | A key pair. The API holds the public key and seals a secret with it; the worker holds the private key. In the database the API's role may write a credential and read everything but the secret; the worker's role reads through a function in the manner of `login_lookup`, which hands out a credential only when its owner is the owner of the run it is asked for. |
| C3  | In an expression a credential is a reference, not a value | `{{ credentials.<name> }}` is allowed only in a field that a node declares as one that takes a secret, such as a header or the authentication of the HTTP Request node. Anywhere else it is a validation error at publish and at a test run. The name is written out: it cannot be computed from other data. The worker resolves the reference when the request is made, and `input_json` keeps the unresolved text. |
| C4  | A credential names the hosts it may be sent to | Chosen by the user when the credential is created. The worker attaches a credential only to a request for one of its hosts and does not carry it across a redirect to another host. Changing the hosts means entering the secret again. |
| C5  | A credential is found when a step runs, by its name | The worker looks the name up among the credentials of the run's owner. The secret is never copied into a version, a draft, or a snapshot. Replacing a secret needs no new version. A step whose credential no longer exists fails with an error that says so and gives the name (C11). |
| C6  | Built in Phase 4, with the HTTP Request node | The table's new columns, the keys, the worker's side, the `credentials` scope of the expressions, and the endpoints that create and change a credential. The endpoints come along because nothing else can seal a secret: the API holds the public key, and the API is the only way in. The page for managing credentials stays with the later phases. |
| C7  | One kind of credential for now, the API key, and room for others | An API key is one secret string. A credential records its kind, and what is sealed is a small document whose fields belong to the kind. Another kind (a username with a password, a header with its name) is then a new entry with its own fields and its own way of being attached to a request; the table, the encryption, and the credentials that exist do not change. |
| C8  | A host is an exact name, and a credential travels over `https` only | No patterns for subdomains: `api.example.com` does not cover `eu.api.example.com`. A request over plain `http` gets no credential. |
| C9  | The name of a credential is fixed when it is created, and it is what an expression uses | It has the shape of a node's name (a letter or an underscore, then letters, digits, and underscores; decision D3 of Phase 1), so that it stands in a path: `credentials.stripe_live`. It is unique among the credentials of its owner. It cannot be changed afterwards: definitions contain it, and published versions and snapshots never change. The row keeps its ID, which the API's paths use and no definition contains. |
| C10 | OAuth with refresh tokens is outside the scope of the project | The worker never writes a secret. A token that a user obtained elsewhere can be stored as an API key, and is replaced by hand when it expires. |
| C11 | A credential cannot be deleted while the latest published version of a workflow that is not archived names it | The delete is refused, and the answer lists those workflows. Nothing else holds a credential back: older versions, drafts, snapshots of test runs, and runs that are under way do not. What still needs the credential after the delete fails when its step runs (C5). Replacing the secret is always allowed. |

**C1 and C2 together: what is stored.** The secret is encrypted with a key made for that one write, and that key is encrypted for the worker's public key. The database holds the result, the key ID, and the metadata (name, kind, hosts, timestamps) in the clear. Three properties are wanted:

- **A copy of the database gives no secret.** That covers a backup, a dump, a replica, and whoever holds a database password, including the owner's.
- **A compromised API gives none either.** The API is the process that is reachable from outside. Row-level security does not check that it states the right user (section 12.1), so with a key that decrypts it could read every user's credentials. It holds only what encrypts.
- **Losing the private key loses the credentials.** They are entered again. A backup of the database without the key is of no use, which is the point; the key needs a backup of its own, kept elsewhere.

**C3: why a reference.** `trigger` and `nodes` values are data: a Set node copies them, a Log node prints them, `output_json` stores them, and the API returns them in the run inspection. A credential that resolved to a plain string in that scope would follow the same ways and end up in the database and the logs unencrypted, one careless node configuration away. As a reference it has one place it can go.

- Only the worker ever holds the value, in memory, for the time of the step.
- The name is literal, so that the definition says which credentials a version uses, validation can check that each exists, and a webhook's caller cannot choose one through the body.
- The reference is by name, as it is for nodes (`nodes.<name>`, decision D3 of Phase 1). A definition reads `{{ credentials.stripe_live }}`, and someone who writes one by hand needs no ID. The price is C9. A node's name belongs to one workflow and changes with its draft; a credential is named by many definitions, some of which can no longer change, so its name cannot change either.
- As a second line: the worker removes the secrets a step used from that step's output, error messages, and log records before they are stored. Some services repeat the request's headers in their answer. This is a net under C3, not a replacement for it.

**C4: why hosts, and what the user sees.** This decision changes how credentials are presented, which the others do not.

- **The risk.** A request's URL may come from an expression. If any part of it comes from `trigger`, as in `{{ trigger.body.callbackUrl }}`, whoever calls the webhook decides where the request goes, and a credential attached to it goes there too. The same holds for a redirect that the called service answers with. With C4 the worker refuses the request instead, and the step fails with an error that names the credential and the host, never the secret.
- **Creating a credential asks for three things:** a name, the API key, and the host or hosts of the service it belongs to (for example `api.stripe.com`). The hosts are required. The question to the user is "which API is this for", not a setting to find later. A host is written as an exact name, without a scheme and without a pattern (C8). The form says that the name is what workflows will use and that it cannot be changed later (C9).
- **The list and the detail show** the name, the kind, the hosts, and the dates. The secret is never shown again (spec.md §8).
- **Wherever a credential is chosen,** in the editor's inspector of a node (Phase 5), its hosts are shown with it. A request whose URL is written out and whose host is not among them is a validation error at publish. A URL that comes from an expression can only be checked when the step runs.
- **Editing the hosts is possible and asks for the secret again.** The form is the host list and a field for the secret.
    - A list that could be changed alone would protect nothing against someone who acts as the user (a stolen session, a compromised API): they would add a host of their own, point a workflow at it, and have the secret. With the secret asked for, they can only bind a secret they already hold.
    - It is not a rule the API could forget. The hosts are sealed in with the secret (C1), and the API cannot open what it sealed (C2), so it has no way to put the same secret under other hosts. The worker refuses a credential whose hosts in the row are not the ones it was sealed with.
    - Taking a host away is harmless and could be allowed without the secret. One rule for every change is simpler to explain and to build.
- **The name cannot be edited** (C9). The edit form shows it and has no field for it. A credential under another name is a new credential, created with the secret; the old one is deleted once no workflow's latest version names it (C11).

**C9 and C11: the name, and deleting.**

- **Why the name is fixed.** A rename would have to change every definition that contains the name. Drafts could be rewritten; published versions and the snapshots of test runs cannot. They would name a credential that is no longer there and fail at their next run, with nothing said at the time of the rename.
- **Why a delete is refused at all.** The latest published version of a workflow is what its next run executes, and for a webhook or a schedule nobody is there to see it fail. So the delete answers with the list of those workflows, and the user publishes a version without the credential, or archives the workflow, and deletes then.
- **Why nothing else holds it back.** A published version never changes. If any version counted, a credential that was published once could never be deleted. An older version runs only when someone asks for it (a rerun on the same version, or a restore into the draft in Phase 5), a draft is checked again when it is published or test-run, and an archived workflow starts nothing. In each case someone is there to read the error.
- **How the references are found.** The delete reads the latest version of each of the owner's workflows that is not archived and collects the credential names from its expressions, the way validation does at publish. No table of references is kept: a reference is text inside a definition, not a foreign key.
- **A secret can always be taken out of use.** Replacing the secret is never refused, so a refused delete does not keep a leaked key alive.
- **A name is free again once its credential is deleted.** A new credential created under it is the one that definitions with that name find from then on, with its own secret and its own hosts.

**What was built** (Phase 4, steps 6 and 7).

- **Data model.** Migration `012`: `credentials` has `id`, `owner_id`, `name` (unique per owner), `kind` (`apiKey`; `provider` was renamed), `allowed_hosts`, `key_id`, `encrypted_secret`, `created_at`, `updated_at`. The API's role reads every column but the secret, inserts and deletes rows, and updates the hosts, the key ID, the secret, and `updated_at`; a name is never updated. The worker's role has no privilege on the table and reads through `credential_for_run(run_id, name)` (migration `013`), a `SECURITY DEFINER` function it alone may call, which answers the credential of that name among those of the owner of that run, or nothing. Migration `012` refuses to run on a table that has rows; none could, since no role could write to it.
- **The envelope** (`packages/credentials`, F26). An RSA pair of 3,072 bits; RSA-OAEP with SHA-256 wraps an AES-256 key made for each write, and AES-256-GCM seals the kind's document with the credential's ID, owner, name, kind, and host list as authenticated data: a row in which one of them was changed does not open (`CREDENTIAL_UNREADABLE`). `encrypted_secret` is one versioned envelope; `key_id` is the first 16 hex characters of the SHA-256 of the public key, so that a row sealed for another key is told apart (`CREDENTIAL_KEY_MISMATCH`). Only `node:crypto`. The package has two entries: `@tinyflow/credentials` seals and the API imports it; `@tinyflow/credentials/open` opens and only the worker and the wizard import it. A test reads the source of `apps/api` and fails when it imports the opening entry or names the private key.
- **Keys.** `CREDENTIALS_PUBLIC_KEY` in the API's environment, `CREDENTIALS_PRIVATE_KEY` in the worker's, each the base64 of its DER form on one line; `docker-compose.yml` hands each to one service, and neither enters the database or the image. `credentials-keygen` of the wizard prints the two lines and writes nothing; `credentials-reseal` opens every stored secret with `CREDENTIALS_OLD_PRIVATE_KEY` and seals it for `CREDENTIALS_NEW_PUBLIC_KEY` in one transaction as the owner of the tables, all of them or none, and can be run again. Without a key both services start: the four routes answer `503 CREDENTIALS_NOT_CONFIGURED`, and a step that names a credential fails with that code. The order of a change of keys is in `.env.example` and in the README.
- **Kinds** (F27, C7). A registry with one entry, `apiKey`: one secret string of 8 to 4,096 printable characters, sent as the value of a header. Another kind is a new entry with its own fields.
- **Expressions and validation** (F28). The `credentials` root of section 10. `NodeDefinition.secretFields` marks the fields that take one (`headers.*` for the HTTP Request node), and the node catalog passes it on. Publish, test run, and the two validate routes report `CREDENTIAL_NOT_ALLOWED`, `CREDENTIAL_NOT_FOUND`, and `CREDENTIAL_HOST_NOT_ALLOWED` (section 11.3); publish and test run hold the named credentials `FOR SHARE` for their transaction (F29).
- **The HTTP Request node and the worker** (F30). A header whose value names a credential is rendered with the reference in place; when the request is sent, for the first request and for every redirect, the node asks the worker's resolver for the secret with the URL of that request. The resolver checks the destination first (`https`, and the host and port exactly as stored; `CREDENTIAL_HOST_NOT_ALLOWED`, category `refused`, naming the credential and the host), then reads the row through the function once per name and attempt, then opens it. A credential header is kept across a redirect to another host only if that host is one of the credential's; a written-out `Authorization` is dropped there as the fetch standard says. The secrets an attempt opened are scrubbed by exact value from the output (keys included), from the error, and from every log record, before they are stored. `input_json` holds the unresolved text.
- **Endpoints.** The four of section 11.7. Create takes the name, the hosts, and the secret and refuses a used name; update takes the secret, or the hosts with the secret, and never the name; delete follows C11 and answers `409 CREDENTIAL_IN_USE` with the workflows. No response carries a secret or the key ID.

**What it does not do.**

- Whoever holds the worker's environment holds the private key, and with the worker's database password every secret.
- Whoever can edit a workflow as the user can use a credential against its own hosts. C4 limits where a secret can go, not what is done with it there.
- The service that is called sees the secret, as it must.
- The secret is in the worker's memory while the step runs.
- Between the second and the fourth step of a change of keys, the worker holds one key while some secrets are sealed for the other, and a run that uses such a credential fails with `CREDENTIAL_KEY_MISMATCH`. Do it while no run is going, or stop the worker first.
- Nothing tests a credential against its service ("connection status"), and nothing records when it was last used.

**The three points that were open** when this section was written were settled in the plan of Phase 4: a test of a credential's connection is nothing in this phase and a job for the worker in Phase 6 (F8); a port is part of a host entry, `api.example.com` meaning 443 and `api.example.com:8443` that port, compared exactly (F13); a delete and a publish at the same moment both lock the credential's row, and a row lock works with privileges per column on PostgreSQL 16 (F29, checked on the server before the code was written).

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

Added on 2026-12-04 (section 12.1). It comes before the phases that add tables. Implemented with migrations `006` to `008` and finished on 2026-12-09; section 12.1 describes the result.

- Policies on every table that holds a user's data; the API's role is subject to them.
- The user of a request stated once per transaction; the owner filters stay in the queries.
- Narrow rules for the paths without a user: login, session lookup, the worker.
- A test that fails for a table without a policy, and the complete suite run under the application roles.

### Phase 4 — Real actions and reliability

Finished on 2026-12-17 with migrations `009` to `015`; [PHASE_4_PLAN.md](PHASE_4_PLAN.md) holds the 56 decisions and a note under each of the twelve steps, and [PHASE_4_HANDOFF.md](PHASE_4_HANDOFF.md) the proof by hand.

- HTTP Request node with the address rules, retries with backoff and categories, the Delay node, lease renewal and concurrency, the idempotency key on every write (sections 6, 8, 9, 12).
- Webhook trigger with its receiver, the token and the signature, deduplication by delivery ID, limits per workflow; the Filter node; persisted step logs; "Retry step" (sections 7, 11.4, 11.7).
- Fault-injection tests for crash scenarios, and the processes killed by hand in the walk-through.
- Credentials for the HTTP Request node, moved here on 2026-12-10 (section 12.2): sealed storage, the key pair and the two commands of the wizard, the worker's use of them, the `credentials` scope of the expressions, and the credential endpoints. API keys only.

### Phase 5 — Visual editor and debugging

- React Flow editor and node configuration, as a client of the Phase 2 API.
- Publishing, validation feedback, and run history in the UI.
- Step-level traces and error inspection.

### Phase 6 — Scheduling and operations

- Cron triggers, and the page for managing credentials. Their storage and endpoints are built in Phase 4 (section 12.2); the page asks for the hosts a credential may be sent to when one is created.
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
