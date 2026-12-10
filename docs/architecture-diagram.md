---
name: tinyflow-architecture
title: TinyFlow — Entry Points and Component Connections
---

# TinyFlow Architecture Diagram

As the code stands after Phase 3 (2026-12-09). The web frontend is a placeholder; everything else in the diagram exists. Phase 3 added no component and no connection: it changed what PostgreSQL lets the API's role reach, which shows in two boxes and in the table below.

```mermaid
graph TB
    subgraph "External Systems"
        USER["👤 User / Admin"]
        POSTGRES["🗄️ PostgreSQL<br/>named volume: tinyflow-pgdata<br/>roles: owner, tinyflow_api, tinyflow_worker<br/>row-level security on the tables of user data"]
    end

    subgraph "Entry Points"
        CLI["📦 CLI Setup Wizard<br/>apps/cli/src/main.ts<br/>connects as the owner"]
        API["🌐 API Server<br/>apps/api/src/main.ts<br/>Port 3000<br/>connects as tinyflow_api<br/>states the user of each request to PostgreSQL"]
        WORKER["⚙️ Worker Process<br/>apps/worker/src/main.ts<br/>connects as tinyflow_worker"]
        WEB["🎨 Web Frontend<br/>apps/web<br/>Next.js 14<br/>(Phase 5)"]
    end

    subgraph "Core Packages"
        AUTH["🔐 Auth Package<br/>packages/auth<br/>─ hashPassword<br/>─ verifyPassword<br/>─ SessionStore<br/>─ LoginLimiter"]

        DATABASE["💾 Database<br/>packages/database<br/>─ DatabaseClient<br/>─ Migrator<br/>─ Queries<br/>─ Role setup and check"]

        SCHEMAS["📋 Schemas<br/>packages/schemas<br/>─ WorkflowDefinition<br/>─ API requests and responses<br/>─ Zod validation"]

        ENGINE["🧠 Engine<br/>packages/engine<br/>─ validateWorkflow<br/>─ GraphPlanner<br/>─ NodeExecutor<br/>─ NodeRegistry"]

        NODES["🔧 Nodes<br/>packages/nodes<br/>─ ManualTrigger<br/>─ Set/Log<br/>─ IfElse<br/>─ End"]

        EXPRESSIONS["🧮 Expressions<br/>packages/expressions<br/>─ expression language<br/>of node configs"]
    end

    subgraph "Data Flow"
        JOBS["📌 Job Queue<br/>in PostgreSQL"]
        SESSIONS["🔑 Sessions and<br/>failed logins<br/>in PostgreSQL"]
        WORKFLOWS["📊 Workflows, drafts,<br/>versions<br/>in PostgreSQL"]
        RUNS["▶️ Runs & Steps<br/>in PostgreSQL"]
    end

    %% Setup wizard flow
    CLI -->|1. ENV vars or interactive prompts| AUTH
    CLI -->|2. Run migrations| DATABASE
    CLI -->|3. Set the passwords of the two roles| DATABASE
    CLI -->|4. Create admin user| POSTGRES

    %% API server flow
    USER -->|HTTP requests<br/>curl / browser| API
    API -->|Login/logout endpoints<br/>limit on failed logins| AUTH
    API -->|Session validation| SESSIONS
    API -->|Create, save draft,<br/>publish| WORKFLOWS
    API -->|Start, cancel,<br/>read runs and steps| RUNS
    API -->|All queries| DATABASE
    API -->|Validate a draft before<br/>publish and test run| ENGINE
    API -->|Register nodes for<br/>validation and the catalog| NODES

    %% Worker flow
    WORKER -->|Poll & claim jobs| JOBS
    WORKER -->|Load workflow definition| WORKFLOWS
    WORKER -->|Plan downstream steps<br/>Execute nodes| ENGINE
    WORKER -->|Register nodes| NODES
    WORKER -->|Complete/fail steps<br/>in one transaction| DATABASE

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

    %% Job queue orchestration
    JOBS -->|SKIP LOCKED<br/>lease-based claiming| WORKER
    RUNS -->|Step executions<br/>attempt tracking| WORKER

    %% Color scheme
    classDef entryPoint fill:#4A90E2,stroke:#2E5C8A,color:#fff,stroke-width:3px
    classDef corePackage fill:#7ED321,stroke:#5A9D1F,color:#000,stroke-width:2px
    classDef database fill:#F5A623,stroke:#C47A1A,color:#000,stroke-width:2px
    classDef external fill:#9013FE,stroke:#6B0FB6,color:#fff,stroke-width:2px

    class CLI,API,WORKER,WEB entryPoint
    class AUTH,DATABASE,SCHEMAS,ENGINE,NODES,EXPRESSIONS corePackage
    class JOBS,SESSIONS,WORKFLOWS,RUNS,POSTGRES database
    class USER external
```

