# TinyFlow

**A small, self-hostable workflow automation engine built to explore durable execution.**

TinyFlow lets you describe a workflow as a graph of nodes, run it, and see exactly what happened at every step. It is deliberately much smaller than tools like n8n: the interesting part is not the number of integrations, but the engineering underneath — durable state, retries, idempotency, concurrency, and debuggability.

> Build a small workflow, run it reliably, and understand exactly what happened.

> [!WARNING]
> **TinyFlow is an educational project in early development.** The engine can run a multi-step workflow reliably, but workflows cannot yet be created or started through the API, and there is no visual editor. See [Project status](#project-status) for what works today.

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

TinyFlow is being built in phases. Phase 1 (the engine, without a UI) is implemented and under review.

| Area | State |
| --- | --- |
| Workflow schema and validation (Zod) | ✅ Working |
| DAG validation: single trigger, no cycles, reachability, node configs, references | ✅ Working |
| Expressions in node configs (`{{ input.user.name }}`, comparisons, `&&`, `\|\|`, `!`, defaults with `??`) | ✅ Working |
| Nodes: Manual Trigger, Set, If / Else, Log, End | ✅ Working |
| PostgreSQL schema, migrations, job claiming with leases and fencing | ✅ Working |
| Worker: multi-step runs, branching, retries, recovery after a crash | ✅ Working |
| Setup wizard, admin login, database-backed sessions | ✅ Working |
| Docker Compose stack (Postgres, API, worker) | ✅ Working before the worker rewrite; not yet re-checked with it |
| Workflow and run REST endpoints | 🚧 Stubs that return placeholder data; planned as Phase 2 |
| Branches that join again (Merge) | 📋 Planned; rejected by validation today |
| HTTP Request, Delay, Webhook, and Schedule nodes | 📋 Planned |
| Per-node retry policies with backoff (today: 3 attempts, 5 seconds apart) | 📋 Planned |
| Visual editor and run inspector | 📋 Planned |

In practice: you can start the stack, create an admin, and log in. The worker runs workflows end to end, which the integration tests demonstrate against a real PostgreSQL, but you cannot yet create or start a workflow through the API. What the engine guarantees, and what it does not, is listed in the [Phase 1 checkpoint](docs/PHASE_1_CHECKPOINT.md).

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

After pulling a newer version, rebuild the images and run the setup step again so that new migrations are applied:

```bash
docker compose build
docker compose run --rm setup
docker compose up -d api worker
```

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

A workflow is a directed acyclic graph with exactly one trigger. Each edge connects a named output port on one node to an input port on another, which is what makes branching explicit: an If / Else node selects its `true` or `false` port, and the branch not taken is marked as skipped rather than failed. For now a node can have only one incoming edge, so branches cannot join again.

```ts
interface WorkflowDefinition {
  schemaVersion: 1;
  id: string;
  version: number;
  nodes: { id: string; name?: string; kind: string; config: Record<string, unknown>; position: { x: number; y: number } }[];
  edges: { id: string; from: { nodeId: string; port: string }; to: { nodeId: string; port: string } }[];
}
```

Node configs can contain expressions in `{{ }}`. They read the node's `input`, the `trigger` output, and the output of any named node upstream (`nodes.<name>.output`). The expression language is deliberately small: paths, literals, comparisons, boolean operators and a default operator, with no function calls and no access to the environment.

A reference to data that is not there fails the step instead of producing an empty value, so a misspelled field name stops the run rather than quietly sending it down the wrong branch. Data that may legitimately be absent gets an explicit default: `{{ input.discount ?? 0 }}` yields `0` when `discount` is missing or `null`. The default belongs to the reference next to it, so `{{ input.discount ?? 0 > 5 }}` compares the discount (or `0`) with `5`; note that JavaScript would group this differently. To branch on whether a field is there at all, write `{{ (input.coupon ?? null) != null }}`.

Nodes are plugins behind a typed contract: a `kind`, a Zod schema for configuration, and an `execute` function. Nodes never touch execution state directly; the engine owns every state transition.

### Repository layout

```text
apps/
  api/        Express HTTP server: auth, workflow and run endpoints
  worker/     Background process that claims and executes jobs
  cli/        Setup wizard: migrations and admin creation
  web/        Visual editor (placeholder, not started)
packages/
  schemas/      Shared types, Zod schemas, typed errors
  expressions/  The {{ }} expression language (no dependencies)
  engine/       Graph validation, execution planning, node executor, sanitizing
  nodes/        Node implementations
  database/     Migrations, queries, transactions
  auth/         Password hashing and session store
docs/           Specification, design documents, phase status
```

## Development

Requires Node.js 18 or newer and pnpm 8 or newer.

```bash
pnpm install
pnpm typecheck   # type-check the whole repository
pnpm test        # run all tests once
```

`pnpm build` compiles the packages and apps, but currently ends with an error in `apps/web`, which is an empty placeholder with nothing to build yet. Nothing depends on the compiled output: the services run from TypeScript with `tsx`.

Tests that need a real database are skipped unless `TEST_DATABASE_URL` points at a PostgreSQL server you are happy to have modified. Each test file works in its own schema and drops it afterwards. Do not use the database of a running TinyFlow stack; a throwaway container is enough:

```bash
docker run -d --rm --name tinyflow-test-pg -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:16-alpine
TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres pnpm test
docker stop tinyflow-test-pg
```

To run the services on your machine instead of in Docker, point `DATABASE_URL` at your own PostgreSQL and start them individually:

```bash
export DATABASE_URL=postgresql://user:password@localhost:5432/tinyflow

pnpm --filter @tinyflow/cli run setup   # interactive: prompts for admin credentials
pnpm --filter @tinyflow/api dev
pnpm --filter @tinyflow/worker dev
```

## Roadmap

1. **Engine without a canvas** *(implemented, under review)* — versioned workflow JSON, DAG validation, core nodes, Postgres-backed run state, and a worker that recovers a run after a restart.
2. **HTTP API** — create, edit, validate, and publish workflows; start runs by hand and test-run a draft; run history with step-by-step attempts; cancellation; separate database roles for the API and the worker.
3. **Row-level security** — PostgreSQL itself returns only the rows of the user a request was made for, as a second line behind the ownership checks in the API.
4. **Actions and reliability** — HTTP Request node, retries with backoff, durable delays, webhook trigger, idempotency, persisted step logs.
5. **Visual product** — React Flow editor, node palette, configuration panel, run history, and step-by-step traces.
6. **Scheduling and polish** — cron triggers, credential management, CI, and a public demo.

Later ideas include Merge, Switch, and For Each nodes, JSON Schema validation, error handlers, and subworkflows. Loops, arbitrary user code, and multi-tenant features are out of scope for now.

## Documentation

- [Project specification](docs/spec.md) — goals, node catalog, execution semantics, security requirements
- [System design](docs/system-design.md) — architecture, data model, leases and fencing, retries
- [Architecture diagram](docs/architecture-diagram.md) — how the apps and packages connect
- [Phase 1 checkpoint](docs/PHASE_1_CHECKPOINT.md) — what is implemented, guarantees and non-guarantees, how to run the tests

The design documents describe the intended system and are ahead of the code in places. The [Project status](#project-status) table above reflects what is implemented.

## License

No license has been chosen yet. Until one is added, the code is published for reading and learning, and all rights are reserved.
