# TinyFlow

**A small, self-hostable workflow automation engine built to explore durable execution.**

TinyFlow lets you describe a workflow as a graph of nodes, run it, and see exactly what happened at every step. It is deliberately much smaller than tools like n8n: the interesting part is not the number of integrations, but the engineering underneath — durable state, retries, idempotency, concurrency, and debuggability.

> Build a small workflow, run it reliably, and understand exactly what happened.

> [!WARNING]
> **TinyFlow is an educational project in early development.** The foundations are in place, but it cannot yet run a multi-step workflow end to end, and there is no visual editor. See [Project status](#project-status) for what works today.

## Why TinyFlow

Most workflow demos stop at "drag boxes onto a canvas". TinyFlow starts from the other end and asks what happens when things go wrong:

- **A worker dies mid-step.** Jobs are claimed with leases in PostgreSQL (`FOR UPDATE SKIP LOCKED`). When a lease expires, another worker picks the job up.
- **The dead worker comes back.** Every claim carries a fencing token, so a stale worker cannot overwrite newer state.
- **A step succeeds but the process crashes before scheduling the next one.** Completing a step and enqueuing its downstream jobs happen in a single transaction, so a run is never stranded.
- **Someone edits a workflow while it is running.** Runs are pinned to immutable published versions.

PostgreSQL is the single source of truth and doubles as the job queue. There is no Redis, RabbitMQ, or Kafka to operate.

### What it does not promise

TinyFlow gives you **at-least-once** execution. It does not, and cannot, guarantee exactly-once side effects on external systems: if a worker sends an HTTP request and crashes before recording the result, the request may be sent again. The design answers this with stable idempotency keys per step, which help only when the destination supports them.

## Project status

TinyFlow is being built in phases. Phase 1 (the engine, without a UI) is in progress.

| Area | State |
| --- | --- |
| Workflow schema and validation (Zod) | ✅ Working |
| DAG validation: single trigger, no cycles, reachability | ✅ Working |
| Nodes: Manual Trigger, Set, If / Else, Log, End | ✅ Working |
| PostgreSQL schema, migrations, job claiming with leases and fencing | ✅ Working |
| Setup wizard, admin login, database-backed sessions | ✅ Working |
| Docker Compose stack (Postgres, API, worker) | ✅ Working |
| Worker running a workflow past its first step | 🚧 In progress |
| Error classification and real retry attempt counts | 🚧 In progress |
| Workflow and run REST endpoints | 🚧 Stubs that return placeholder data |
| HTTP Request, Delay, Webhook, and Schedule nodes | 📋 Planned |
| Visual editor and run inspector | 📋 Planned |

In practice: you can start the stack, create an admin, and log in, and the engine packages are usable and tested on their own. You cannot yet create and run a workflow through the API.

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) with Compose.

```bash
git clone <repository-url> tinyflow
cd tinyflow

# 1. Configure. Set POSTGRES_PASSWORD and the TINYFLOW_ADMIN_* values.
cp .env.example .env

# 2. Start the database.
docker compose up -d postgres

# 3. Run migrations and create the admin user. Safe to run more than once.
docker compose run --rm setup

# 4. Start the API and the worker.
docker compose up -d api worker
```

The API listens on <http://localhost:3000>. Check that it is up and log in:

```bash
curl http://localhost:3000/health

curl -c cookies.txt -X POST http://localhost:3000/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"<your admin password>"}'

curl -b cookies.txt http://localhost:3000/auth/me
```

Data lives in the `tinyflow-pgdata` Docker volume and survives `docker compose down`.

### Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `POSTGRES_USER`, `POSTGRES_DB` | Database user and name for the Postgres container | `tinyflow` |
| `POSTGRES_PASSWORD` | Database password. **Required.** | — |
| `TINYFLOW_ADMIN_USERNAME` | Admin username created by the setup step. **Required.** | — |
| `TINYFLOW_ADMIN_PASSWORD` | Admin password, at least 8 characters. **Required.** | — |
| `PORT` | Host port for the API | `3000` |
| `COOKIE_SECURE` | Set to `true` when serving over HTTPS | `false` |
| `DATABASE_URL` | Connection string, used only when running outside Docker | — |

