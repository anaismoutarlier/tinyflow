---
name: tinyflow-architecture
title: TinyFlow — Entry Points and Component Connections
---

# TinyFlow Architecture Diagram

As the code stands after Phase 4 (2026-12-17). The web frontend is a placeholder; everything else in the diagram exists. Phase 4 added one package (`credentials`), two tables (`step_logs`, `webhooks`), two commands of the setup wizard, the receiver of webhook requests, and the first connection to the outside: the worker's HTTP Request node calls external services, with a secret the API sealed and only the worker can open.

```mermaid
graph TB
    subgraph "External Systems"
        USER["👤 User / Admin"]
        SENDER["📨 Webhook sender<br>POST /api/hooks/:token<br/>signed body, delivery ID"]
        EXT["🌍 External services<br/>called by the HTTP Request node<br/>over http/https, public addresses only"]
        POSTGRES["🗄️ PostgreSQL<br/>named volume: tinyflow-pgdata<br/>roles: owner, tinyflow_api, tinyflow_worker<br/>row-level security on the tables of user data"]
    end

    subgraph "Entry Points"
        CLI["📦 CLI Setup Wizard<br/>apps/cli/src/main.ts<br/>connects as the owner<br/>credentials-keygen, credentials-reseal"]
        API["🌐 API Server<br/>apps/api/src/main.ts<br/>Port 3000<br/>connects as tinyflow_api<br/>states the user of each request to PostgreSQL<br/>seals credentials with CREDENTIALS_PUBLIC_KEY"]
        WORKER["⚙️ Worker Process<br/>apps/worker/src/main.ts<br/>connects as tinyflow_worker<br/>up to WORKER_CONCURRENCY jobs, leases renewed<br/>opens credentials with CREDENTIALS_PRIVATE_KEY"]
        WEB["🎨 Web Frontend<br/>apps/web<br/>Next.js 14<br/>(Phase 5)"]
    end

    subgraph "Core Packages"
        AUTH["🔐 Auth Package<br/>packages/auth<br/>─ hashPassword<br/>─ verifyPassword<br/>─ SessionStore<br/>─ LoginLimiter"]

        DATABASE["💾 Database<br/>packages/database<br/>─ DatabaseClient<br/>─ Migrator<br/>─ Queries<br/>─ Role setup and check"]

        SCHEMAS["📋 Schemas<br/>packages/schemas<br/>─ WorkflowDefinition<br/>─ Retry policies, error categories<br/>─ API requests and responses<br/>─ Zod validation"]

        ENGINE["🧠 Engine<br/>packages/engine<br/>─ validateWorkflow<br/>─ GraphPlanner<br/>─ NodeExecutor<br/>─ NodeRegistry<br/>─ retry policies, sanitizing"]

        NODES["🔧 Nodes<br/>packages/nodes<br/>─ ManualTrigger, WebhookTrigger<br/>─ Set, Log, End<br/>─ IfElse, Filter, Delay<br/>─ HttpRequest (undici, address rules)"]

        EXPRESSIONS["🧮 Expressions<br/>packages/expressions<br/>─ expression language<br/>of node configs<br/>─ credentials.&lt;name&gt; as a reference"]

        CREDENTIALS["🔏 Credentials<br/>packages/credentials<br/>─ seal (API)<br/>─ open (worker, wizard)<br/>─ kinds: apiKey<br/>─ host entries"]
    end

    subgraph "Data Flow"
        JOBS["📌 Job Queue<br/>in PostgreSQL"]
        SESSIONS["🔑 Sessions and<br/>failed logins<br/>in PostgreSQL"]
        WORKFLOWS["📊 Workflows, drafts,<br/>versions, webhooks<br/>in PostgreSQL"]
        RUNS["▶️ Runs, steps, attempts,<br/>step logs<br/>in PostgreSQL"]
        CREDS["🔒 Credentials<br/>sealed secrets<br/>in PostgreSQL"]
    end

    %% Setup wizard flow
    CLI -->|1. ENV vars or interactive prompts| AUTH
    CLI -->|2. Run migrations| DATABASE
    CLI -->|3. Set the passwords of the two roles| DATABASE
    CLI -->|4. Create admin user| POSTGRES
    CLI -->|credentials-keygen: print a key pair<br/>credentials-reseal: seal every secret for a new key| CREDENTIALS

    %% API server flow
    USER -->|HTTP requests<br/>curl / browser| API
    SENDER -->|webhook requests<br/>token in the URL, no session| API
    API -->|Login/logout endpoints<br/>limit on failed logins| AUTH
    API -->|Session validation| SESSIONS
    API -->|Create, save draft,<br/>publish, webhook token and secret| WORKFLOWS
    API -->|Start, cancel, retry a step,<br/>read runs, steps, and logs| RUNS
    API -->|Create, replace, delete;<br/>reads everything but the secret| CREDS
    API -->|All queries| DATABASE
    API -->|Validate a draft before<br/>publish and test run| ENGINE
    API -->|Register nodes for<br/>validation and the catalog| NODES
    API -->|Seal a secret| CREDENTIALS

    %% Worker flow
    WORKER -->|Poll & claim jobs,<br/>renew leases| JOBS
    WORKER -->|Load workflow definition| WORKFLOWS
    WORKER -->|Plan downstream steps<br/>Execute nodes| ENGINE
    WORKER -->|Register nodes| NODES
    WORKER -->|Complete/fail/park steps<br/>in one transaction;<br/>write step logs in batches| DATABASE
    WORKER -->|credential_for_run:<br/>one sealed credential<br/>for the owner of a run| CREDS
    WORKER -->|Open a secret| CREDENTIALS
    NODES -->|HTTP requests with<br/>Idempotency-Key and a resolved credential| EXT

    %% Frontend (Phase 5)
    WEB -->|React Flow canvas| USER
    WEB -->|REST API calls<br/>with the session cookie| API

    %% Database connections
    DATABASE -->|Read/write| POSTGRES
    AUTH -->|Sessions, failed logins| POSTGRES

    %% Schema usage
    API -->|Request and response shapes| SCHEMAS
    WORKER -->|Type-safe context| SCHEMAS
    NODES -->|Config validation| SCHEMAS

    %% Engine <-> Nodes
    ENGINE -->|Config schema of a kind when validating<br/>its execute when a step runs| NODES
    ENGINE -->|Check expressions<br/>when validating| EXPRESSIONS
    NODES -->|Evaluate expressions<br/>in their configs| EXPRESSIONS
    NODES -->|Is this destination<br/>one of the credential's hosts?| CREDENTIALS

    %% Job queue orchestration
    JOBS -->|SKIP LOCKED<br/>lease-based claiming| WORKER
    RUNS -->|Step executions<br/>attempt tracking| WORKER

    %% Color scheme
    classDef entryPoint fill:#4A90E2,stroke:#2E5C8A,color:#fff,stroke-width:3px
    classDef corePackage fill:#7ED321,stroke:#5A9D1F,color:#000,stroke-width:2px
    classDef database fill:#F5A623,stroke:#C47A1A,color:#000,stroke-width:2px
    classDef external fill:#9013FE,stroke:#6B0FB6,color:#fff,stroke-width:2px

    class CLI,API,WORKER,WEB entryPoint
    class AUTH,DATABASE,SCHEMAS,ENGINE,NODES,EXPRESSIONS,CREDENTIALS corePackage
    class JOBS,SESSIONS,WORKFLOWS,RUNS,CREDS,POSTGRES database
    class USER,SENDER,EXT external
```