## Component Connections Summary

| From | To | Purpose | Protocol |
|------|-----|---------|----------|
| **CLI Setup** | Auth | Hash admin password with bcryptjs | Direct call |
| **CLI Setup** | Database | Run migrations (which create the roles `tinyflow_api` and `tinyflow_worker`), set the two roles' passwords | SQL transactions, as the owner |
| **API Server** | Auth | Login endpoint, verify password, create session, count failed logins per client address. Users and sessions are reached through five database functions, not through the tables | Direct call |
| **API Server** | Database | Workflows, drafts, versions, starting and canceling runs, run history | SQL queries, as `tinyflow_api`, each in a transaction that states its user; row-level security shows it that user's rows only |
| **API Server** | Engine | Validate a draft (validate, publish, test run); the registry behind the node catalog | Direct call |
| **API Server** | Nodes | Register the built-in nodes in the registry | Direct call |
| **API Server** | User | REST endpoints at port 3000 | HTTP/JSON |
| **Worker** | Database | Claim jobs (SKIP LOCKED), complete steps, create downstream jobs | SQL + leasing, as `tinyflow_worker`, which is shown every user's rows in its six tables |
| **Worker** | Engine | Plan which steps follow, execute a node | Direct call |
| **Worker** | Nodes | Register the built-in nodes in the registry | Direct call |
| **Engine** | Nodes | Check a node's config against its schema, execute node logic with config | Direct call |
| **Engine** | Expressions | Check the expressions of a definition when validating | Direct call |
| **Nodes** | Expressions | Evaluate the expressions in a node's config when a step runs | Direct call |
| **Web Frontend** | API | Trigger runs, fetch workflow status, login | HTTP/REST |
| **Web Frontend** | User | React Flow canvas, visual editor | Browser |
| **CLI, API, Worker** | PostgreSQL | Persist workflows, runs, sessions, jobs; each as its own role | TCP/5432 |

The three database roles, what each may do on every table, and which rows each is shown are in [system-design.md §12.1](system-design.md#121-database-access). The tables, the functions, and the policies are in [database-diagram.md](database-diagram.md).

## Critical Data Flows

1. **Setup:** CLI → (run migrations, set role passwords) → Database → Postgres; CLI → (hash admin password) → Auth → (create admin) → Postgres
2. **Login:** User → API → (too many failed logins from this address?) → Auth → (look the user up through `login_lookup`, verify password) → 🔑 Session in DB (through `session_create`)
3. **Publish:** User → API → (validate the draft) → Engine → (graph, node configs, expressions) → new version in Postgres
4. **Start a run:** User → API → (run, trigger step, and job in one transaction; for a test run also a snapshot of the draft) → Postgres
5. **Execute:** Worker → (claim job) → Postgres → (execute node) → Engine → (find downstream) → (complete step and create jobs in one transaction) → Postgres
6. **Cancel:** User → API → (mark the run, remove the jobs no worker holds, skip their steps) → Postgres; a step that is executing finishes, and the worker's write of its result enqueues nothing further and closes the run as canceled
7. **Visualize (Phase 5):** Web → API → (fetch run status) → Postgres
