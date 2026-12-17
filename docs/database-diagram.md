---
name: tinyflow-database
title: TinyFlow — Database Tables and Relations
---

# TinyFlow Database Diagram

Every table of the PostgreSQL database, every foreign key between them, every function, and every policy of row-level security, as the database stands after migrations `001_initial.sql` to `015_retry_step.sql` (`packages/database/migrations/`).

> **Keep this file current.** Any change to the database (a new migration, a table, a column, a foreign key, a unique key, a check, an index, a function, a policy) updates this diagram and the tables below it in the same piece of work. The line above names the last migration the file reflects.

The meaning of the tables is described in [system-design.md](system-design.md) §7 (data model), §8 (claims, leases, fencing), §11.6 (what the HTTP API added) and §12.1 (the failed-login table, and which database role may do what on each table).

## Diagram

A column is `NOT NULL` unless its comment says "nullable". `PK` is the primary key, `FK` a foreign key, `UK` a unique key on that single column. Unique keys over several columns are in the comments and listed under [Constraints](#constraints).

```mermaid
erDiagram
    users {
        uuid id PK
        uuid owner_id FK "nullable; the user this account belongs to"
        varchar(255) username UK
        varchar(255) password_hash
        timestamptz created_at "nullable"
    }

    sessions {
        uuid id PK
        uuid owner_id FK
        uuid user_id FK
        char(64) token_hash UK "SHA-256 of the cookie token"
        timestamptz created_at
        timestamptz expires_at
        timestamptz last_seen_at "nullable"
    }

    credentials {
        uuid id PK
        uuid owner_id FK
        varchar(64) name "unique per owner; how a workflow refers to it"
        varchar(255) kind "'apiKey'"
        text[] allowed_hosts "exact hosts, with a port where it is not 443"
        varchar(64) key_id "which public key the secret is sealed for"
        bytea encrypted_secret "the sealed secret; the API cannot read it"
        timestamptz created_at
        timestamptz updated_at "the last time the secret was replaced"
    }

    workflows {
        uuid id PK
        uuid owner_id FK
        varchar(255) name
        timestamptz created_at
        timestamptz updated_at "nullable"
        timestamptz archived_at "nullable; set while archived"
        boolean active "default true; false switches the webhook off"
    }

    webhooks {
        uuid workflow_id PK, FK "one webhook per workflow"
        uuid owner_id FK "the owner of the workflow"
        char(64) token_hash UK "SHA-256 of the token; the API cannot read it"
        text signing_secret "nullable; the API cannot read it"
        timestamptz secret_set_at "nullable; set with the secret"
        timestamptz created_at "default now"
        timestamptz rotated_at "default now; when the token was last made anew"
    }

    workflow_drafts {
        uuid workflow_id PK, FK "one draft per workflow"
        uuid owner_id FK "the owner of the workflow"
        jsonb definition_json
        integer revision "starts at 1, +1 on every save"
        timestamptz updated_at "nullable"
    }

    workflow_versions {
        uuid id PK
        uuid workflow_id FK
        uuid owner_id FK "the owner of the workflow"
        integer version "unique per workflow"
        jsonb definition_json "never changed after publishing"
        timestamptz published_at "nullable"
    }

    draft_snapshots {
        uuid id PK
        uuid workflow_id FK
        uuid owner_id FK "the owner of the workflow"
        jsonb definition_json "copy of the draft a test run executes"
        timestamptz created_at
    }

    runs {
        uuid id PK
        uuid workflow_id FK
        uuid owner_id FK "the owner of the workflow"
        uuid workflow_version_id FK "nullable; set for a published run"
        uuid draft_snapshot_id FK "nullable; set for a test run"
        uuid rerun_of_run_id FK "nullable"
        varchar(50) status "default queued"
        varchar(50) trigger_source "manual, test, rerun or webhook"
        jsonb trigger_payload_json "nullable"
        timestamptz created_at
        timestamptz started_at "nullable"
        timestamptz finished_at "nullable"
        timestamptz cancellation_requested_at "nullable"
        timestamptz reopened_at "nullable; when a retry last reopened the run"
    }

    step_executions {
        uuid id PK
        uuid run_id FK
        uuid owner_id FK "the owner of the run"
        varchar(255) node_id "unique per run"
        varchar(50) status "default pending"
        jsonb input_json "nullable"
        jsonb output_json "nullable"
        timestamptz resume_at "nullable; when a step that waits continues"
        varchar(50) closed_from "nullable; the status the run's end closed the step from"
        integer attempts_before_retry "default 0; the attempt the latest retry started after"
        timestamptz created_at "nullable"
        timestamptz updated_at "nullable"
    }

    step_attempts {
        uuid id PK
        uuid step_execution_id FK
        uuid owner_id FK "the owner of the step"
        integer attempt_no "unique per step"
        varchar(50) status "default pending"
        varchar(1000) error "nullable"
        varchar(100) error_code "nullable"
        varchar(50) error_category "nullable; set on a failed attempt"
        timestamptz retry_at "nullable; when the step is tried again"
        timestamptz started_at "nullable"
        timestamptz finished_at "nullable"
        integer lease_token "nullable; default 0"
        timestamptz created_at "nullable"
    }

    step_logs {
        bigint id PK "identity; larger for a later record"
        uuid owner_id FK "the owner of the step"
        uuid run_id "the run of the step; a copy, no key"
        uuid step_execution_id FK
        integer attempt_no "the attempt the record was made in"
        varchar source "node or worker"
        varchar level "debug, info, warn or error"
        text message
        jsonb data "nullable"
        timestamptz created_at "default now"
    }

    jobs {
        uuid id PK
        uuid step_execution_id FK, UK "one job per step"
        uuid owner_id FK "the owner of the step"
        timestamptz available_at "nullable; default now"
        varchar(255) claimed_by "nullable"
        timestamptz lease_expires_at "nullable"
        integer lease_token "nullable; default 0"
        timestamptz created_at "nullable"
    }

    trigger_deliveries {
        uuid id PK
        uuid workflow_id FK
        uuid owner_id FK "the owner of the workflow"
        varchar(255) source
        varchar(255) delivery_id "unique per workflow and source"
        uuid run_id FK "nullable"
        timestamptz created_at "nullable"
    }

    login_failures {
        uuid id PK
        text address "client address of a failed login"
        timestamptz failed_at "default now"
    }

    schema_migrations {
        text filename PK
        timestamptz applied_at
    }

    users |o--o{ users : "owner_id"
    users ||--o{ sessions : "user_id, owner_id"
    users ||--o{ credentials : "owner_id"
    users ||--o{ workflows : "owner_id"

    workflows ||--o| workflow_drafts : "workflow_id"
    workflows ||--o{ workflow_versions : "workflow_id"
    workflows ||--o{ draft_snapshots : "workflow_id"
    workflows ||--o{ runs : "workflow_id"
    workflows ||--o{ trigger_deliveries : "workflow_id"
    workflows ||--o| webhooks : "workflow_id"

    workflow_versions |o--o{ runs : "workflow_version_id"
    draft_snapshots |o--o{ runs : "draft_snapshot_id"
    runs |o--o{ runs : "rerun_of_run_id"

    runs ||--o{ step_executions : "run_id"
    runs |o--o{ trigger_deliveries : "run_id"
    step_executions ||--o{ step_attempts : "step_execution_id"
    step_executions ||--o{ step_logs : "step_execution_id, owner_id"
    step_executions ||--o| jobs : "step_execution_id"
```

`schema_migrations` is created by the migrator (`packages/database/src/migrator.ts`), not by a migration file, and has no relation to any other table.

`login_failures` (migration 005) has no relation to any other table either. It holds one row per failed login, counted per client address by the limit on failed logins; a row is deleted when a login from its address succeeds or when it is older than the window. It is not user data and has no `owner_id`.

Migration 005 also creates the database roles `tinyflow_api` and `tinyflow_worker` and grants each its privileges table by table. Roles and grants are not drawn here; the table of privileges is in [system-design.md §12.1](system-design.md#121-database-access). A migration that adds a table must grant on it.

Migration 007 takes the API's privileges on `users` and `sessions` away again: one on `users`, four on `sessions`, so the 46 privileges of the two roles are 41. No service role has a privilege on either table since. The API reaches them through the five [functions](#functions) further down. The table in §12.1 shows the privileges as they are since.

Since migration 006 every table that holds a user's data has an `owner_id`. On `workflows`, `sessions` and `credentials` it points at `users`. On the ten tables below `workflows` (eight since migration 006, `step_logs` since 011, `webhooks` since 014) it is the second column of a key to the row above (`…_same_owner` under [Foreign keys](#foreign-keys)), so a row always has the owner of its workflow. These keys follow the lines that are drawn and have no line of their own; the key of `step_logs` is the line that is drawn, as the table has no other. A migration that adds a table with a user's data gives it an `owner_id` and such a key. Why each row names its owner is in [PHASE_3_PLAN.md](PHASE_3_PLAN.md) (decision R1).

Since migration 008 the `owner_id` is what the database itself compares: the API's role reaches the rows of the user its transaction has stated, and no others. Policies are not drawn here; they are under [Row-level security](#row-level-security) at the end of this file.

Migration 009 adds two columns to `step_attempts` and nothing else: no table, no key, no index, no grant, no policy. `error_category` says what kind of failure ended the attempt (`timeout`, `network`, `validation`, …; the list is `ErrorCategorySchema` in `packages/schemas`), and the retry policy of the step's node answers to it. `retry_at` is the time the step is tried again, and is empty for a failure that no retry followed. The database computes that time from its own clock and a delay the worker hands over, in the statement that closes the attempt, and copies it to `jobs.available_at`. Attempts that failed before the migration have the category `unknown`, or `abandoned` where their code is `ATTEMPT_ABANDONED`. Why: [PHASE_4_PLAN.md](PHASE_4_PLAN.md) (decisions F17, F19, and F43).

Migration 010 adds one column to `step_executions` and nothing else: no table, no key, no index, no grant, no policy. `resume_at` is the time a step that waits continues. A step whose node asked to wait (the Delay node) has the status `waiting`, a new value of `step_executions.status` that needs no change to the column: its attempt is closed as succeeded, its output is stored, and its job is not due before that time. The database computes the time from its own clock, in the statement that parks the step, and copies it to `jobs.available_at`; a time in the past is stored as the moment of that statement. The column is empty for a step that never waited, and it keeps its value once the step has continued. Why: [PHASE_4_PLAN.md](PHASE_4_PLAN.md) (decision F21).

Migration 011 adds the table `step_logs`: what a step said while it ran. A row is one record of one attempt of a step, written by the step's node (`source` is `node`) or by the worker about the attempt (`worker`: a retry and its time, a wait and its end, a failure, a cancel, a lost job). The worker writes the records a batch at a time, in one statement per batch, and nothing changes a record afterwards.

- **`id`** is an identity column, a number that only grows. The log of a run is read in the order of the `id`, a page at a time, and the index `idx_step_logs_run` on `(run_id, id)` serves exactly that. It is `BY DEFAULT`, not `ALWAYS`, so that a row can be copied as it is; no service role has a statement that names it.
- **`run_id`** is a copy of the step's run, kept on the row for that index. It has no key of its own: the statement that writes a batch takes it from the step, and a step does not change its run.
- **`attempt_no`** has no key either. The end of a wait is a record of the attempt that asked to wait, and a record may arrive for an attempt whose worker lost the job since.
- **`created_at`** is the database's own time: the worker hands over how long ago a record was made, and the statement takes that from its `NOW()`.
- **Grants and policies.** `SELECT` for `tinyflow_api`, `INSERT` for `tinyflow_worker`, and nothing else: the 41 privileges of the two roles are 43 (28 and 15). Each role has its policy, listed under [Row-level security](#row-level-security). The table of privileges in [system-design.md §12.1](system-design.md#121-database-access) gets its row with the other documents of Phase 4.

Why: [PHASE_4_PLAN.md](PHASE_4_PLAN.md) (decisions F15 and F22).

Migration 012 makes `credentials` the table a user keeps secrets in. Until then it was a table of migration 001 that nothing used: an owner, a provider, a sealed secret, and no privilege for any service role. The migration needs the table empty, and stops with a message that says so where a row was put there by hand.

- **`kind`** is the old `provider` under the name the design gives it. There is one kind, `apiKey`. The list of kinds is the registry in `packages/credentials`, not a check here.
- **`name`** is how a workflow refers to the credential: `credentials.<name>`. A user has one credential of a name (`credentials_owner_name_key`), told apart by its capitals, and no service role can change it.
- **`allowed_hosts`** is the list of exact hosts the secret may be sent to, in the spelling `packages/credentials` stores: `api.example.com` for port 443, `api.example.com:8443` for another port.
- **`key_id`** says which public key the secret is sealed for: the start of the SHA-256 of that key. No key is in any table.
- **`encrypted_secret`** holds the envelope of `packages/credentials`: the secret sealed for a public key that only the worker has the private half of. Its bytes authenticate the row's `id`, `owner_id`, `name`, `kind` and `allowed_hosts`, so a row that was changed around its secret does not open.
- **`updated_at`** is the last time the secret was replaced. `created_at` no longer allows `NULL`.
- **The index `idx_credentials_owner` is gone.** The index of the unique key begins with the owner and finds a user's credentials as well.
- **Grants.** The first privileges on single columns in the schema. `tinyflow_api` gets `SELECT` on every column but `encrypted_secret`, `INSERT` and `DELETE` on the table, and `UPDATE` on `allowed_hosts`, `key_id`, `encrypted_secret` and `updated_at`. A statement of the API that reads the secret or the whole row (`SELECT *`, `RETURNING *`), or that sets another column, is refused. `tinyflow_worker` gets nothing: it will be handed one credential at a time, for a run that exists, by a function of a later migration. Counted table by table, the 43 privileges of the two roles are 45 (30 and 15); the privileges on columns are beside that count. A privilege on single columns is enough to lock a row: the API can take a credential `FOR SHARE` or `FOR UPDATE`.
- **Policies.** Unchanged: the API's policy of migration 008, and none for the worker.

Why: [PHASE_4_PLAN.md](PHASE_4_PLAN.md) (decisions F26, F27, and F29) and [system-design.md §12.2](system-design.md) (decisions C1 to C11).

Migration 013 adds one function and nothing else: no table, no column, no key, no index, no policy. `credential_for_run(run_id, name)` hands the worker one credential, with its sealed secret: the one of that name among the credentials of the owner of that run, or no row. The worker's role still has no privilege on `credentials`; the function is its one way to a row of the table, and it needs a run that exists to ask. The API's role cannot call it. The function is described under [Functions](#functions) with the five of migration 007. Why: [PHASE_4_PLAN.md](PHASE_4_PLAN.md) (decision F30) and [system-design.md §12.2](system-design.md) (decisions C5 and C6).

Migration 014 adds the table `webhooks`, the function `webhook_lookup`, and a column on each of `workflows` and `runs`, for the webhook trigger. A webhook request arrives with a token and no user, like a login: the API finds the workflow and its owner through the function and starts the run as that owner.

- **`webhooks`** has one row per workflow (`workflow_id` is its primary key): the SHA-256 of the token in `token_hash`, never the token, which is shown once; the signing secret of the signature in `signing_secret`, when one was set, and `secret_set_at` beside it (`webhooks_secret_dated`: both or neither), so that the API can tell that a secret exists without reading it; `created_at` when the webhook was made, and `rotated_at` when its token was last made anew. `webhooks_same_owner` gives the row the owner of its workflow, and the row goes with the workflow.
- **`webhook_lookup(token_hash)`** answers the workflow, its owner, and the signing secret for one token's hash, for the API's role alone, with the three properties of the other functions. The API's role has no privilege to read either secret column; the function is its one way to the secret, for a token it holds. The worker's role has nothing on the table and cannot call the function.
- **`workflows.active`**, true by default: false switches the workflow's webhook off and nothing else; a run by hand and a test run go on.
- **`runs.trigger_source`** says how a run began: `manual`, `test`, `rerun`, or `webhook` (`runs_trigger_source_check`). The limits on webhook starts count the runs with the source `webhook`. The runs from before are filled from what they executed: `rerun` where they repeat another run, `test` where they ran a snapshot, `manual` otherwise. The application states it with every run it inserts; a row written without one is a manual start (the default).
- **Grants and policies.** `tinyflow_api` gets `INSERT`, `UPDATE`, and `DELETE` on `webhooks` and `SELECT` on every column but `token_hash` and `signing_secret`; `tinyflow_worker` gets nothing. Counted table by table, the 45 privileges of the two roles are 48 (33 and 15). The API's policy `api_own_rows`, and none for the worker. Row-level security is on for fourteen tables now.

Why: [PHASE_4_PLAN.md](PHASE_4_PLAN.md) (decisions F10, F31, F32, and F33) and [PHASE_3_HANDOFF.md](PHASE_3_HANDOFF.md) (point 1).

Migration 015 adds three columns and nothing else: no table, no key, no index, no grant, no policy. They are what "Retry step" needs: a failed run is reopened at a step that failed for good, and the steps its end had closed come back.

- **`runs.reopened_at`** is when the run was last reopened; the life of a run (migration 009, decision F19) counts from it when it is set. `NULL` for a run that never was.
- **`step_executions.closed_from`** is the status a step had when the end of its run closed it: `pending`, `running`, `waiting`, or `failed_retryable` (`step_executions_closed_from_check`). Set when a run fails and its unfinished steps are settled, on the rows a step that completed after the failure leaves below itself (born `skipped`, with their input), and on a step whose retry was dropped only because the run was over. A retry sets such a step back to where it was and clears the mark; a step a Filter or an If / Else skipped has no mark and stays skipped. `NULL` for every step from before this migration, so a run that failed before it has only its named step reopened.
- **`step_executions.attempts_before_retry`** is the attempt number the latest retry of the step started after (`>= 0`, default 0). Attempt numbers continue across a retry; the retry policy and the cap on abandoned attempts count the attempts after it.

The run state machine of [system-design.md §7](system-design.md#7-postgresql-data-model) gains one arrow, `failed → running`, taken only by this retry. Why: [PHASE_4_PLAN.md](PHASE_4_PLAN.md) (decisions F3, F34, and F54 to F56).

## Foreign keys

| From | To | On delete | Notes |
| --- | --- | --- | --- |
| `users.owner_id` | `users.id` | refused | Nullable. |
| `sessions.user_id` | `users.id` | cascade | |
| `sessions.owner_id` | `users.id` | cascade | |
| `credentials.owner_id` | `users.id` | refused | |
| `workflows.owner_id` | `users.id` | refused | |
| `workflow_drafts.workflow_id` | `workflows.id` | cascade | Also the primary key, so a workflow has at most one draft. |
| `workflow_versions.workflow_id` | `workflows.id` | cascade | |
| `draft_snapshots.workflow_id` | `workflows.id` | cascade | |
| `runs.workflow_id` | `workflows.id` | refused | |
| `runs.workflow_version_id` | `workflow_versions.id` | refused | Nullable. |
| `runs (workflow_version_id, workflow_id)` | `workflow_versions (id, workflow_id)` | refused | `runs_version_same_workflow`: the version belongs to the run's workflow. |
| `runs (draft_snapshot_id, workflow_id)` | `draft_snapshots (id, workflow_id)` | refused | `runs_snapshot_same_workflow`: the snapshot belongs to the run's workflow. The only foreign key on `draft_snapshot_id`. |
| `runs.rerun_of_run_id` | `runs.id` | set null | Nullable. |
| `step_executions.run_id` | `runs.id` | cascade | |
| `step_attempts.step_execution_id` | `step_executions.id` | cascade | |
| `jobs.step_execution_id` | `step_executions.id` | cascade | |
| `trigger_deliveries.workflow_id` | `workflows.id` | cascade | |
| `trigger_deliveries.run_id` | `runs.id` | refused | Nullable. |
| `webhooks.workflow_id` | `workflows.id` | cascade | Also the primary key, so a workflow has at most one webhook (migration 014). |
| `workflow_drafts (workflow_id, owner_id)` | `workflows (id, owner_id)` | cascade | `workflow_drafts_same_owner`: the draft has the owner of its workflow. |
| `workflow_versions (workflow_id, owner_id)` | `workflows (id, owner_id)` | cascade | `workflow_versions_same_owner` |
| `draft_snapshots (workflow_id, owner_id)` | `workflows (id, owner_id)` | cascade | `draft_snapshots_same_owner` |
| `trigger_deliveries (workflow_id, owner_id)` | `workflows (id, owner_id)` | cascade | `trigger_deliveries_same_owner` |
| `runs (workflow_id, owner_id)` | `workflows (id, owner_id)` | refused | `runs_same_owner` |
| `step_executions (run_id, owner_id)` | `runs (id, owner_id)` | cascade | `step_executions_same_owner`: the step has the owner of its run. |
| `step_attempts (step_execution_id, owner_id)` | `step_executions (id, owner_id)` | cascade | `step_attempts_same_owner`: the attempt has the owner of its step. |
| `jobs (step_execution_id, owner_id)` | `step_executions (id, owner_id)` | cascade | `jobs_same_owner`: the job has the owner of its step. |
| `step_logs (step_execution_id, owner_id)` | `step_executions (id, owner_id)` | cascade | `step_logs_same_owner` (migration 011): the record has the owner of its step. The only foreign key of the table. |
| `webhooks (workflow_id, owner_id)` | `workflows (id, owner_id)` | cascade | `webhooks_same_owner` (migration 014): the webhook has the owner of its workflow. |

"Refused" is PostgreSQL's default (`NO ACTION`): the referenced row cannot be deleted while a row still points at it.

The eight `…_same_owner` keys of migration 006 and `webhooks_same_owner` stand beside the single-column key to the same row and delete as that one does. `step_logs_same_owner` stands alone. None of the ten follows an update.

What follows from the table:

- A workflow that has a run cannot be deleted. The delete would cascade to its versions and snapshots, and `runs` refuses to lose any of the three. The API archives workflows (`workflows.archived_at`) and has no delete.
- A run cannot be deleted while a trigger delivery names it. Deleting a run removes its steps, their attempts, their log records and their jobs, and clears `rerun_of_run_id` on its reruns.
- A user who owns a workflow, a credential or another user cannot be deleted. Deleting a user removes that user's sessions.
- A draft, a version, a snapshot, a run, a trigger delivery, a step, an attempt, a log record and a job have the owner of their workflow, whichever database role writes them: a row with another owner, or with none, is refused. The owner of such a row cannot be changed, and a workflow cannot be handed to another user while a row hangs off it. Nothing in TinyFlow changes an owner.

## Constraints

Unique keys over several columns, and checks. A diagram cannot show these.

| Table | Constraint | Purpose |
| --- | --- | --- |
| `workflow_versions` | `UNIQUE (workflow_id, version)` | Version numbers are a sequence per workflow. Two publishes at once cannot both get the same number. |
| `workflow_versions` | `uq_workflow_versions_id_workflow UNIQUE (id, workflow_id)` | Target of `runs_version_same_workflow`. |
| `draft_snapshots` | `uq_draft_snapshots_id_workflow UNIQUE (id, workflow_id)` | Target of `runs_snapshot_same_workflow`. |
| `workflows` | `uq_workflows_id_owner UNIQUE (id, owner_id)` | Target of the `…_same_owner` keys of drafts, versions, snapshots, runs, trigger deliveries and webhooks. |
| `runs` | `uq_runs_id_owner UNIQUE (id, owner_id)` | Target of `step_executions_same_owner`. |
| `step_executions` | `uq_step_executions_id_owner UNIQUE (id, owner_id)` | Target of `step_attempts_same_owner` and `jobs_same_owner`. |
| `runs` | `runs_version_xor_snapshot CHECK (num_nonnulls(workflow_version_id, draft_snapshot_id) = 1)` | A run executes a published version or a draft snapshot, never both and never neither. Which one is set tells a published run from a test run. |
| `runs` | `runs_trigger_source_check CHECK (trigger_source IN ('manual', 'test', 'rerun', 'webhook'))` | How a run began (migration 014). The limits on webhook starts count on it. |
| `webhooks` | `UNIQUE (token_hash)` | A token names one workflow (migration 014). |
| `webhooks` | `webhooks_secret_dated CHECK ((signing_secret IS NULL) = (secret_set_at IS NULL))` | The time a secret was set goes with the secret: it is what the API reads to know that one exists. |
| `step_executions` | `uq_step_executions_run_node UNIQUE (run_id, node_id)` | One step per node per run. |
| `step_attempts` | `uq_step_attempts_execution_attempt UNIQUE (step_execution_id, attempt_no)` | Attempt numbers are a sequence per step. |
| `jobs` | `uq_jobs_step_execution UNIQUE (step_execution_id)` | One job per step. |
| `step_logs` | `step_logs_source_check CHECK (source IN ('node', 'worker'))` | Who wrote the record: the step's node, or the worker about the attempt. |
| `step_logs` | `step_logs_level_check CHECK (level IN ('debug', 'info', 'warn', 'error'))` | The log is read through a filter on the level; a value the filter does not know would be a record no reader finds. |
| `trigger_deliveries` | `UNIQUE (workflow_id, source, delivery_id)` | A delivery that arrives twice starts one run. |
| `credentials` | `credentials_owner_name_key UNIQUE (owner_id, name)` | A workflow refers to a credential by its name: a user has one of each (migration 012). Its index also finds a user's credentials. |
| `users` | `UNIQUE (username)` | |
| `sessions` | `UNIQUE (token_hash)` | |

Not enforced by the database: the values of the `status` columns, of `step_attempts.error_category` and of `credentials.kind` (plain `varchar`), the shape of a webhook's token hash (64 hex characters), the shape of a credential's name and of its hosts (the API checks both before it seals the secret for them), that every workflow has a draft (migration 004 added the missing ones, and the application creates the draft together with the workflow), and that `step_logs.run_id` and `step_logs.attempt_no` name the run and an attempt of the record's step (the statement that writes a batch reads the run from the step, and the worker states the attempt it has begun).

## Other indexes

| Table | Index | Columns |
| --- | --- | --- |
| `workflows` | `idx_workflows_owner_created` | `owner_id, created_at DESC, id DESC` |
| `workflow_versions` | `idx_workflow_versions_workflow_id` | `workflow_id` |
| `draft_snapshots` | `idx_draft_snapshots_workflow_id` | `workflow_id` |
| `runs` | `idx_runs_workflow_created` | `workflow_id, created_at DESC, id DESC` |
| `runs` | `idx_runs_owner_created` | `owner_id, created_at DESC, id DESC` |
| `runs` | `idx_runs_workflow_version_id` | `workflow_version_id` |
| `runs` | `idx_runs_draft_snapshot_id` | `draft_snapshot_id` |
| `runs` | `idx_runs_status` | `status` |
| `step_executions` | `idx_step_executions_run_id` | `run_id` |
| `step_attempts` | `idx_step_attempts_step_execution_id` | `step_execution_id` |
| `step_attempts` | `idx_step_attempts_status` | `status` |
| `step_logs` | `idx_step_logs_run` | `run_id, id` |
| `jobs` | `idx_jobs_available_lease` | `available_at, lease_expires_at` |
| `jobs` | `idx_jobs_claimed_by` | `claimed_by` |
| `trigger_deliveries` | `idx_trigger_deliveries_workflow` | `workflow_id` |
| `sessions` | `idx_sessions_user_id` | `user_id` |
| `sessions` | `idx_sessions_expires_at` | `expires_at` |
| `login_failures` | `idx_login_failures_address_failed_at` | `address, failed_at` |

## Functions

Seven functions: five of migration 007 and one of 014 for the API, one of migration 013 for the worker. The API checks a login, a session, and a webhook token before it knows which user it works for; it does all three through its functions and has no privilege on `users` or `sessions` itself, nor on the secret columns of `webhooks`. The worker has no privilege on `credentials` and gets one credential at a time through its function. A function reaches one row, for the username, the token hash, or the run and the name it is given; `sessions_delete_expired` is the exception.

| Function | Returns | What it does |
| --- | --- | --- |
| `login_lookup(username text)` | `id uuid, password_hash text`: one row, or none | The user with exactly that name. Called by the login (`apps/api/src/auth.ts`). |
| `session_create(user_id uuid, token_hash text, expires_at timestamptz)` | nothing | Inserts a session of the user, with the user as its owner. Refused for a user that does not exist and for a hash that is in use. |
| `session_validate(token_hash text)` | `uuid`: the user, or `NULL` | Finds the session with that hash if it has not expired (`expires_at > now()`) and sets its `last_seen_at`. An expired session is left as it is. |
| `session_destroy(token_hash text)` | nothing | Deletes the session with that hash, if there is one. |
| `sessions_delete_expired()` | `integer`: how many | Deletes the expired sessions of every user. Nothing calls it yet outside the tests. |
| `webhook_lookup(token_hash text)` | `workflow_id uuid, owner_id uuid, signing_secret text`: one row, or none | The workflow whose webhook has exactly that token hash, with its owner and its signing secret (`NULL` for none). Called by the receiver of webhook requests (`apps/api/src/hooks.ts`, migration 014), which then starts the run as that owner. |
| `credential_for_run(run_id uuid, name text)` | `id uuid, owner_id uuid, name text, kind text, allowed_hosts text[], key_id text, encrypted_secret bytea`: one row, or none | The credential of exactly that name among the credentials of the owner of that run, with its sealed secret. No row for a run that does not exist, for a name the owner has no credential of, and for another user's credential of that name. Called by the worker when a step names a credential (`DatabaseClient.credentialForRun`, migration 013). |

The four session functions are what `SessionStore` (`packages/auth/src/session-store.ts`) calls, one function per method.

All seven have the same three properties, and a migration that adds a function gives it the same:

- **`SECURITY DEFINER`.** A function runs with the rights of its owner, which is the role the migrations run as and the owner of the tables. That is what lets it read a table its caller cannot.
- **`search_path` set to the schema of the tables, then `pg_temp`.** The names `users`, `sessions`, `webhooks`, `runs`, and `credentials` inside a function mean the tables of this schema, whatever the caller has set and whatever temporary table the caller has made.
- **`EXECUTE` for one role only.** PostgreSQL lets every role execute a new function; the migration takes that from `PUBLIC` and gives it to the role the function is for: `tinyflow_api` for the five of migration 007 and `webhook_lookup`, which the worker's role cannot call, and `tinyflow_worker` for `credential_for_run`, which the API's role cannot call (the API seals and never opens).

A token hash is compared as the type of the column (`char(64)`), so that the unique key on `sessions.token_hash`, or on `webhooks.token_hash`, is used. A hash that is longer or shorter than the stored one finds nothing.

## Row-level security

Since migration 008 PostgreSQL decides for every row whether a service role reaches it. Row-level security is on for the fourteen tables that have an `owner_id`: twelve since migration 008, `step_logs` since the migration that created it (011), and `webhooks` since its own (014). On such a table a role reaches a row only through a policy written for that role, and no row where it has none. This holds for every statement the role sends, whatever its `WHERE` says.

| Table | `tinyflow_api` | `tinyflow_worker` |
| --- | --- | --- |
| `users` | no policy | no policy |
| `sessions` | `api_own_rows` | no policy |
| `credentials` | `api_own_rows` | no policy |
| `workflows` | `api_own_rows` | no policy |
| `workflow_drafts` | `api_own_rows` | no policy |
| `trigger_deliveries` | `api_own_rows` | no policy |
| `webhooks` | `api_own_rows` | no policy |
| `workflow_versions` | `api_own_rows` | `worker_all_rows` |
| `draft_snapshots` | `api_own_rows` | `worker_all_rows` |
| `runs` | `api_own_rows` | `worker_all_rows` |
| `step_executions` | `api_own_rows` | `worker_all_rows` |
| `step_attempts` | `api_own_rows` | `worker_all_rows` |
| `step_logs` | `api_own_rows` | `worker_all_rows` |
| `jobs` | `api_own_rows` | `worker_all_rows` |

`login_failures` and `schema_migrations` hold no user's data and have no row-level security.

The two policies, each written out on every table that has it:

| Policy | For | Text | Rows |
| --- | --- | --- | --- |
| `api_own_rows` | `tinyflow_api`, all commands | `USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid)` | The rows of the user the transaction has stated. |
| `worker_all_rows` | `tinyflow_worker`, all commands | `USING (true) WITH CHECK (true)` | Every row. The worker takes the next job, whoever it belongs to. |

How the API's policy works:

- **A transaction states its user** in the setting `tinyflow.user_id`, for that transaction only. `DatabaseClient` does it at the start of every method that is called for a user (`asUser` in `packages/database/src/queries.ts`).
- **Nobody stated, no row.** The setting is `NULL` on a connection that never set it and empty after a transaction that did. An `owner_id` equals neither, so a statement outside such a transaction reads nothing and changes nothing. It is not an error. A value that is no UUID is one.
- **Rows that are written are checked too.** The policy has no `WITH CHECK`, and PostgreSQL then asks the `USING` condition of a new row as well: an `INSERT` for another user and an `UPDATE` that hands a row to another user are refused (`new row violates row-level security policy`).
- **A policy decides which rows, a privilege which commands.** Migration 008 changed no privilege. `sessions` has a policy for the API although the API has no privilege on it, and `credentials` had one for as long before migration 012 gave the API its privileges there; `users` has none because no service role is meant to read it. On `credentials` the privileges go further than the commands: the API reads and changes single columns of the rows of its user, and never reads the sealed secret. On `webhooks` it reads single columns too, and never the hash of the token or the signing secret. On `step_logs` each role has one command: the API reads the records of the user it has stated and writes none, and the worker writes records for the steps of every user and reads none.

What row-level security does not apply to:

- **The role that owns the tables,** which the migrations and the setup wizard run as. No table is forced (`FORCE ROW LEVEL SECURITY`). The seven [functions](#functions) run with the rights of that role and reach `users`, `sessions`, `webhooks`, and `credentials` as it does.
- **A superuser, and a role with `BYPASSRLS`.** Neither service role is one or has it.
- **The checks of foreign keys.** A row is refused for a missing parent, and a parent is kept while a row points at it, also where the role cannot see the other row.

A service that connects as one of these (a process started with only `DATABASE_URL`) is told so at startup (`checkRole` in `packages/database/src/roles.ts`).

The same check reports the opposite case: a role that has a privilege on a table with row-level security and no policy for it, for one of the commands it may send. PostgreSQL shows such a role no row and reports no error, so a worker without its policy on `jobs` finds nothing to do and looks idle. The warning names the tables. It is given when a policy is missing; a policy that is there with another condition is not looked at, and `catalog.test.ts` is what notices that one.

A migration that adds a table with a user's data turns row-level security on for it and writes its policies. `packages/database/src/__tests__/catalog.test.ts` has one line per table and per function, and fails for a table or a function that is not on its list, and for a policy that differs from its line. [system-design.md §12.1](system-design.md#121-database-access) puts the policies next to the other layers of access and has what they cost, measured. The decisions behind them are in [PHASE_3_PLAN.md](PHASE_3_PLAN.md) (R2, R6, R7, R10), and [PHASE_3_HANDOFF.md](PHASE_3_HANDOFF.md) shows them at work in `psql`.