## Component Connections Summary

| From                 | To                | Purpose                                                                                                                                                                                                          | Protocol                                                                                                                                                                                        |
| -------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CLI Setup**        | Auth              | Hash admin password with bcryptjs                                                                                                                                                                                | Direct call                                                                                                                                                                                     |
| **CLI Setup**        | Database          | Run migrations (which create the roles `tinyflow_api` and `tinyflow_worker`), set the two roles' passwords                                                                                                       | SQL transactions, as the owner                                                                                                                                                                  |
| **CLI Setup**        | Credentials       | `credentials-keygen` prints a key pair and writes nothing; `credentials-reseal` opens every stored secret with the old private key and seals it for the new public key, in one transaction as the owner          | Direct call, then SQL as the owner                                                                                                                                                              |
| **API Server**       | Auth              | Login endpoint, verify password, create session, count failed logins per client address. Users and sessions are reached through five database functions, not through the tables                                  | Direct call                                                                                                                                                                                     |
| **API Server**       | Database          | Workflows, drafts, versions, webhooks, credentials, starting, canceling, and reopening runs, run history, step logs                                                                                              | SQL queries, as `tinyflow_api`, each in a transaction that states its user; row-level security shows it that user's rows only. A webhook request finds its owner through `webhook_lookup` first |
| **API Server**       | Engine            | Validate a draft (validate, publish, test run), with the owner's credentials; the registry behind the node catalog                                                                                               | Direct call                                                                                                                                                                                     |
| **API Server**       | Nodes             | Register the built-in nodes in the registry, with the exceptions of `HTTP_ALLOWED_PRIVATE_HOSTS` for the check at publish                                                                                        | Direct call                                                                                                                                                                                     |
| **API Server**       | Credentials       | Seal a secret with `CREDENTIALS_PUBLIC_KEY`. The API never imports the opening entry; a test checks                                                                                                              | Direct call                                                                                                                                                                                     |
| **API Server**       | User              | REST endpoints at port 3000                                                                                                                                                                                      | HTTP/JSON                                                                                                                                                                                       |
| **Webhook sender**   | API Server        | `POST /api/hooks/:token` with a JSON body, a signature header, and a delivery ID header, as the trigger's config names them                                                                                      | HTTP/JSON, no session                                                                                                                                                                           |
| **Worker**           | Database          | Claim jobs (SKIP LOCKED), renew leases, complete, park, or fail steps, create downstream jobs, write step logs in batches, read one credential through `credential_for_run`                                      | SQL + leasing, as `tinyflow_worker`, which is shown every user's rows in its seven tables and has no privilege on `credentials` or `webhooks`                                                   |
| **Worker**           | Engine            | Plan which steps follow, execute a node, decide from the error's category and the node's policy whether to retry                                                                                                 | Direct call                                                                                                                                                                                     |
| **Worker**           | Nodes             | Register the built-in nodes in the registry, with the exceptions of `HTTP_ALLOWED_PRIVATE_HOSTS`                                                                                                                 | Direct call                                                                                                                                                                                     |
| **Worker**           | Credentials       | Open a sealed secret with `CREDENTIALS_PRIVATE_KEY`; refuse a destination that is not one of its hosts; scrub the opened values from what is stored                                                              | Direct call                                                                                                                                                                                     |
| **Nodes**            | External services | The HTTP Request node: JSON over `http` or `https`, `Idempotency-Key` on writes, redirects followed with the address of each hop checked, a credential's secret in a header only for a host the credential names | HTTP/HTTPS through `undici`, public addresses only                                                                                                                                              |
| **Engine**           | Nodes             | Check a node's config against its schema, execute node logic with config                                                                                                                                         | Direct call                                                                                                                                                                                     |
| **Engine**           | Expressions       | Check the expressions of a definition when validating, where a `credentials.<name>` may stand among them                                                                                                         | Direct call                                                                                                                                                                                     |
| **Nodes**            | Expressions       | Evaluate the expressions in a node's config when a step runs; a header of the HTTP Request node is rendered with the credential reference in place                                                               | Direct call                                                                                                                                                                                     |
| **Web Frontend**     | API               | Trigger runs, fetch workflow status, login                                                                                                                                                                       | HTTP/REST                                                                                                                                                                                       |
| **Web Frontend**     | User              | React Flow canvas, visual editor                                                                                                                                                                                 | Browser                                                                                                                                                                                         |
| **CLI, API, Worker** | PostgreSQL        | Persist workflows, runs, sessions, jobs, logs, webhooks, sealed credentials; each as its own role                                                                                                                | TCP/5432                                                                                                                                                                                        |

