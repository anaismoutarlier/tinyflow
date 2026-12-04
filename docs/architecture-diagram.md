---
name: tinyflow-architecture
title: TinyFlow — Entry Points and Component Connections
---

# TinyFlow Architecture Diagram

```mermaid
graph TB
    subgraph "External Systems"
        USER["👤 User / Admin"]
        POSTGRES["🗄️ PostgreSQL<br/>named volume: tinyflow-pgdata"]
    end

    subgraph "Entry Points"
        CLI["📦 CLI Setup Wizard<br/>apps/cli/src/main.ts"]
        API["🌐 API Server<br/>apps/api/src/main.ts<br/>Port 3000"]
        WORKER["⚙️ Worker Process<br/>apps/worker/src/main.ts"]
        WEB["🎨 Web Frontend<br/>apps/web<br/>Next.js 14<br/>(Phase 5)"]
    end

    subgraph "Core Packages"
        AUTH["🔐 Auth Package<br/>packages/auth<br/>─ hashPassword<br/>─ verifyPassword<br/>─ SessionStore"]
        
        DATABASE["💾 Database<br/>packages/database<br/>─ DatabaseClient<br/>─ Migrator<br/>─ Queries"]
        
        SCHEMAS["📋 Schemas<br/>packages/schemas<br/>─ WorkflowDefinition<br/>─ Zod validation<br/>─ Type safety"]
        
        ENGINE["🧠 Engine<br/>packages/engine<br/>─ GraphValidator<br/>─ GraphPlanner<br/>─ NodeExecutor"]
        
        NODES["🔧 Nodes<br/>packages/nodes<br/>─ ManualTrigger<br/>─ Set/Log<br/>─ IfElse<br/>─ End"]
    end

    subgraph "Data Flow"
        JOBS["📌 Job Queue<br/>in PostgreSQL"]
        SESSIONS["🔑 Sessions<br/>in PostgreSQL"]
        WORKFLOWS["📊 Workflows<br/>in PostgreSQL"]
        RUNS["▶️ Runs & Steps<br/>in PostgreSQL"]
    end

    %% Setup wizard flow
    CLI -->|1. ENV vars or interactive prompts| AUTH
    CLI -->|2. Run migrations| DATABASE
    CLI -->|3. Create admin user| POSTGRES
    CLI -->|Creates sessions table| POSTGRES

    %% API server flow
    API -->|Login/logout endpoints| AUTH
    API -->|Session validation| SESSIONS
    API -->|Publish workflows| WORKFLOWS
    API -->|Trigger runs| RUNS
    API -->|Manage endpoints| DATABASE
    USER -->|HTTP requests<br/>curl / browser| API

    %% Worker flow
    WORKER -->|Poll & claim jobs| JOBS
    WORKER -->|Load workflow definition| WORKFLOWS
    WORKER -->|Execute nodes| ENGINE
    ENGINE -->|Validate DAG<br/>Plan execution<br/>Run nodes| NODES
    NODES -->|Node logic| SCHEMAS
    WORKER -->|Complete/fail steps| DATABASE
    WORKER -->|Atomic transactions| POSTGRES

    %% Frontend (Phase 5)
    WEB -->|React Flow canvas| USER
    WEB -->|REST API calls| API
    WEB -->|Session cookies| SESSIONS

    %% Database connections
    DATABASE -->|Read/write| POSTGRES
    AUTH -->|Store/verify hashes| POSTGRES

    %% Schema usage
    API -->|Validate workflows| SCHEMAS
    WORKER -->|Type-safe context| SCHEMAS
    NODES -->|Config validation| SCHEMAS

    %% Engine <-> Nodes
    ENGINE -->|Find downstream<br/>nodes to execute| NODES

    %% Job queue orchestration
    JOBS -->|SKIP LOCKED<br/>lease-based claiming| WORKER
    RUNS -->|Step executions<br/>attempt tracking| WORKER

    %% Color scheme
    classDef entryPoint fill:#4A90E2,stroke:#2E5C8A,color:#fff,stroke-width:3px
    classDef corePackage fill:#7ED321,stroke:#5A9D1F,color:#000,stroke-width:2px
    classDef database fill:#F5A623,stroke:#C47A1A,color:#000,stroke-width:2px
    classDef external fill:#9013FE,stroke:#6B0FB6,color:#fff,stroke-width:2px

    class CLI,API,WORKER,WEB entryPoint
    class AUTH,DATABASE,SCHEMAS,ENGINE,NODES corePackage
    class JOBS,SESSIONS,WORKFLOWS,RUNS,POSTGRES database
    class USER external
```

## Component Connections Summary

| From | To | Purpose | Protocol |
|------|-----|---------|----------|
| **CLI Setup** | Auth | Hash admin password with bcryptjs | Direct call |
| **CLI Setup** | Database | Run migrations, create schema | SQL transactions |
| **API Server** | Auth | Login endpoint, verify password, create session | Direct call |
| **API Server** | Database | CRUD workflows, runs, trigger run | SQL queries |
| **API Server** | User | REST endpoints at port 3000 | HTTP/JSON |
| **Worker** | Database | Claim jobs (SKIP LOCKED), complete steps, create downstream jobs | SQL + leasing |
| **Worker** | Engine | Validate DAG, plan execution order | Direct call |
| **Engine** | Nodes | Execute node logic with config | Direct call |
| **Web Frontend** | API | Trigger runs, fetch workflow status, login | HTTP/REST |
| **Web Frontend** | User | React Flow canvas, visual editor | Browser |
| **All services** | PostgreSQL | Persist workflows, runs, sessions, jobs | TCP/5432 |

## Critical Data Flows

1. **Setup:** CLI → (create admin) → Auth → (hash password) → Postgres
2. **Login:** User → API → (verify) → Auth → (validate password) → 🔑 Session in DB
3. **Publish:** User → API → (validate) → Engine → (DAG check) → Postgres
4. **Execute:** Worker → (claim job) → Postgres → (execute node) → Engine → (find downstream) → (create jobs) → Postgres
5. **Visualize:** Web → API → (fetch run status) → Postgres