## How it works

```mermaid
flowchart TD
    UI["Web editor<br/>(planned)"] --> API["API server"]
    API <--> DB[("PostgreSQL<br/>definitions, runs, steps, jobs")]
    WORKER["Worker"] <--> DB
    WORKER --> EXT["External services"]
```

The API and the worker are separate processes that share one database. The API validates requests and records work to be done; workers claim that work, execute nodes, and commit the results. Scaling out means starting more workers.

A workflow is a directed acyclic graph with exactly one trigger. Each edge connects a named output port on one node to an input port on another, which is what makes branching explicit: an If / Else node selects its `true` or `false` port, and the branch not taken is marked as skipped rather than failed.

```ts
interface WorkflowDefinition {
  schemaVersion: 1;
  id: string;
  version: number;
  nodes: { id: string; kind: string; config: Record<string, unknown>; position: { x: number; y: number } }[];
  edges: { id: string; from: { nodeId: string; port: string }; to: { nodeId: string; port: string } }[];
}
```

Nodes are plugins behind a typed contract: a `kind`, a Zod schema for configuration, and an `execute` function. Nodes never touch execution state directly; the engine owns every state transition.

### Repository layout

```text
apps/
  api/        Express HTTP server: auth, workflow and run endpoints
  worker/     Background process that claims and executes jobs
  cli/        Setup wizard: migrations and admin creation
  web/        Visual editor (placeholder, not started)
packages/
  schemas/    Shared types and Zod schemas
  engine/     Graph validation, execution planning, node executor
  nodes/      Node implementations
  database/   Migrations, queries, transactions
  auth/       Password hashing and session store
docs/         Specification and design documents
```

## Development

Requires Node.js 18 or newer and pnpm 8 or newer.

```bash
pnpm install
pnpm test     # run all unit tests
pnpm build    # type-check and compile every package
```

Tests that need a real database are skipped unless `TEST_DATABASE_URL` points at a PostgreSQL instance you are happy to have modified:

```bash
TEST_DATABASE_URL=postgresql://user:password@localhost:5432/tinyflow_test pnpm test
```

To run the services on your machine instead of in Docker, point `DATABASE_URL` at your own PostgreSQL and start them individually:

```bash
export DATABASE_URL=postgresql://user:password@localhost:5432/tinyflow

pnpm --filter @tinyflow/cli run setup   # interactive: prompts for admin credentials
pnpm --filter @tinyflow/api dev
pnpm --filter @tinyflow/worker dev
```

## Roadmap

1. **Engine without a canvas** *(in progress)* — versioned workflow JSON, DAG validation, core nodes, Postgres-backed run state, and a worker that recovers a run after a restart.
2. **Actions and reliability** — HTTP Request node, retries with backoff, durable delays, webhook trigger, idempotency, run inspection API.
3. **Visual product** — React Flow editor, node palette, configuration panel, run history, and step-by-step traces.
4. **Scheduling and polish** — cron triggers, credential management, CI, and a public demo.

Later ideas include Merge, Switch, and For Each nodes, JSON Schema validation, error handlers, and subworkflows. Loops, arbitrary user code, and multi-tenant features are out of scope for now.

## Documentation

- [Project specification](docs/spec.md) — goals, node catalog, execution semantics, security requirements
- [System design](docs/system-design.md) — architecture, data model, leases and fencing, retries
- [Architecture diagram](docs/architecture-diagram.md) — how the apps and packages connect

The design documents describe the intended system and are ahead of the code in places. The [Project status](#project-status) table above reflects what is implemented.

## License

No license has been chosen yet. Until one is added, the code is published for reading and learning, and all rights are reserved.
