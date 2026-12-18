# TinyFlow

**A small, self-hostable workflow automation engine built to explore durable execution.**

TinyFlow lets you describe a workflow as a graph of nodes, run it, and see exactly what happened at every step. It is deliberately much smaller than tools like n8n: the interesting part is not the number of integrations, but the engineering underneath — durable state, retries, idempotency, concurrency, and debuggability.

> Build a small workflow, run it reliably, and understand exactly what happened.

> [!WARNING]
> **TinyFlow is an educational project in early development.** The engine runs a multi-step workflow reliably; workflows are created, published, and started through an HTTP API or by a webhook, call external services with stored credentials, and retry and wait without losing their place; but there is no visual editor yet: a workflow is written as JSON. See [Project status](#project-status) for what works today.

## Why TinyFlow

Most workflow demos stop at "drag boxes onto a canvas". TinyFlow starts from the other end and asks what happens when things go wrong:

- **A worker dies mid-step.** Jobs are claimed with leases in PostgreSQL (`FOR UPDATE SKIP LOCKED`). When a lease expires, another worker picks the job up.
- **The dead worker comes back.** Every claim carries a fencing token, so a stale worker cannot overwrite newer state.
- **A step succeeds but the process crashes before scheduling the next one.** Completing a step and enqueuing its downstream jobs happen in a single transaction, so a run is never stranded.
- **Someone edits a workflow while it is running.** Runs are pinned to immutable published versions.

PostgreSQL is the single source of truth and doubles as the job queue. There is no Redis, RabbitMQ, or Kafka to operate.

### What it does not promise

TinyFlow gives you **at-least-once** execution. It does not, and cannot, guarantee exactly-once side effects on external systems: if a worker sends an HTTP request and crashes before recording the result, the request may be sent again. The design answers this with a stable idempotency key per step, sent as `Idempotency-Key` on every write the HTTP Request node makes, the same on every attempt; it helps only when the destination supports it, and a destination that ignores it may act twice. Everything that is guaranteed about side effects, and everything that is not, is in one place: [system-design.md §9](docs/system-design.md#what-is-guaranteed-about-side-effects).

## Project status

TinyFlow is being built in phases. Phase 1 (the engine, without a UI), Phase 2 (the HTTP API), Phase 3 (row-level security in PostgreSQL), and Phase 4 (actions and reliability: the HTTP Request node with credentials, retries, delays, webhooks, step logs) are implemented and under review.

| Area | State |
| --- | --- |
| Workflow schema and validation (Zod) | ✅ Working |
| DAG validation: single trigger, no cycles, reachability, node configs, references, retry policies, credentials | ✅ Working |
| Expressions in node configs (`{{ input.user.name }}`, comparisons, `&&`, `\|\|`, `!`, defaults with `??`; `{{ credentials.<name> }}` as a reference) | ✅ Working |
| Nodes: Manual Trigger, Webhook Trigger, Set, If / Else, Filter, Delay, HTTP Request, Log, End | ✅ Working |
| PostgreSQL schema, migrations, job claiming with leases and fencing | ✅ Working |
| Worker: multi-step runs, branching, retries with backoff per node, lease renewal, several jobs at a time, recovery after a crash | ✅ Working |
| HTTP Request node: JSON requests over `http` and `https`, redirects, timeouts, `Idempotency-Key`, private and metadata addresses refused | ✅ Working |
| Credentials: an API key sealed by the API with a key it cannot open, opened by the worker, bound to the hosts it may be sent to | ✅ Working |
| Webhook trigger: a token per workflow, an optional HMAC signature, one run per delivery ID, limits per workflow | ✅ Working |
| Setup wizard, admin login, database-backed sessions, the key pair for credentials and its replacement | ✅ Working |
| Separate database roles for the API and the worker, a limit on failed logins, `Secure` session cookies | ✅ Working |
| Row-level security: PostgreSQL shows the API only the rows of the user a request is made for | ✅ Working |
| Workflow endpoints: create, list, rename, archive, switch a webhook off, save a draft, validate, publish, versions, node catalog | ✅ Working |
| Run endpoints: start, test-run a draft, rerun, cancel, retry a failed step, run history, steps with their attempts, the logs of a run | ✅ Working |
| Docker Compose stack (Postgres, API, worker) | 🚧 Worked before the Phase 1 worker rewrite; not yet started again with the code of Phases 1 to 4 |
| Branches that join again (Merge) | 📋 Planned; rejected by validation today |
| Schedule trigger, a page for managing credentials | 📋 Planned (Phase 6) |
| Visual editor and run inspector | 📋 Planned (Phase 5) |

In practice: you can create an admin, log in, write a workflow as JSON, publish it, start it by hand or from a webhook, have it call a service with a stored API key, and read what every step did and logged, all with `curl`; [Using the API](#using-the-api) shows how. This was last run for real with the API and the worker started from source against a PostgreSQL container. The Compose stack of the quick start has not been started with the current code yet, so treat the quick start as untested until that row of the table changes. What the engine guarantees, and what it does not, is listed in the [Phase 1 checkpoint](docs/PHASE_1_CHECKPOINT.md); the same for the API, with the requests and their complete output, in the [Phase 2 checkpoint](docs/PHASE_2_CHECKPOINT.md). What row-level security does and does not do, shown with two users in `curl` and in `psql`, is in the [Phase 3 handoff](docs/PHASE_3_HANDOFF.md#the-walk-through). A webhook workflow that calls a service with a credential, retried after a 500, carried on after the worker was killed twice, and continued from a failed step, is in the [Phase 4 handoff](docs/PHASE_4_HANDOFF.md#the-walk-through), with the output.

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

# 4. Make the key pair for credentials and put the two lines it prints into
#    .env (CREDENTIALS_PUBLIC_KEY for the API, CREDENTIALS_PRIVATE_KEY for the
#    worker). Skip this if no workflow will use a stored API key: both
#    services start without the keys, and only the credential routes refuse.
docker compose run --rm --no-deps setup pnpm --silent --filter @tinyflow/cli run credentials-keygen

# 5. Start the API and the worker.
docker compose up -d api worker
```

Step 1 needs three database passwords because TinyFlow connects to PostgreSQL as three roles. `POSTGRES_USER` owns the tables, and only the setup step connects as it. The API connects as `tinyflow_api` and the worker as `tinyflow_worker`; each may read and write the tables it needs and nothing else, and neither can change the schema. Within those tables PostgreSQL shows the API only the rows of the user a request is made for (row-level security), so a query that forgot to ask for one user's rows would still get no others. The worker runs the jobs of every user and sees every row of its tables. The setup step creates the two roles and sets their passwords from `.env`. A role password needs at least 8 characters and may contain only letters, digits, and `-` `.` `_` `~`, because Compose puts it into a connection string unchanged; `openssl rand -hex 24` makes a good one. Compose refuses to start anything while one of the required values is missing from `.env`, and says which.

Step 4 is what lets a workflow use a stored API key. The API seals a secret with the public key and cannot open it again; only the worker, with the private key, can. Keep a copy of the private key somewhere safe: without it no stored secret can be opened, and a backup of the database is of no use for them, which is the point. [Replacing the keys](#replacing-the-credential-keys) is below.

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

A migration can change what the services have to send, so the API and the worker of the old version do not work against the migrated database: between the second command and the third, requests fail and runs are not carried on. Run `docker compose stop api worker` first to avoid that; nothing is lost either way, and a run that was under way is carried on by the new worker. The migrations of row-level security (`006` to `008`) and those of Phase 4 (`009` to `015`: retry categories, waiting steps, step logs, credentials, webhooks, "Retry step") are of that kind. They need nothing new in `.env`, and logins from before stay valid; the Phase 4 variables all have defaults, and the two keys are needed only once a workflow is to use a stored API key. A run that was waiting for a retry when the old worker stopped is retried by the new one; its attempts from before have the category `abandoned` or `unknown`, since the old code did not record one.

To change a database role's password, change it in `.env`, then run `docker compose run --rm setup` and `docker compose up -d api worker` again: the setup step sets the password in the database, and the second command restarts the service with it.

#### Replacing the credential keys

When the private key may have been seen, or has had its time, every stored secret has to be sealed for a new pair. In this order, while no run is going (or with the worker stopped): make the new pair with `credentials-keygen`; put the new public key into `CREDENTIALS_PUBLIC_KEY` and restart the API, which seals for the new pair from then on; put the private key used until now into `CREDENTIALS_OLD_PRIVATE_KEY` and the new public key into `CREDENTIALS_NEW_PUBLIC_KEY` and run `docker compose run --rm setup pnpm --filter @tinyflow/cli run credentials-reseal`, which opens every stored secret with the old key and seals it for the new one, all of them or none, and can be run again; then put the new private key into `CREDENTIALS_PRIVATE_KEY`, restart the worker, and empty the two variables. Between the API's restart and the worker's, a run that uses a credential sealed for the other key fails with `CREDENTIAL_KEY_MISMATCH`; nothing else is affected. The same sequence, run by hand with the output, is in the [Phase 4 handoff](docs/PHASE_4_HANDOFF.md#6-the-keys-replaced).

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
| `CREDENTIALS_PUBLIC_KEY` | Read by the API: the key it seals a credential's secret with. Printed by `credentials-keygen`. Without it the credential routes answer `503 CREDENTIALS_NOT_CONFIGURED`. | none |
| `CREDENTIALS_PRIVATE_KEY` | Read by the worker: the key it opens a secret with when a step needs it. Give it to no other service. Without it a step that names a credential fails with `CREDENTIALS_NOT_CONFIGURED`. | none |
| `CREDENTIALS_OLD_PRIVATE_KEY`, `CREDENTIALS_NEW_PUBLIC_KEY` | Read by `credentials-reseal` only, while the keys are being replaced. Empty otherwise. | none |
| `HTTP_ALLOWED_PRIVATE_HOSTS` | Read by the worker and the API. The HTTP Request node refuses every address that is not public (localhost, private networks, the metadata address of a cloud); this names exceptions as exact `host:port` pairs, comma-separated (`localhost:8080,[::1]:3000`). Every workflow of every user may then call them. The API needs the same list to let such a workflow be published. A value that cannot be read stops the service at its start. | no exception |
| `WEBHOOK_RUNS_PER_MINUTE`, `WEBHOOK_MAX_UNFINISHED_RUNS` | Read by the API. Per workflow, how many runs a webhook may start in a minute, and how many of its webhook runs may be unfinished at once; a request over either limit is answered `429 RATE_LIMITED` with `Retry-After`. Runs started by hand are not counted. | `60`, `100` |
| `WORKER_CONCURRENCY` | How many jobs one worker holds at a time, each with a lease of its own. | `5` |
| `ATTEMPT_TIMEOUT_SECONDS` | The longest one attempt of a step may take (1 to 86400). A step that runs longer is stopped and fails as a `timeout`, which its node's retry policy may try again. | `300` |
| `SHUTDOWN_GRACE_SECONDS` | How long a worker that is asked to stop waits for the jobs it holds (1 to 86400). A job that takes longer is let go, and another worker takes its step once the lease has run out. Compose's `stop_grace_period` for the worker is longer than this. | `30` |
| `RUN_LIFETIME_DAYS` | How long a run may live, in whole days from its creation or its last "Retry step". A step that would begin, or be tried again, after that fails its run with `RUN_LIFETIME_EXCEEDED`. | `30` |
| `MAX_ABANDONED_ATTEMPTS` | How many attempts of one step may be lost with their worker (a crash, a restart mid-step) before the step fails with `MAX_ATTEMPTS_EXCEEDED`. Such attempts do not count against the node's retry policy. | `3` |

### Before exposing it to a network

The quick start is set up for one machine. For anything reachable by others:

- **Serve the API over HTTPS and remove `COOKIE_SECURE=false`.** TinyFlow does not terminate TLS itself; put a reverse proxy in front of it. Without the setting, the session cookie is marked `Secure` and never travels over plain HTTP. The API logs a warning at startup for as long as `COOKIE_SECURE=false` is set.
- **Set `TRUST_PROXY` when there is a reverse proxy.** After 10 failed logins within 15 minutes from one client address, the API answers further logins from that address with `429` (`RATE_LIMITED`) and a `Retry-After` header, right password or not, until the oldest failure is 15 minutes old. Behind a proxy that is not named in `TRUST_PROXY`, every client has the proxy's address, and ten failures by anyone lock everyone out. The limit slows down guessing from one address; it does not stop an attacker with many addresses, so the admin password still has to be a strong one.
- **Encrypt the connection to a PostgreSQL on another machine.** Compose keeps the database on its own network without a published port, and the services reach it unencrypted there. For a database elsewhere, add `?sslmode=verify-full` to each connection string: the connection is then encrypted and the server's certificate checked against the certificate authorities Node.js trusts (add `&sslrootcert=/path/to/ca.pem` for a private one). `sslmode=no-verify` encrypts without checking who answers and is not a substitute.
- **Keep the three passwords apart.** A service that is given `DATABASE_URL` instead of its own connection string still works, but as the owner of the tables, and PostgreSQL does not keep the owner to one user's rows. The API and the worker log a warning at startup when the role they are connected as is a superuser, may create tables, or is one that row-level security does not apply to.
- **Give the private key to the worker only.** The API holds `CREDENTIALS_PUBLIC_KEY` and can seal a secret but never open one, so a compromised API yields no stored secret; a process that holds `CREDENTIALS_PRIVATE_KEY` and the worker's database password yields every one. A dump of the database holds the secrets sealed; a copy of the private key, kept elsewhere, is what makes a backup of them usable.
- **Leave `HTTP_ALLOWED_PRIVATE_HOSTS` empty unless a workflow has to reach something beside the worker.** With it empty, the HTTP Request node refuses every address that is not public, so a workflow cannot reach the database, the API, or a cloud's metadata address from inside the worker; every entry opens one `host:port` to every workflow of every user, and both services say at startup that it is set. The node calls public addresses freely: an installation that is open to strangers needs an allowlist on top, which is planned for Phase 6.
- **A webhook URL is a secret.** The token in `POST /api/hooks/<token>` is all a sender needs; anyone who holds it can start the workflow until the token is rotated or the workflow switched off (`active: false`). Set a signing secret for a sender that can sign its requests, and name the header that carries a delivery ID, so that a repeated delivery makes one run.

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

More that the API does: `POST /api/workflows/$WF/draft/runs` test-runs the draft without publishing it, `POST /api/runs/$RUN/rerun` repeats a finished run with the same payload, `POST /api/runs/$RUN/cancel` cancels a run that is not over yet, `GET /api/runs/$RUN/logs` reads what the steps logged, `POST /api/runs/$RUN/steps/<stepId>/retry` continues a failed run from the step that failed, and `GET /api/runs?workflowId=$WF` lists the runs of a workflow. Every route with its answers and refusals is in the [route table of the Phase 2 checkpoint](docs/PHASE_2_CHECKPOINT.md#routes) and, for what Phase 4 added, in [system-design.md §11.7](docs/system-design.md#117-endpoints-of-phase-4-and-later-phases).

**Webhooks and credentials.** A workflow whose trigger is a `webhookTrigger` is started by `POST /api/hooks/<token>` instead of by hand. `POST /api/workflows/$WF/webhook-token` makes the token (shown once), `PUT /api/workflows/$WF/webhook-secret` sets the secret the sender signs its requests with, and the trigger's config says which header carries the signature and which the delivery ID; the request's body, headers, and query become the trigger's output (`{{ trigger.body.amount }}`). A stored API key is created with `POST /api/credentials` (`{ "name": "shop_api", "allowedHosts": ["api.example.com"], "secret": "…" }`) and used in a header of an HTTP Request node as `"Authorization": "Bearer {{ credentials.shop_api }}"`; the worker fills the secret in when it sends the request, and only to a host the credential names. A webhook workflow that does all of this, with every request and its output, is the walk-through of the [Phase 4 handoff](docs/PHASE_4_HANDOFF.md#the-walk-through).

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

Node configs can contain expressions in `{{ }}`. They read the node's `input`, the `trigger` output, and the output of any named node upstream (`nodes.<name>.output`). The expression language is deliberately small: paths, literals, comparisons, boolean operators and a default operator, with no function calls and no access to the environment. A fourth root, `credentials.<name>`, is not a value but a reference to a stored secret; it is accepted only in the fields a node declares for secrets, and the worker resolves it when the request is sent.

A reference to data that is not there fails the step instead of producing an empty value, so a misspelled field name stops the run rather than quietly sending it down the wrong branch. Data that may legitimately be absent gets an explicit default: `{{ input.discount ?? 0 }}` yields `0` when `discount` is missing or `null`. The default belongs to the reference next to it, so `{{ input.discount ?? 0 > 5 }}` compares the discount (or `0`) with `5`; note that JavaScript would group this differently. To branch on whether a field is there at all, write `{{ (input.coupon ?? null) != null }}`.

Nodes are plugins behind a typed contract: a `kind`, a Zod schema for configuration, and an `execute` function. Nodes never touch execution state directly; the engine owns every state transition. A node's failure carries a category (a timeout, a server error, a client error, a refused address), and the node's retry policy says which categories are tried again and how long to wait: the HTTP Request node retries timeouts, 429s, and 5xx answers three times with backoff, and nothing else is retried unless a workflow says so. A Delay node does not hold a worker: the step is parked with its time in the database, and whichever worker is alive then carries on.

### Repository layout

```text
apps/
  api/        Express HTTP server: auth, workflow, run, webhook, and credential endpoints
  worker/     Background process that claims and executes jobs
  cli/        Setup wizard: migrations, database role passwords, admin creation; the key pair for credentials and its replacement
  web/        Visual editor (placeholder, not started)
packages/
  schemas/      Shared types, Zod schemas, typed errors
  expressions/  The {{ }} expression language (no dependencies)
  engine/       Graph validation, execution planning, node executor, retry policies, sanitizing
  nodes/        Node implementations, with the HTTP client and its address rules
  credentials/  Sealing and opening a credential's secret, the kinds, host entries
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

Then start each service with its own connection string, in a shell that does not have the owner's. Nothing reads `.env` here; the variables have to be in the environment. For credentials, `pnpm --silent --filter @tinyflow/cli run credentials-keygen` prints the two key lines: the public one goes to the API's shell, the private one to the worker's.

```bash
# shell 1
export API_DATABASE_URL=postgresql://tinyflow_api:<api role password>@localhost:5432/tinyflow
export COOKIE_SECURE=false   # plain HTTP on localhost
export CREDENTIALS_PUBLIC_KEY=<from credentials-keygen>
pnpm --filter @tinyflow/api dev

# shell 2
export WORKER_DATABASE_URL=postgresql://tinyflow_worker:<worker role password>@localhost:5432/tinyflow
export CREDENTIALS_PRIVATE_KEY=<from credentials-keygen>
pnpm --filter @tinyflow/worker dev
```

A service whose own variable is not set falls back to `DATABASE_URL` and says so with warnings at startup, since it then has the owner's rights and row-level security does not apply to it. Leaving a role's password empty in the wizard skips that role, which is only useful together with that fallback.

## Roadmap

1. **Engine without a canvas** *(implemented, under review)* — versioned workflow JSON, DAG validation, core nodes, Postgres-backed run state, and a worker that recovers a run after a restart.
2. **HTTP API** *(implemented, under review)* — create, edit, validate, and publish workflows; start runs by hand and test-run a draft; run history with step-by-step attempts; cancellation; separate database roles for the API and the worker.
3. **Row-level security** *(implemented, under review)* — PostgreSQL itself returns only the rows of the user a request was made for, as a second line behind the ownership checks in the API.
4. **Actions and reliability** *(implemented, under review)* — HTTP Request node with stored credentials, retries with backoff, durable delays, lease renewal, webhook trigger, idempotency, persisted step logs, "Retry step", fault-injection tests.
5. **Visual product** — React Flow editor, node palette, configuration panel, run history, and step-by-step traces.
6. **Scheduling and polish** — cron triggers, the page for managing credentials, CI, and a public demo.

Later ideas include Merge, Switch, and For Each nodes, JSON Schema validation, error handlers, and subworkflows. Loops, arbitrary user code, and multi-tenant features are out of scope for now.

## Documentation

- [Project specification](docs/spec.md) — goals, node catalog, execution semantics, security requirements
- [System design](docs/system-design.md) — architecture, data model, leases and fencing, retries, what is guaranteed about side effects, credentials
- [Architecture diagram](docs/architecture-diagram.md) — how the apps and packages connect
- [Database diagram](docs/database-diagram.md) — every table, foreign key, constraint, and index
- [Phase 1 checkpoint](docs/PHASE_1_CHECKPOINT.md) — the engine: what is implemented, guarantees and non-guarantees, how to run the tests
- [Phase 2 checkpoint](docs/PHASE_2_CHECKPOINT.md) — the HTTP API: every route, a walk-through with its output, guarantees and non-guarantees
- [Phase 3 handoff](docs/PHASE_3_HANDOFF.md) — row-level security: a walk-through with two users and its output, what it costs, what an existing installation has to do
- [Phase 4 handoff](docs/PHASE_4_HANDOFF.md) — actions and reliability: a webhook workflow with a credential run by hand, the worker killed and restarted, a failed run continued, the keys replaced; what an existing installation has to do

The design documents describe the intended system and are ahead of the code in places. The [Project status](#project-status) table above reflects what is implemented.

## License

No license has been chosen yet. Until one is added, the code is published for reading and learning, and all rights are reserved.
