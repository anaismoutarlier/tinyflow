# TinyFlow

**A small, self-hostable workflow automation engine built to explore durable execution.**

TinyFlow lets you describe a workflow as a graph of nodes, run it, and see exactly what happened at every step. It is deliberately much smaller than tools like n8n: the interesting part is not the number of integrations, but the engineering underneath — durable state, retries, idempotency, concurrency, and debuggability.

> Build a small workflow, run it reliably, and understand exactly what happened.

> [!WARNING]
> **TinyFlow is an educational project in early development.** The engine runs a multi-step workflow reliably, and workflows are created, published, and started through an HTTP API, but there is no visual editor yet: a workflow is written as JSON. See [Project status](#project-status) for what works today.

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

TinyFlow is being built in phases. Phase 1 (the engine, without a UI), Phase 2 (the HTTP API), and Phase 3 (row-level security in PostgreSQL) are implemented and under review.

| Area | State |
| --- | --- |
| Workflow schema and validation (Zod) | ✅ Working |
| DAG validation: single trigger, no cycles, reachability, node configs, references | ✅ Working |
| Expressions in node configs (`{{ input.user.name }}`, comparisons, `&&`, `\|\|`, `!`, defaults with `??`) | ✅ Working |
| Nodes: Manual Trigger, Set, If / Else, Log, End | ✅ Working |
| PostgreSQL schema, migrations, job claiming with leases and fencing | ✅ Working |
| Worker: multi-step runs, branching, retries, recovery after a crash | ✅ Working |
| Setup wizard, admin login, database-backed sessions | ✅ Working |
| Separate database roles for the API and the worker, a limit on failed logins, `Secure` session cookies | ✅ Working |
| Row-level security: PostgreSQL shows the API only the rows of the user a request is made for | ✅ Working |
| Workflow endpoints: create, list, rename, archive, save a draft, validate, publish, versions, node catalog | ✅ Working |
| Run endpoints: start, test-run a draft, rerun, cancel, run history, steps with their attempts | ✅ Working |
| Docker Compose stack (Postgres, API, worker) | 🚧 Worked before the Phase 1 worker rewrite; not yet started again with the code of Phases 1 to 3 |
| Branches that join again (Merge) | 📋 Planned; rejected by validation today |
| HTTP Request, Delay, Webhook, and Schedule nodes | 📋 Planned |
| Per-node retry policies with backoff (today: 3 attempts, 5 seconds apart) | 📋 Planned |
| Visual editor and run inspector | 📋 Planned |

In practice: you can create an admin, log in, write a workflow as JSON, publish it, start it, and read what every step did, all with `curl`; [Using the API](#using-the-api) shows how. This was last run for real with the API and the worker started from source against a PostgreSQL container. The Compose stack of the quick start has not been started with the current code yet, so treat the quick start as untested until that row of the table changes. What the engine guarantees, and what it does not, is listed in the [Phase 1 checkpoint](docs/PHASE_1_CHECKPOINT.md); the same for the API, with the requests and their complete output, in the [Phase 2 checkpoint](docs/PHASE_2_CHECKPOINT.md). What row-level security does and does not do, shown with two users in `curl` and in `psql`, is in the [Phase 3 handoff](docs/PHASE_3_HANDOFF.md#the-walk-through).

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) with Compose.

```bash
git clone <repository-url> tinyflow
cd tinyflow

# 1. Configure. Replace every change-me value in .env: the three database
#    passwords (POSTGRES_PASSWORD, TINYFLOW_API_DB_PASSWORD,
#    TINYFLOW_WORKER_DB_PASSWORD) and the TINYFLOW_ADMIN_* values.
cp .env.example .env

# 2. Start the database.
docker compose up -d postgres

# 3. Run migrations, give the API's and the worker's database roles their
#    passwords, and create the admin user. Safe to run more than once.
docker compose run --rm setup

# 4. Start the API and the worker.
docker compose up -d api worker
```

Step 1 needs three database passwords because TinyFlow connects to PostgreSQL as three roles. `POSTGRES_USER` owns the tables, and only the setup step connects as it. The API connects as `tinyflow_api` and the worker as `tinyflow_worker`; each may read and write the tables it needs and nothing else, and neither can change the schema. Within those tables PostgreSQL shows the API only the rows of the user a request is made for (row-level security), so a query that forgot to ask for one user's rows would still get no others. The worker runs the jobs of every user and sees every row of its tables. The setup step creates the two roles and sets their passwords from `.env`. A role password needs at least 8 characters and may contain only letters, digits, and `-` `.` `_` `~`, because Compose puts it into a connection string unchanged; `openssl rand -hex 24` makes a good one. Compose refuses to start anything while one of the required values is missing from `.env`, and says which.

The API listens on <http://localhost:3000>. Check that it is up and log in:

```bash
curl http://localhost:3000/health

curl -c cookies.txt -X POST http://localhost:3000/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"<your admin password>"}'

curl -b cookies.txt http://localhost:3000/auth/me
```

The login works over plain HTTP because `.env.example` sets `COOKIE_SECURE=false`. That setting is for `http://localhost` only; see [Before exposing it to a network](#before-exposing-it-to-a-network).

Data lives in the `tinyflow-pgdata` Docker volume and survives `docker compose down`.

After pulling a newer version, rebuild the images and run the setup step again so that new migrations are applied:

```bash
docker compose build
docker compose run --rm setup
docker compose up -d api worker
```

A migration can change what the services have to send, so the API and the worker of the old version do not work against the migrated database: between the second command and the third, requests fail and runs are not carried on. Run `docker compose stop api worker` first to avoid that; nothing is lost either way, and a run that was under way is carried on by the new worker. The migrations of row-level security (`006` to `008`) are of that kind. They need nothing new in `.env`, and logins from before stay valid.

To change a database role's password, change it in `.env`, then run `docker compose run --rm setup` and `docker compose up -d api worker` again: the setup step sets the password in the database, and the second command restarts the service with it.

#### Upgrading an installation from before the database roles

An installation set up before this version has an `.env` without the two role passwords, and its API and worker connected as `POSTGRES_USER`. Before running any `docker compose` command:

1. Add `TINYFLOW_API_DB_PASSWORD` and `TINYFLOW_WORKER_DB_PASSWORD` to `.env` (see `.env.example`).
2. Add `COOKIE_SECURE=false` to `.env` if the API is reached over plain HTTP and the line is not there yet. The session cookie is now marked `Secure` unless this is set, and a client does not send a `Secure` cookie back over plain HTTP, with `localhost` as the one exception most browsers and `curl` make: under any other name or address, the login would answer `200` and the next request `401`.
3. Run the three commands above. The setup step applies the new migration, which creates the two roles, and sets their passwords; the existing admin and all data stay as they are.

### Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `POSTGRES_USER`, `POSTGRES_DB` | Name of the role that owns the tables, and of the database, for the Postgres container | `tinyflow` |
| `POSTGRES_PASSWORD` | Password of that role. Used by the setup step only. **Required.** | — |
| `TINYFLOW_API_DB_PASSWORD` | Password of the role `tinyflow_api`, which the API connects as. Set in the database by the setup step. **Required.** | — |
| `TINYFLOW_WORKER_DB_PASSWORD` | Password of the role `tinyflow_worker`, which the worker connects as. Set in the database by the setup step. **Required.** | — |
| `TINYFLOW_ADMIN_USERNAME` | Admin username created by the setup step. **Required.** | — |
| `TINYFLOW_ADMIN_PASSWORD` | Admin password, at least 8 characters. **Required.** | — |
| `PORT` | Host port for the API | `3000` |
| `COOKIE_SECURE` | `false` lets the session cookie travel over plain HTTP, for `http://localhost` only. Anything but `true`, `false`, or empty stops the API at startup. | `true` (`.env.example` sets `false`) |
| `TRUST_PROXY` | For an API behind a reverse proxy: the number of proxies in front of it (`1`), or their addresses (`10.0.0.5, 10.1.0.0/16`), so that the client's address is read from `X-Forwarded-For`. `true` is refused. | none trusted |
| `DATABASE_URL` | The owner's connection string, for the setup wizard when running outside Docker. Also what the API and the worker fall back to, with a warning. | — |
| `API_DATABASE_URL`, `WORKER_DATABASE_URL` | Connection strings of the API and the worker when running outside Docker. Compose builds its own from the passwords above. | `DATABASE_URL` |

### Before exposing it to a network

The quick start is set up for one machine. For anything reachable by others:

- **Serve the API over HTTPS and remove `COOKIE_SECURE=false`.** TinyFlow does not terminate TLS itself; put a reverse proxy in front of it. Without the setting, the session cookie is marked `Secure` and never travels over plain HTTP. The API logs a warning at startup for as long as `COOKIE_SECURE=false` is set.
- **Set `TRUST_PROXY` when there is a reverse proxy.** After 10 failed logins within 15 minutes from one client address, the API answers further logins from that address with `429` (`RATE_LIMITED`) and a `Retry-After` header, right password or not, until the oldest failure is 15 minutes old. Behind a proxy that is not named in `TRUST_PROXY`, every client has the proxy's address, and ten failures by anyone lock everyone out. The limit slows down guessing from one address; it does not stop an attacker with many addresses, so the admin password still has to be a strong one.
- **Encrypt the connection to a PostgreSQL on another machine.** Compose keeps the database on its own network without a published port, and the services reach it unencrypted there. For a database elsewhere, add `?sslmode=verify-full` to each connection string: the connection is then encrypted and the server's certificate checked against the certificate authorities Node.js trusts (add `&sslrootcert=/path/to/ca.pem` for a private one). `sslmode=no-verify` encrypts without checking who answers and is not a substitute.
- **Keep the three passwords apart.** A service that is given `DATABASE_URL` instead of its own connection string still works, but as the owner of the tables, and PostgreSQL does not keep the owner to one user's rows. The API and the worker log a warning at startup when the role they are connected as is a superuser, may create tables, or is one that row-level security does not apply to.

What the role names mean for a shared server: `tinyflow_api` and `tinyflow_worker` are fixed names, and roles belong to a PostgreSQL server, not to a database. Two TinyFlow installations on one server share them and their passwords. The role that runs the setup step must be allowed to create roles (`CREATEROLE`, or a superuser, which the Postgres container's `POSTGRES_USER` is).

## Using the API

There is no editor yet, so a workflow is written as JSON and sent with `curl`. The steps below need a running API and worker and the `cookies.txt` from the login in the quick start. They create a workflow, publish it, run it, and read back what every step did. The same requests with their complete output are in [the walk-through of the Phase 2 checkpoint](docs/PHASE_2_CHECKPOINT.md#the-walk-through).

The workflow sorts an order by its total:

```mermaid
flowchart LR
    start["start<br/>manualTrigger"] --> classify["classify<br/>set"] --> isLarge{"isLarge<br/>ifElse"}
    isLarge -->|true| notify["notify<br/>log"] --> large["large<br/>end"]
    isLarge -->|false| small["small<br/>end"]
```

**1. Create the workflow.** The answer contains its `id`; the commands after this one use it as `$WF`.

```bash
curl -b cookies.txt -X POST http://localhost:3000/api/workflows \
  -H "Content-Type: application/json" -d '{"name":"Order triage"}'

WF=<id from the answer>
```

**2. Save a draft.** A new workflow has an empty draft with revision 1. A save names the revision it is based on and answers with the next one; a save based on an outdated revision is refused with `409 DRAFT_CONFLICT` instead of overwriting newer work. The `id` of the definition has to be the workflow's, which is why the file is written by the shell here.

```bash
cat > draft.json <<EOF
{
  "revision": 1,
  "definition": {
    "schemaVersion": 1,
    "id": "$WF",
    "version": 0,
    "nodes": [
      { "id": "00000000-0000-4000-8000-000000000001", "name": "start", "kind": "manualTrigger", "config": {}, "position": { "x": 0, "y": 0 } },
      { "id": "00000000-0000-4000-8000-000000000002", "name": "classify", "kind": "set", "config": { "fields": [{ "name": "label", "value": "Order {{ input.orderId }}" }] }, "position": { "x": 200, "y": 0 } },
      { "id": "00000000-0000-4000-8000-000000000003", "name": "isLarge", "kind": "ifElse", "config": { "condition": "{{ input.total > 100 }}" }, "position": { "x": 400, "y": 0 } },
      { "id": "00000000-0000-4000-8000-000000000004", "name": "notify", "kind": "log", "config": { "message": "Large order {{ input.orderId }}: {{ input.total }}" }, "position": { "x": 600, "y": -100 } },
      { "id": "00000000-0000-4000-8000-000000000005", "name": "large", "kind": "end", "config": { "output": { "decision": "review", "label": "{{ input.label }}" } }, "position": { "x": 800, "y": -100 } },
      { "id": "00000000-0000-4000-8000-000000000006", "name": "small", "kind": "end", "config": { "output": { "decision": "approved", "label": "{{ input.label }}" } }, "position": { "x": 600, "y": 100 } }
    ],
    "edges": [
      { "id": "00000000-0000-4000-8000-0000000000e1", "from": { "nodeId": "00000000-0000-4000-8000-000000000001", "port": "default" }, "to": { "nodeId": "00000000-0000-4000-8000-000000000002", "port": "default" } },
      { "id": "00000000-0000-4000-8000-0000000000e2", "from": { "nodeId": "00000000-0000-4000-8000-000000000002", "port": "default" }, "to": { "nodeId": "00000000-0000-4000-8000-000000000003", "port": "default" } },
      { "id": "00000000-0000-4000-8000-0000000000e3", "from": { "nodeId": "00000000-0000-4000-8000-000000000003", "port": "true" }, "to": { "nodeId": "00000000-0000-4000-8000-000000000004", "port": "default" } },
      { "id": "00000000-0000-4000-8000-0000000000e4", "from": { "nodeId": "00000000-0000-4000-8000-000000000004", "port": "default" }, "to": { "nodeId": "00000000-0000-4000-8000-000000000005", "port": "default" } },
      { "id": "00000000-0000-4000-8000-0000000000e5", "from": { "nodeId": "00000000-0000-4000-8000-000000000003", "port": "false" }, "to": { "nodeId": "00000000-0000-4000-8000-000000000006", "port": "default" } }
    ]
  }
}
EOF

curl -b cookies.txt -X PUT http://localhost:3000/api/workflows/$WF/draft \
  -H "Content-Type: application/json" -d @draft.json
```

Node and edge IDs are UUIDs that you choose. `GET /api/node-types` lists the node kinds, each with its ports and a JSON Schema of its configuration.

**3. Validate and publish.** A save checks only the shape of the JSON, so unfinished work can be saved. Validation checks the graph and every node's configuration and answers `{ "valid": true, "errors": [] }` for this draft. Publishing makes the draft version 1, which never changes afterwards; a draft with errors is refused with `422 WORKFLOW_INVALID` and the list of errors.

```bash
curl -b cookies.txt -X POST http://localhost:3000/api/workflows/$WF/draft/validate

curl -b cookies.txt -X POST http://localhost:3000/api/workflows/$WF/publish
```

**4. Start a run.** The payload is the output of the trigger. The answer is `202` with a `runId` and the status `queued`: the API records the run, and the worker executes it.

```bash
curl -b cookies.txt -X POST http://localhost:3000/api/workflows/$WF/runs \
  -H "Content-Type: application/json" -d '{"payload":{"orderId":"A-17","total":250}}'

RUN=<runId from the answer>
```

**5. Read the result.** A run this small is over about a second after it was started. Its `status` is `succeeded` and its `outputs` holds what the End node produced, `{ "decision": "review", "label": "Order A-17" }`. The step list has one entry per node with its attempts; `small` is `skipped`, because the If / Else took the other branch.

```bash
curl -b cookies.txt http://localhost:3000/api/runs/$RUN

curl -b cookies.txt http://localhost:3000/api/runs/$RUN/steps
```

More that the API does: `POST /api/workflows/$WF/draft/runs` test-runs the draft without publishing it, `POST /api/runs/$RUN/rerun` repeats a finished run with the same payload, `POST /api/runs/$RUN/cancel` cancels a run that is not over yet, and `GET /api/runs?workflowId=$WF` lists the runs of a workflow. Every route with its answers and refusals is in the [route table of the Phase 2 checkpoint](docs/PHASE_2_CHECKPOINT.md#routes).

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
  cli/        Setup wizard: migrations, database role passwords, admin creation
  web/        Visual editor (placeholder, not started)
packages/
  schemas/      Shared types, Zod schemas, typed errors
  expressions/  The {{ }} expression language (no dependencies)
  engine/       Graph validation, execution planning, node executor, sanitizing
  nodes/        Node implementations
  database/     Migrations, queries, transactions
  auth/         Password hashing, session store, limit on failed logins
docs/           Specification, design documents, phase status
```

## Development

Requires Node.js 22.19 or newer and pnpm 8 or newer.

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

To run the services on your machine instead of in Docker, point `DATABASE_URL` at your own PostgreSQL, as a role that owns the database and may create roles, and run the setup wizard. It asks for the admin's credentials and for a password for each of the two database roles (or takes them from `TINYFLOW_API_DB_PASSWORD` and `TINYFLOW_WORKER_DB_PASSWORD`):

```bash
export DATABASE_URL=postgresql://owner:password@localhost:5432/tinyflow
pnpm --filter @tinyflow/cli run setup
```

Then start each service with its own connection string, in a shell that does not have the owner's. Nothing reads `.env` here; the variables have to be in the environment:

```bash
# shell 1
export API_DATABASE_URL=postgresql://tinyflow_api:<api role password>@localhost:5432/tinyflow
export COOKIE_SECURE=false   # plain HTTP on localhost
pnpm --filter @tinyflow/api dev

# shell 2
export WORKER_DATABASE_URL=postgresql://tinyflow_worker:<worker role password>@localhost:5432/tinyflow
pnpm --filter @tinyflow/worker dev
```

A service whose own variable is not set falls back to `DATABASE_URL` and says so with warnings at startup, since it then has the owner's rights and row-level security does not apply to it. Leaving a role's password empty in the wizard skips that role, which is only useful together with that fallback.

## Roadmap

1. **Engine without a canvas** *(implemented, under review)* — versioned workflow JSON, DAG validation, core nodes, Postgres-backed run state, and a worker that recovers a run after a restart.
2. **HTTP API** *(implemented, under review)* — create, edit, validate, and publish workflows; start runs by hand and test-run a draft; run history with step-by-step attempts; cancellation; separate database roles for the API and the worker.
3. **Row-level security** *(implemented, under review)* — PostgreSQL itself returns only the rows of the user a request was made for, as a second line behind the ownership checks in the API.
4. **Actions and reliability** — HTTP Request node, retries with backoff, durable delays, webhook trigger, idempotency, persisted step logs.
5. **Visual product** — React Flow editor, node palette, configuration panel, run history, and step-by-step traces.
6. **Scheduling and polish** — cron triggers, credential management, CI, and a public demo.

Later ideas include Merge, Switch, and For Each nodes, JSON Schema validation, error handlers, and subworkflows. Loops, arbitrary user code, and multi-tenant features are out of scope for now.

## Documentation

- [Project specification](docs/spec.md) — goals, node catalog, execution semantics, security requirements
- [System design](docs/system-design.md) — architecture, data model, leases and fencing, retries
- [Architecture diagram](docs/architecture-diagram.md) — how the apps and packages connect
- [Database diagram](docs/database-diagram.md) — every table, foreign key, constraint, and index
- [Phase 1 checkpoint](docs/PHASE_1_CHECKPOINT.md) — the engine: what is implemented, guarantees and non-guarantees, how to run the tests
- [Phase 2 checkpoint](docs/PHASE_2_CHECKPOINT.md) — the HTTP API: every route, a walk-through with its output, guarantees and non-guarantees
- [Phase 3 handoff](docs/PHASE_3_HANDOFF.md) — row-level security: a walk-through with two users and its output, what it costs, what an existing installation has to do

The design documents describe the intended system and are ahead of the code in places. The [Project status](#project-status) table above reflects what is implemented.

## License

No license has been chosen yet. Until one is added, the code is published for reading and learning, and all rights are reserved.
