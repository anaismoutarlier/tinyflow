# TinyFlow — Phase 2 Checkpoint

**State on 2026-12-04:** Phase 2 (the HTTP API, with access hardening) is implemented and tested, and is waiting for review. Steps 1 to 8 are committed; the last one is `d4c037c`. Step 9 is this document and the corrections to the other documents; it changed no code. One thing is still not verified: the Docker Compose stack has not been rebuilt and run with any of this (see [Not verified](#not-verified)).

This document describes what the code does today. How each route behaves in detail is in [system-design.md §11](system-design.md#11-api-surface) and [§12.1](system-design.md#121-database-access); the order of the work and every judgment call made on the way are in [PHASE_2_PLAN.md](PHASE_2_PLAN.md); what to review is in [PHASE_2_HANDOFF.md](PHASE_2_HANDOFF.md). The state of the engine underneath is in [PHASE_1_CHECKPOINT.md](PHASE_1_CHECKPOINT.md), which is left as it was written.

## What works

The criterion of the roadmap ([spec.md §14](spec.md#14-roadmap)) is met: with nothing but `curl` and a session cookie, a user can create a workflow, save and validate a draft, publish it, start it, and read what every step did. A draft with structural errors can be neither published nor run, and the response says why. The API and the worker do this with database roles that cannot change the schema. [The walk-through](#the-walk-through) below is that sequence, run against real processes, with its output.

- **Workflows.** Create (empty, or with a definition, which is also how one is imported or duplicated), list, read, rename, archive, and restore. There is no delete.
- **Drafts.** Every workflow has one draft with a revision number. A save checks the shape only, so unfinished work can be saved; a save based on an outdated revision is refused with `409` instead of overwriting newer work.
- **Validation.** Two routes report every structural error at once: one for the saved draft, one for a definition in the body. They change nothing.
- **Publishing.** Validates the draft and stores it as the next immutable version. Version numbers are a sequence per workflow.
- **Starting runs.** A manual start runs a published version (the latest, or a named one). A test run validates the draft and runs a snapshot of it without publishing. A rerun repeats a finished run with the same payload, on the same version or the latest. All three accept an `Idempotency-Key` header: the same key twice starts one run.
- **Reading runs.** Run history with filters, the detail of a run with its payload, the outputs of its End steps and the step that failed, the steps with every attempt, and one step with its input and output.
- **Cancellation.** No further step starts once a cancel is requested. A step that is executing finishes, and its result is recorded; the run is `canceled` when nothing of it is in flight any more.
- **Node catalog.** The node kinds the server can execute, with category, ports, and a JSON Schema of the configuration.
- **Access.** The API and the worker each connect to PostgreSQL with a role of their own that holds only the table privileges it needs. Ten failed logins from one address within fifteen minutes block further logins from it. The session cookie is `Secure` unless switched off for `http://localhost`.

## Routes

Everything under `/api` requires a session. A resource of another user is answered exactly like one that does not exist (`404`).

| Route | Answer | Refusals besides `400`, `401`, `404` |
| --- | --- | --- |
| `GET /health` | `200 { status }` | |
| `POST /auth/login` | `200 { userId }` and the session cookie | `401 INVALID_CREDENTIALS`, `429 RATE_LIMITED` with `Retry-After` |
| `POST /auth/logout`, `GET /auth/me` | `200` | |
| `GET /api/node-types` | `200`, one entry per registered node | |
| `POST /api/workflows/validate` | `200 { valid, errors }` | |
| `GET /api/workflows` | `200 { workflows, nextCursor }`; `?archived=true` lists the archived ones instead | |
| `POST /api/workflows` | `201` with `Location` | |
| `GET /api/workflows/:id` | `200` | |
| `PATCH /api/workflows/:id` | `200`: rename, archive, restore | |
| `GET /api/workflows/:id/draft` | `200 { definition, revision, updatedAt }` | |
| `PUT /api/workflows/:id/draft` | `200 { revision, updatedAt }` | `409 DRAFT_CONFLICT`, `409 WORKFLOW_ARCHIVED` |
| `POST /api/workflows/:id/draft/validate` | `200 { valid, errors }` | |
| `POST /api/workflows/:id/publish` | `201 { version, publishedAt }` with `Location` | `409 WORKFLOW_ARCHIVED`, `409 DRAFT_CONFLICT`, `422 WORKFLOW_INVALID` |
| `GET /api/workflows/:id/versions` | `200 { versions, nextCursor }` | |
| `GET /api/workflows/:id/versions/:version` | `200`, with the definition | |
| `POST /api/workflows/:id/runs` | `202 { runId, status, mode }`; `200` for a repeated key | `409 WORKFLOW_ARCHIVED`, `409 NOT_PUBLISHED`, `409 TRIGGER_NOT_MANUAL`, `413 PAYLOAD_TOO_LARGE` |
| `POST /api/workflows/:id/draft/runs` | `202`; `200` for a repeated key | `409 WORKFLOW_ARCHIVED`, `409 DRAFT_CONFLICT`, `413`, `422 WORKFLOW_INVALID` |
| `POST /api/runs/:runId/rerun` | `202`; `200` for a repeated key | `409 WORKFLOW_ARCHIVED`, `409 RUN_NOT_FINISHED`, `409 NOT_PUBLISHED` |
| `GET /api/runs` | `200 { runs, nextCursor }`; filters `workflowId`, `status`, `mode`, `createdAfter`, `createdBefore` | |
| `GET /api/runs/:runId` | `200`, with `payload`, `outputs`, `failedStep` | |
| `GET /api/runs/:runId/steps` | `200 { steps }`, each with its attempts; not paged | |
| `GET /api/runs/:runId/steps/:stepId` | `200`, with `input` and `output` | |
| `POST /api/runs/:runId/cancel` | `200` when the run is `canceled`, `202` while a step is still in flight | `409 RUN_FINISHED` |

Conventions that hold on every route:

- **Errors** are `{ error, code, details? }`. `error` is text for people and may change; `code` does not. There are sixteen codes: `MALFORMED_JSON`, `VALIDATION_FAILED`, `UNAUTHENTICATED`, `INVALID_CREDENTIALS`, `NOT_FOUND`, `DRAFT_CONFLICT`, `WORKFLOW_ARCHIVED`, `NOT_PUBLISHED`, `TRIGGER_NOT_MANUAL`, `RUN_NOT_FINISHED`, `RUN_FINISHED`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `WORKFLOW_INVALID`, `RATE_LIMITED`, `INTERNAL_ERROR`.
- **Requests are strict.** An unknown key in a body, an unknown query parameter, or a parameter given twice is a `400`. A body that is not `application/json` is a `415`. An ID in the path that is not a UUID is a `404`.
- **Limits.** A body may have 1 MB (10 KiB under `/auth`), a trigger payload 256 KiB, a name 255 characters, an `Idempotency-Key` 255 characters, a page 200 entries. There is no limit on the number of nodes.
- **Lists** are paged with an opaque cursor, newest first. The step list of a run is the one exception.
- **What PostgreSQL cannot store** (a NUL character, an unpaired surrogate) and what would be dangerous to pass on (a `__proto__` key, nesting deeper than 64 levels) is refused with a `400` that names the place.

## Packages

What Phase 2 added or changed. Phase 1's contents are in the [Phase 1 checkpoint](PHASE_1_CHECKPOINT.md#packages).

| Package | What changed |
| --- | --- |
| `packages/schemas` | `api.ts`: the request and response schemas of every route, and `ApiErrorCodeSchema`. `category` on `NodeDefinition`. |
| `packages/engine` | Two defects of the validator fixed (an edge from a node that does not exist made it throw; its time grew with the cube of a chain's length). `findTriggerNodes`. `jsonByteLength` exported. |
| `packages/nodes` | A `category` on each of the five nodes. No change in behavior. |
| `packages/database` | Migrations `004_http_api.sql` and `005_access_hardening.sql`. `DatabaseClient` gained `createWorkflow`, `listWorkflows`, `getWorkflow`, `updateWorkflow`, `getDraft`, `saveDraft`, `publishDraft`, `listVersions`, `getVersion`, `startRun`, `createTestRun`, `rerunRun`, `listRuns`, `getRun`, `listSteps`, `getStep`, `cancelRun`, each with the owner's ID as its first parameter; `beginAttempt`, `completeStep`, and `failStep` honor a cancel request; `loadStepContext` reads a version or a snapshot. `roles.ts`: the two role names, the connection string of a service, the startup check. `@tinyflow/database/testing` hands out a connection per role. |
| `packages/auth` | `LoginLimiter` (`login-limiter.ts`). |
| `apps/api` | `errors.ts`, `http.ts`, `pagination.ts`, `config.ts`, and one router per resource: `workflows.ts`, `runs.ts` (with `runStarts.ts`), `nodeTypes.ts`, `auth.ts`. The four stub routes are gone. The entry point reads `API_DATABASE_URL`, `COOKIE_SECURE`, `TRUST_PROXY`, and `PORT`. |
| `apps/worker` | No change in behavior. `WorkflowWorker` is exported for the API's tests. The entry point reads `WORKER_DATABASE_URL` and warns about a role with more rights than it needs. |
| `apps/cli` | The setup wizard gives the two service roles their login and password, on every run. |
| `apps/web` | Placeholder, as before. |

The tables and their relations are drawn in [database-diagram.md](database-diagram.md).

## The walk-through

Run on 2026-12-04 at `d4c037c`, on Windows 11 with Node.js 26.7.0, `curl` 8.21.0, and PostgreSQL 16 in the throwaway container the tests use (`tinyflow-test-pg`, port 55432), in a database of its own that was dropped afterwards. The passwords below existed only there.

What is shown is what was sent and what came back. Each `curl` command also carried `-o`, `-D`, and `-w '%{http_code}'` to capture the body, the headers, and the status; the bodies were re-indented, nothing else was changed. `$WF`, `$RUN`, `$STEP`, and `$RUN2` are shell variables set from the response before them.

### Setup, API, and worker

```text
$ docker exec tinyflow-test-pg psql -U postgres -c "CREATE DATABASE tinyflow_proof"

$ DATABASE_URL=postgres://postgres:test@localhost:55432/tinyflow_proof \
  TINYFLOW_API_DB_PASSWORD=walkthrough-api-pw TINYFLOW_WORKER_DB_PASSWORD=walkthrough-worker-pw \
  TINYFLOW_ADMIN_USERNAME=admin TINYFLOW_ADMIN_PASSWORD=walkthrough-admin-pw \
  pnpm --filter @tinyflow/cli run setup
✓ Applied migrations: 001_initial.sql, 002_sessions.sql, 003_step_durability.sql, 004_http_api.sql, 005_access_hardening.sql
✓ Database role tinyflow_api can log in with its password. The API connects as it through API_DATABASE_URL.
✓ Database role tinyflow_worker can log in with its password. The worker connects as it through WORKER_DATABASE_URL.
✓ Superadmin 'admin' created.
Setup complete. Start the stack with: docker compose up -d api worker

$ cd apps/api
$ API_DATABASE_URL=postgresql://tinyflow_api:walkthrough-api-pw@localhost:55432/tinyflow_proof COOKIE_SECURE=false \
  node --import tsx src/main.ts
✓ API server listening on http://localhost:3000
! COOKIE_SECURE=false: the session cookie is sent over plain HTTP. For localhost only.

$ cd apps/worker
$ WORKER_DATABASE_URL=postgresql://tinyflow_worker:walkthrough-worker-pw@localhost:55432/tinyflow_proof \
  node --import tsx src/main.ts
{"time":"2026-12-04T20:36:54.434Z","source":"worker","level":"info","message":"Worker started","workerId":"worker-cd0036f4-ceb3-4285-b71c-5247db46fccf"}
```

Neither process was given the owner's `DATABASE_URL`, and neither logged the warning it logs for a role with too many rights ("Connected to PostgreSQL as …"). The two processes were started once more afterwards to ask PostgreSQL who was connected while they ran:

```text
$ docker exec tinyflow-test-pg psql -U postgres -d tinyflow_proof -c "SELECT usename, count(*) AS connections FROM pg_stat_activity WHERE datname = 'tinyflow_proof' AND pid <> pg_backend_pid() GROUP BY usename ORDER BY 1"
     usename     | connections
-----------------+-------------
 tinyflow_api    |           1
 tinyflow_worker |           2

$ docker exec tinyflow-test-pg psql -U postgres -d tinyflow_proof -c "SELECT rolname, rolcanlogin, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname LIKE 'tinyflow_%' ORDER BY 1"
     rolname     | rolcanlogin | rolsuper | rolcreaterole | rolcreatedb
-----------------+-------------+----------+---------------+-------------
 tinyflow_api    | t           | f        | f             | f
 tinyflow_worker | t           | f        | f             | f
```

`node --import tsx src/main.ts` is what the `dev` script of each app runs (`tsx src/main.ts`), started directly so that the process could be stopped by its ID.

### 1. Log in

```text
$ curl -s http://localhost:3000/health
HTTP 200
{
  "status": "ok"
}

$ curl -s http://localhost:3000/api/workflows
HTTP 401
{
  "error": "Authentication required",
  "code": "UNAUTHENTICATED"
}

$ curl -s -c cookies.txt -X POST http://localhost:3000/auth/login -H "Content-Type: application/json" -d '{"username":"admin","password":"walkthrough-admin-pw"}'
HTTP 200
{
  "userId": "9467660c-6596-4589-a902-a3abde7bc05f"
}

$ curl -s -b cookies.txt http://localhost:3000/auth/me
HTTP 200
{
  "userId": "9467660c-6596-4589-a902-a3abde7bc05f"
}
```

### 2. Create, save, validate, publish

The workflow: a manual trigger, a Set node that adds a label, an If / Else on the order total, and one End node per branch; the `true` branch passes a Log node first.

```mermaid
flowchart LR
    start["start<br/>manualTrigger"] --> classify["classify<br/>set"] --> isLarge{"isLarge<br/>ifElse"}
    isLarge -->|true| notify["notify<br/>log"] --> large["large<br/>end"]
    isLarge -->|false| small["small<br/>end"]
```

```text
$ curl -s -b cookies.txt -X POST http://localhost:3000/api/workflows -H "Content-Type: application/json" -d '{"name":"Order triage"}'
HTTP 201
Location: /api/workflows/47205041-2e38-4379-b1f9-179b3dce0290
{
  "id": "47205041-2e38-4379-b1f9-179b3dce0290",
  "name": "Order triage",
  "createdAt": "2026-12-04T20:36:58.187Z",
  "updatedAt": "2026-12-04T20:36:58.187Z",
  "archivedAt": null,
  "latestVersion": null,
  "draftRevision": 1
}

WF=47205041-2e38-4379-b1f9-179b3dce0290

$ curl -s -b cookies.txt http://localhost:3000/api/workflows/$WF/draft
HTTP 200
{
  "definition": {
    "id": "47205041-2e38-4379-b1f9-179b3dce0290",
    "edges": [],
    "nodes": [],
    "version": 0,
    "schemaVersion": 1
  },
  "revision": 1,
  "updatedAt": "2026-12-04T20:36:58.187Z"
}

$ curl -s -b cookies.txt -X PUT http://localhost:3000/api/workflows/$WF/draft -H "Content-Type: application/json" -d @draft.json
HTTP 200
{
  "revision": 2,
  "updatedAt": "2026-12-04T20:36:58.637Z"
}

$ curl -s -b cookies.txt -X POST http://localhost:3000/api/workflows/$WF/draft/validate
HTTP 200
{
  "valid": true,
  "errors": []
}

$ curl -s -b cookies.txt -X POST http://localhost:3000/api/workflows/$WF/publish
HTTP 201
Location: /api/workflows/47205041-2e38-4379-b1f9-179b3dce0290/versions/1
{
  "version": 1,
  "publishedAt": "2026-12-04T20:36:59.193Z"
}
```

`draft.json`, the body of the save:

```json
{
  "revision": 1,
  "definition": {
    "schemaVersion": 1,
    "id": "47205041-2e38-4379-b1f9-179b3dce0290",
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
```

### 3. Start it, and read what every step did

```text
$ curl -s -b cookies.txt -X POST http://localhost:3000/api/workflows/$WF/runs -H "Content-Type: application/json" -d '{"payload":{"orderId":"A-17","total":250}}'
HTTP 202
{
  "runId": "98ab8782-66f2-4854-ac8c-3b7fd0ec9f7b",
  "status": "queued",
  "mode": "published"
}

RUN=98ab8782-66f2-4854-ac8c-3b7fd0ec9f7b

(polled 1 times, 0.5 s apart, until the run was over)

$ curl -s -b cookies.txt http://localhost:3000/api/runs/$RUN
HTTP 200
{
  "id": "98ab8782-66f2-4854-ac8c-3b7fd0ec9f7b",
  "workflowId": "47205041-2e38-4379-b1f9-179b3dce0290",
  "workflowName": "Order triage",
  "version": 1,
  "mode": "published",
  "status": "succeeded",
  "rerunOfRunId": null,
  "createdAt": "2026-12-04T20:36:59.401Z",
  "startedAt": "2026-12-04T20:36:59.500Z",
  "finishedAt": "2026-12-04T20:36:59.619Z",
  "cancellationRequestedAt": null,
  "payload": {
    "total": 250,
    "orderId": "A-17"
  },
  "outputs": [
    {
      "nodeId": "00000000-0000-4000-8000-000000000005",
      "output": {
        "label": "Order A-17",
        "decision": "review"
      },
      "nodeName": "large"
    }
  ],
  "failedStep": null
}

$ curl -s -b cookies.txt http://localhost:3000/api/runs/$RUN/steps
HTTP 200
{
  "steps": [
    {
      "id": "a43e5ac1-9354-4071-bf54-c3be5ef87f67",
      "nodeId": "00000000-0000-4000-8000-000000000001",
      "nodeName": "start",
      "nodeKind": "manualTrigger",
      "status": "succeeded",
      "createdAt": "2026-12-04T20:36:59.401Z",
      "startedAt": "2026-12-04T20:36:59.500Z",
      "finishedAt": "2026-12-04T20:36:59.520Z",
      "attempts": [
        {
          "attemptNo": 1,
          "status": "succeeded",
          "startedAt": "2026-12-04T20:36:59.500Z",
          "finishedAt": "2026-12-04T20:36:59.520Z",
          "errorCode": null,
          "error": null
        }
      ]
    },
    {
      "id": "36c6938a-8846-4493-b8cd-1bceca00d9fa",
      "nodeId": "00000000-0000-4000-8000-000000000002",
      "nodeName": "classify",
      "nodeKind": "set",
      "status": "succeeded",
      "createdAt": "2026-12-04T20:36:59.520Z",
      "startedAt": "2026-12-04T20:36:59.533Z",
      "finishedAt": "2026-12-04T20:36:59.547Z",
      "attempts": [
        {
          "attemptNo": 1,
          "status": "succeeded",
          "startedAt": "2026-12-04T20:36:59.533Z",
          "finishedAt": "2026-12-04T20:36:59.547Z",
          "errorCode": null,
          "error": null
        }
      ]
    },
    {
      "id": "cdd79897-c877-4609-bbce-384836fb314c",
      "nodeId": "00000000-0000-4000-8000-000000000003",
      "nodeName": "isLarge",
      "nodeKind": "ifElse",
      "status": "succeeded",
      "createdAt": "2026-12-04T20:36:59.547Z",
      "startedAt": "2026-12-04T20:36:59.558Z",
      "finishedAt": "2026-12-04T20:36:59.570Z",
      "attempts": [
        {
          "attemptNo": 1,
          "status": "succeeded",
          "startedAt": "2026-12-04T20:36:59.558Z",
          "finishedAt": "2026-12-04T20:36:59.570Z",
          "errorCode": null,
          "error": null
        }
      ]
    },
    {
      "id": "13f17f60-8264-4d3b-9a08-52a2c5f9d767",
      "nodeId": "00000000-0000-4000-8000-000000000006",
      "nodeName": "small",
      "nodeKind": "end",
      "status": "skipped",
      "createdAt": "2026-12-04T20:36:59.570Z",
      "startedAt": null,
      "finishedAt": "2026-12-04T20:36:59.570Z",
      "attempts": []
    },
    {
      "id": "5806861e-92d5-48d5-8d6d-48c11bf59eae",
      "nodeId": "00000000-0000-4000-8000-000000000004",
      "nodeName": "notify",
      "nodeKind": "log",
      "status": "succeeded",
      "createdAt": "2026-12-04T20:36:59.570Z",
      "startedAt": "2026-12-04T20:36:59.583Z",
      "finishedAt": "2026-12-04T20:36:59.597Z",
      "attempts": [
        {
          "attemptNo": 1,
          "status": "succeeded",
          "startedAt": "2026-12-04T20:36:59.583Z",
          "finishedAt": "2026-12-04T20:36:59.597Z",
          "errorCode": null,
          "error": null
        }
      ]
    },
    {
      "id": "a2e5d867-08de-4e0a-9f35-b6bd24a8374f",
      "nodeId": "00000000-0000-4000-8000-000000000005",
      "nodeName": "large",
      "nodeKind": "end",
      "status": "succeeded",
      "createdAt": "2026-12-04T20:36:59.597Z",
      "startedAt": "2026-12-04T20:36:59.609Z",
      "finishedAt": "2026-12-04T20:36:59.619Z",
      "attempts": [
        {
          "attemptNo": 1,
          "status": "succeeded",
          "startedAt": "2026-12-04T20:36:59.609Z",
          "finishedAt": "2026-12-04T20:36:59.619Z",
          "errorCode": null,
          "error": null
        }
      ]
    }
  ]
}

STEP=36c6938a-8846-4493-b8cd-1bceca00d9fa

$ curl -s -b cookies.txt http://localhost:3000/api/runs/$RUN/steps/$STEP
HTTP 200
{
  "id": "36c6938a-8846-4493-b8cd-1bceca00d9fa",
  "nodeId": "00000000-0000-4000-8000-000000000002",
  "nodeName": "classify",
  "nodeKind": "set",
  "status": "succeeded",
  "createdAt": "2026-12-04T20:36:59.520Z",
  "startedAt": "2026-12-04T20:36:59.533Z",
  "finishedAt": "2026-12-04T20:36:59.547Z",
  "attempts": [
    {
      "attemptNo": 1,
      "status": "succeeded",
      "startedAt": "2026-12-04T20:36:59.533Z",
      "finishedAt": "2026-12-04T20:36:59.547Z",
      "errorCode": null,
      "error": null
    }
  ],
  "input": {
    "total": 250,
    "orderId": "A-17"
  },
  "output": {
    "label": "Order A-17",
    "total": 250,
    "orderId": "A-17"
  }
}
```

The run took 119 ms from its first step to its last, and was over at the first poll. The step list shows the branch that was not taken: `small` is `skipped` and has no attempts. The keys of `payload` come back in a different order than they were sent in, because PostgreSQL's JSONB does not keep the order of keys.

The Log node wrote its record to the worker's standard output, where log records go until they are persisted (Phase 4):

```text
{"time":"2026-12-04T20:36:59.596Z","source":"node","level":"info","message":"Large order A-17: 250","data":{"label":"Order A-17","total":250,"orderId":"A-17"},"runId":"98ab8782-66f2-4854-ac8c-3b7fd0ec9f7b","nodeId":"00000000-0000-4000-8000-000000000004","attempt":1}
```

### 4. A draft with structural errors

`draft-broken.json` is `draft.json` with `"revision": 2`, the condition of `isLarge` changed to `{{ input.total > }}`, and the edge to `small` removed. The save is accepted, because a save checks the shape only. Validation names both errors; publishing and a test run are refused with the same list, and the workflow still has one version.

```text
$ curl -s -b cookies.txt -X PUT http://localhost:3000/api/workflows/$WF/draft -H "Content-Type: application/json" -d @draft-broken.json
HTTP 200
{
  "revision": 3,
  "updatedAt": "2026-12-04T20:37:00.505Z"
}

$ curl -s -b cookies.txt -X POST http://localhost:3000/api/workflows/$WF/draft/validate
HTTP 200
{
  "valid": false,
  "errors": [
    {
      "code": "UNREACHABLE_NODE",
      "message": "Node 00000000-0000-4000-8000-000000000006 is not reachable from trigger",
      "nodeId": "00000000-0000-4000-8000-000000000006"
    },
    {
      "code": "INVALID_NODE_CONFIG",
      "message": "Invalid config for ifElse node: condition: Expected a value but found the end of the expression",
      "nodeId": "00000000-0000-4000-8000-000000000003"
    }
  ]
}

$ curl -s -b cookies.txt -X POST http://localhost:3000/api/workflows/$WF/publish
HTTP 422
{
  "error": "Draft is not valid and cannot be published",
  "code": "WORKFLOW_INVALID",
  "details": [
    {
      "code": "UNREACHABLE_NODE",
      "message": "Node 00000000-0000-4000-8000-000000000006 is not reachable from trigger",
      "nodeId": "00000000-0000-4000-8000-000000000006"
    },
    {
      "code": "INVALID_NODE_CONFIG",
      "message": "Invalid config for ifElse node: condition: Expected a value but found the end of the expression",
      "nodeId": "00000000-0000-4000-8000-000000000003"
    }
  ]
}

$ curl -s -b cookies.txt -X POST http://localhost:3000/api/workflows/$WF/draft/runs -H "Content-Type: application/json" -d '{"payload":{"orderId":"A-18","total":50}}'
HTTP 422
{
  "error": "Draft is not valid and cannot be run",
  "code": "WORKFLOW_INVALID",
  "details": [
    {
      "code": "UNREACHABLE_NODE",
      "message": "Node 00000000-0000-4000-8000-000000000006 is not reachable from trigger",
      "nodeId": "00000000-0000-4000-8000-000000000006"
    },
    {
      "code": "INVALID_NODE_CONFIG",
      "message": "Invalid config for ifElse node: condition: Expected a value but found the end of the expression",
      "nodeId": "00000000-0000-4000-8000-000000000003"
    }
  ]
}

$ curl -s -b cookies.txt http://localhost:3000/api/workflows/$WF/versions
HTTP 200
{
  "versions": [
    {
      "version": 1,
      "publishedAt": "2026-12-04T20:36:59.193Z"
    }
  ],
  "nextCursor": null
}
```

### 5. A cancel

The worker process was stopped first, so that the run stays `queued`. The cancel takes effect at once and answers `200`: the trigger step is `skipped`, and the run never started. A cancel of the run from section 3, which had succeeded, is refused.

```text
(worker stopped)

$ curl -s -b cookies.txt -X POST http://localhost:3000/api/workflows/$WF/runs -H "Content-Type: application/json" -d '{"payload":{"orderId":"A-19","total":50}}'
HTTP 202
{
  "runId": "2c4a17b3-95c6-47c4-855d-d9ecbaf91d66",
  "status": "queued",
  "mode": "published"
}

RUN2=2c4a17b3-95c6-47c4-855d-d9ecbaf91d66

$ curl -s -b cookies.txt -X POST http://localhost:3000/api/runs/$RUN2/cancel
HTTP 200
{
  "id": "2c4a17b3-95c6-47c4-855d-d9ecbaf91d66",
  "workflowId": "47205041-2e38-4379-b1f9-179b3dce0290",
  "workflowName": "Order triage",
  "version": 1,
  "mode": "published",
  "status": "canceled",
  "rerunOfRunId": null,
  "createdAt": "2026-12-04T20:37:02.615Z",
  "startedAt": null,
  "finishedAt": "2026-12-04T20:37:03.038Z",
  "cancellationRequestedAt": "2026-12-04T20:37:03.038Z"
}

$ curl -s -b cookies.txt http://localhost:3000/api/runs/$RUN2/steps
HTTP 200
{
  "steps": [
    {
      "id": "fa0ea28d-07ac-4e96-8348-cd491c5bef2f",
      "nodeId": "00000000-0000-4000-8000-000000000001",
      "nodeName": "start",
      "nodeKind": "manualTrigger",
      "status": "skipped",
      "createdAt": "2026-12-04T20:37:02.615Z",
      "startedAt": null,
      "finishedAt": "2026-12-04T20:37:03.038Z",
      "attempts": []
    }
  ]
}

$ curl -s -b cookies.txt -X POST http://localhost:3000/api/runs/$RUN/cancel
HTTP 409
{
  "error": "Run has already succeeded and cannot be canceled",
  "code": "RUN_FINISHED"
}

$ curl -s -b cookies.txt "http://localhost:3000/api/runs?workflowId=$WF"
HTTP 200
{
  "runs": [
    {
      "id": "2c4a17b3-95c6-47c4-855d-d9ecbaf91d66",
      "workflowId": "47205041-2e38-4379-b1f9-179b3dce0290",
      "workflowName": "Order triage",
      "version": 1,
      "mode": "published",
      "status": "canceled",
      "rerunOfRunId": null,
      "createdAt": "2026-12-04T20:37:02.615Z",
      "startedAt": null,
      "finishedAt": "2026-12-04T20:37:03.038Z",
      "cancellationRequestedAt": "2026-12-04T20:37:03.038Z"
    },
    {
      "id": "98ab8782-66f2-4854-ac8c-3b7fd0ec9f7b",
      "workflowId": "47205041-2e38-4379-b1f9-179b3dce0290",
      "workflowName": "Order triage",
      "version": 1,
      "mode": "published",
      "status": "succeeded",
      "rerunOfRunId": null,
      "createdAt": "2026-12-04T20:36:59.401Z",
      "startedAt": "2026-12-04T20:36:59.500Z",
      "finishedAt": "2026-12-04T20:36:59.619Z",
      "cancellationRequestedAt": null
    }
  ],
  "nextCursor": null
}
```

What the walk-through does not show: a cancel that answers `202` because a step is executing. None of the five nodes runs long enough to be caught by a second `curl` command. That case is covered by the tests in `apps/api/src/__tests__/cancel.test.ts`, which hold a node's `execute` open while the cancel is sent, with real workers in the test process.

## Guarantees

Each of these has tests against a real PostgreSQL, connected with the roles the services use. The files are in `apps/api/src/__tests__/` and `packages/database/src/__tests__/`.

- **A user reaches only their own data through the API.** On every route, a workflow, version, run, or step of another user is answered exactly like a missing one (`workflows.test.ts`, `versions.test.ts`, `runStarts.test.ts`, `runs.test.ts`, `cancel.test.ts`).
- **A save does not overwrite newer work.** Of two saves of the same revision at the same moment, exactly one wins; the other gets `409 DRAFT_CONFLICT` with the current revision (`workflows.test.ts`).
- **A published version never changes, and version numbers have no gaps or duplicates.** Two publishes at the same moment produce versions `n` and `n + 1` (`versions.test.ts`).
- **What was validated is what is stored.** Publishing and a test run validate the draft and copy it inside one transaction that keeps a save out. A draft with structural errors is refused by both with the list the validate route returns (`versions.test.ts`, `runStarts.test.ts`).
- **A run executes the definition it was started on.** A published run is pinned to its version, a test run to its snapshot; saving the draft afterwards changes neither (`runStarts.test.ts`).
- **A start is all or nothing.** The run, its trigger step, and its job are stored in one transaction, and a start that is refused leaves nothing behind, not even its idempotency key (`runStarts.test.ts`).
- **The same `Idempotency-Key` starts one run,** whether the two requests come one after the other or together (`runStarts.test.ts`).
- **A cancel request always ends in `canceled`.** After it, no new step starts, the run cannot become `succeeded` or `failed`, and a `canceled` run has no step still executing. The result of a step that was in flight is kept (`cancel.test.ts` in both folders).
- **The engine's guarantees are untouched.** The Phase 1 tests of claiming, fencing, atomic completion, and recovery (`queries.test.ts`, `worker.integration.test.ts`) pass unchanged.
- **The service roles cannot change the schema, and each holds the least that works.** `CREATE`, `ALTER`, `DROP`, and `TRUNCATE` are refused for both; the worker's role cannot read `users` or `sessions`. Each of the 46 table privileges was shown to be needed by taking it away alone and seeing a suite fail; `roles.test.ts` pins the list.
- **The login limit holds under concurrency.** Logins that arrive together cannot pass it, and a refused login costs no bcrypt work (`login-limiter.test.ts` in `packages/auth`, `login.test.ts`).
- **A mistake of the caller is never a `500`.** Malformed JSON, a wrong content type, values PostgreSQL would refuse, and numbers out of range are answered with a `4xx` and a code (`http.test.ts` and the route tests).

## Non-guarantees

Phase 1's list still holds ([Phase 1 checkpoint](PHASE_1_CHECKPOINT.md#non-guarantees)): side effects are at-least-once, leases are not renewed, the retry policy is fixed, log records are not persisted. Two of its entries are settled: there is an API now, and a definition is validated when it is published. Added by this phase:

- **The owner filter is application code.** Every query a route calls filters on the owner, and nothing in PostgreSQL backs that yet: the API's role can read and write every user's rows in its tables. Row-level security is Phase 3.
- **A cancel does not interrupt a node.** It takes effect when the executing node returns or its lease ends (30 seconds). If the worker that held a step died and no other worker is running, the cancel completes with a second request after the lease has ended.
- **A repeated `Idempotency-Key` is not compared with the first request.** The second request gets the first run back whatever its own payload, version, or route was. Keys are unique per workflow and never expire.
- **Nothing is deleted.** Workflows are archived. Versions, snapshots (one per test run), runs, steps, and idempotency keys accumulate; neither service role may delete them.
- **The run list across workflows has no index.** Measured on 200,000 runs: about 20 ms for a page of one owner's runs, 0.2 ms for a page of one workflow's.
- **The step list is not paged.** A run has at most one step per node, and the size of a definition is bounded only by the 1 MB body limit.
- **The definition a test run executed cannot be read through a route.** A published run names its version, which can be read; a test run's snapshot cannot, and the draft may have changed since.
- **Unknown keys inside a definition are dropped without a message.** Request bodies are strict; the definition inside them is not.
- **The configuration schemas of the node catalog are a hint.** They are generated from the Zod schemas and are loose in places (any JSON value is `{}`). The validate routes are the authority.
- **Only a manual trigger can be published.** No other trigger kind is registered, so `TRIGGER_NOT_MANUAL` is reachable only with a version written straight into the database, which is how its test reaches it.
- **A draft save does not change the workflow's `updatedAt`.** That field is the last rename, archive, or restore; the draft has its own.
- **The login limit counts per address.** An attacker with many addresses gets around it. Behind a reverse proxy that is not named in `TRUST_PROXY`, all clients share the proxy's address and its count.
- **The API's role can read the password hashes,** which the login needs. It cannot write `users`.
- **TLS to the database is not enforced.** A connection string without `sslmode` connects unencrypted, also to a remote host. `COOKIE_SECURE=false` is not checked to be used on `localhost` only; the API logs a warning while it is set.
- **The two role names are fixed and belong to the PostgreSQL server.** Two installations on one server share them and their passwords. Setting a password sends it inside an `ALTER ROLE` statement, which a server that logs statements will log.
- **One user.** The setup wizard creates one admin. There is no user management and no password change.

## Tests

| Package | Tests | Skipped without a database |
| --- | ---: | ---: |
| `packages/expressions` | 177 | |
| `packages/schemas` | 146 | |
| `packages/engine` | 145 | |
| `packages/nodes` | 279 | |
| `packages/database` | 418 | 403 |
| `packages/auth` | 32 | |
| `apps/api` | 733 | 284 |
| `apps/cli` | 30 | |
| `apps/worker` | 46 | 11 |
| **Total** | **2,006** | **698** |

```bash
pnpm typecheck   # tsc -b for the whole repo
pnpm test        # every package; database tests are skipped
```

The database tests need a PostgreSQL server that may be modified, and a role on it that may create roles. Each test file creates its own schema and drops it afterwards. A throwaway container is enough:

```bash
docker run -d --rm --name tinyflow-test-pg -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:16-alpine
TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres pnpm test
docker stop tinyflow-test-pg
```

Do not point `TEST_DATABASE_URL` at the database of a running TinyFlow stack.

Last full run (2026-12-04, at `d4c037c`): `tsc -b` clean; 2,006 of 2,006 tests passed with `TEST_DATABASE_URL` set; 1,308 passed and 698 were skipped without it. Phase 1 ended with 741 tests.

## Not verified

- **The Docker Compose stack.** It has not been built or started with the code of Phase 1 or Phase 2. The containers that exist hold old images and a database without migrations 003, 004, and 005; they were not touched. `docker-compose.yml` was rendered with placeholder values (`docker compose config`) and nothing more. The steps to update and check an existing installation are in the [README](../README.md#upgrading-an-installation-from-before-the-database-roles) and in the [handoff](PHASE_2_HANDOFF.md#2-what-to-review).
- **A TLS connection to PostgreSQL.** What the `pg` driver does with each `sslmode` value is pinned by a test. No connection to a server with a certificate was made.
- **A `202` cancel between separate processes.** See the end of the walk-through.
- **The API behind a reverse proxy.** How `TRUST_PROXY` is read is tested; no proxy was put in front of the API.
- **Other platforms and versions.** Everything ran on Windows 11 with Node.js 26.7.0 against PostgreSQL 16. Shutdown on `SIGTERM` in the real processes is still unverified, as in Phase 1.

## Open items

- The review of this phase: the judgment calls listed under each step in [PHASE_2_PLAN.md §3](PHASE_2_PLAN.md#3-steps); [PHASE_2_HANDOFF.md](PHASE_2_HANDOFF.md#2-what-to-review) names the ones that most deserve a second look.
- Still open from Phase 1: the review of its judgment calls ([PHASE_1_NODE_HARDENING.md §4](PHASE_1_NODE_HARDENING.md#4-implementation-notes)) and the Docker verification.

## Next

**Phase 3, row-level security** ([spec.md §14](spec.md#14-roadmap)): policies in PostgreSQL behind the owner filters of the queries. Its starting points and the decisions it needs before any code are in [system-design.md §12.1](system-design.md#121-database-access) and in the [handoff](PHASE_2_HANDOFF.md#4-starting-points-for-phase-3). It needs a plan of its own, and approval of that plan.

After it, Phase 4 (actions and reliability): `httpRequest`, `delay`, the webhook trigger and its receiver, retry policies with backoff, lease renewal, persisted step logs.
