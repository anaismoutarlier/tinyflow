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

The visual editor and engine use the same definition; the engine ignores presentation properties such as node positions. Publishing validates the graph and creates an **immutable version**. Every run references a published version, preventing subsequent edits from changing in-flight execution.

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
              |
              +----> SUCCEEDED
              +----> FAILED
              +----> CANCELED
```

A run enters `WAITING` when unfinished work is delayed. Individual attempts have their own running, success, retryable-failure, and terminal-failure states. Centralize transition validation; terminal runs must not become running again.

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

```http
POST   /api/workflows
GET    /api/workflows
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

Start with polling for run progress. Consider Server-Sent Events later. Browsers must not claim jobs or directly manipulate execution states.

## 12. Security boundaries

| Risk                       | Mitigation                                                                    |
| -------------------------- | ----------------------------------------------------------------------------- |
| SSRF from HTTP nodes       | Network egress restrictions, URL validation, deny internal/metadata endpoints |
| Leaked secrets in run logs | Encrypted credentials, structured redaction                                   |
| Unauthenticated webhooks   | Unguessable tokens, optional signatures and replay protection                 |
| Unbounded execution        | Timeouts, concurrency and payload caps                                        |
| Malicious expressions      | Restricted grammar, no `eval`                                                 |
| Arbitrary code execution   | No Code node in v1                                                            |

For a public demo, do not allow anonymous users to send arbitrary outbound HTTP requests. Use mocked endpoints or a strict allowlist.

## 13. Deployment on Render

```mermaid
flowchart TD
    WEB[Next.js Web Service] --> API[ExpressJS API Service]
    API <--> PG[(Managed PostgreSQL)]
    WORKER[Background Worker] <--> PG
```

Begin with one API and one worker. Scaling worker replicas later exercises the lease and concurrency model without redesigning the system.

For scheduled workflows, workers can discover due schedules and create runs transactionally, using unique schedule-occurrence keys to deduplicate scheduling.

## 14. Implementation roadmap

### Phase 1 — In-memory execution engine

- Workflow validation and node registry.
- Map Fields, If / Else, Log, and End nodes.
- In-memory graph execution and deterministic tests.

### Phase 2 — Durable execution

- PostgreSQL schema and migrations.
- Runs, steps, attempts, and jobs.
- Worker claiming, leases, fencing, restart recovery.

### Phase 3 — Real actions and reliability

- HTTP Request, retries, delays, idempotency.
- Webhook trigger and attempt history.
- Fault-injection tests for crash scenarios.

### Phase 4 — Visual editor and debugging

- React Flow editor and node configuration.
- Workflow publishing and run history.
- Step-level traces and error inspection.

### Phase 5 — Scheduling and operations

- Cron triggers and credentials.
- Metrics, graceful shutdown, deployment.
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

## 16. Highest-priority engineering invariants

1. **Atomic transitions:** A completed node and its downstream jobs are committed together.
2. **Crash recovery:** A worker can die at any point without permanently losing runnable work.
3. **Consistent semantics:** Branching, skipped paths, retries, and terminal states are deterministic and explainable.

These properties are more important to the portfolio value of TinyFlow than implementing a large catalog of integrations. The target is a credible workflow orchestration system with a polished visual interface—not merely a drag-and-drop demo.