The three database roles, what each may do on every table, and which rows each is shown are in [system-design.md §12.1](system-design.md#121-database-access); the credentials and their keys in [§12.2](system-design.md#122-credentials). The tables, the functions, and the policies are in [database-diagram.md](database-diagram.md).

## Critical Data Flows

1. **Setup:** CLI → (run migrations, set role passwords) → Database → Postgres; CLI → (hash admin password) → Auth → (create admin) → Postgres; CLI → `credentials-keygen` → two lines for `.env`, one per service
2. **Login:** User → API → (too many failed logins from this address?) → Auth → (look the user up through `login_lookup`, verify password) → 🔑 Session in DB (through `session_create`)
3. **Publish:** User → API → (validate the draft: graph, node configs, expressions, retry policies, credentials held `FOR SHARE`) → Engine → new version in Postgres
4. **Start a run:** User → API → (run, trigger step, and job in one transaction; for a test run also a snapshot of the draft) → Postgres
5. **Webhook:** Sender → API → (`webhook_lookup` by the token's hash → the workflow, its owner, the signing secret) → (verify the HMAC of the raw body; a delivery ID seen before answers the first run) → (run, trigger step, and job as that owner, within the workflow's limits) → Postgres
6. **Execute:** Worker → (claim job, renew the lease every third) → Postgres → (execute node) → Engine → (find downstream) → (complete step and create jobs in one transaction; or park a waiting step at its time; or fail the attempt with its category and schedule the retry on the database's clock) → Postgres; step logs written in batches alongside
7. **Call a service:** Worker → Nodes (HTTP Request) → (check every address of the host; render headers with the credential reference in place) → Worker (resolve the credential: is the destination one of its hosts? `credential_for_run`, open with the private key) → External service, with `Idempotency-Key` → (output, error, and logs scrubbed of the secret) → Postgres
8. **Cancel:** User → API → (mark the run, remove the jobs no worker holds, skip their steps) → Postgres; the worker learns of it at its next lease renewal and stops the node
9. **Retry step:** User → API → (a `failed` run, a `failed_terminal` step: the run is `running` again, the step and every step the failure closed get their jobs back) → Postgres → Worker, with the same idempotency key
10. **Visualize (Phase 5):** Web → API → (fetch run status, steps, logs) → Postgres
