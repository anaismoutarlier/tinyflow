# TinyFlow Phase 3 Handoff

**Status (2026-12-09):** Phase 3 (row-level security) is implemented and waits for its review. All six steps are done. Steps 1 to 5 are committed, the last one as `bc2d168`. Step 6 (the proof by hand, the measurements, and the documents) changed no code and no test; its documents were in the working tree when this was written. Nothing of Phase 4 has been started.

This document is for whoever reviews the phase, and for whoever plans the next one. It says where the phase stands, what to review, what an existing installation has to do, and what Phase 4 starts from. Section 3 is the proof: the walk-through with its output, and what the policies cost.

| Document | Use it for |
| --- | --- |
| [PHASE_3_PLAN.md](PHASE_3_PLAN.md) | The approved decisions (R1–R12), what was tried on a scratch database before any code, the six steps, and a "Done" note under each with every judgment call |
| [system-design.md §12.1](system-design.md#121-database-access) | What stands between a caller and the data, layer by layer; the privileges; row-level security as it is built; what it costs |
| [database-diagram.md](database-diagram.md) | Every table with its `owner_id` and its keys, the five [functions](database-diagram.md#functions), and the [policies](database-diagram.md#row-level-security) table by table |
| [spec.md §14](spec.md#14-roadmap) | The criterion of the phase |
| [README](../README.md) | What someone who installs or upgrades TinyFlow reads about the roles and the upgrade |
| [PHASE_2_HANDOFF.md](PHASE_2_HANDOFF.md), [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md) | What the API does, route by route. Phase 3 changed no route and no answer. Also the Phase 2 items that are still open |

---

## 1. Where the phase stands

| Step | Content | State |
| --- | --- | --- |
| 1 | The tests of `packages/database` under the application roles | Done 2026-12-04, committed in `cae703c` |
| 2 | Migration `006`: an owner on every table | Done 2026-12-04, committed in `cae703c` |
| 3 | Migration `007`: login and sessions through functions | Done 2026-12-07, committed as `bc50be9` |
| 4 | Every owner-scoped method states its user | Done 2026-12-07, committed as `26560d8` |
| 5 | Migration `008`: the policies; `checkRole` warns when policies do not apply to a role, and (an addition of 2026-12-08) when a role has a privilege without a policy | Done 2026-12-08, committed as `bc2d168` |
| 6 | Proof by hand, measurements, documents | Done 2026-12-09; documents only, in the working tree |

Test numbers, measured on 2026-12-09 at `bc2d168`:

- `pnpm test` with `TEST_DATABASE_URL`: 2,381 of 2,381 pass (expressions 177, schemas 146, engine 145, auth 35, nodes 279, database 786, cli 30, worker 46, api 737).
- `pnpm test` without it: 1,311 pass, 1,070 database tests are skipped.
- `pnpm typecheck`: clean.

Phase 2 ended with 2,006. The 375 tests that were added are all in `packages/database` (368), `apps/api` (4), and `packages/auth` (3). No existing test changed what it expects of a route: the API answers what it answered.

What exists now, in one paragraph; [system-design.md §12.1](system-design.md#121-database-access) has it in full. Each of the twelve tables that hold a user's data has an `owner_id`, tied to the owner of its parent row by a foreign key. The API has no privilege on `users` and `sessions` and calls five functions instead. Row-level security is on for the twelve tables: the API's role reaches the rows of the user its transaction has stated, the worker's role reaches every row of its six tables, and the role that owns the tables is outside the policies. Every `DatabaseClient` method that takes an owner's ID states it at the start of a transaction. The API and the worker warn at startup about a role that policies do not apply to, and about a role that has a privilege on a table and no policy for it. One test file lists every table and every function of the schema and fails for one that is not on its list.

---

## 2. What to review

### The proof

[Section 3](#3-the-proof) holds the walk-through as it was run on 2026-12-09: the API as `tinyflow_api` with two users, each with a workflow that the worker ran; then `psql` as `tinyflow_api` with no user stated, with one, and with the other, sending statements that have no owner filter; `psql` as `tinyflow_worker`; and the API started with only `DATABASE_URL`. After it come the measurements of [PHASE_3_PLAN.md §2.2](PHASE_3_PLAN.md#22-what-the-policies-cost), repeated on a database built by the migrations.

The criterion of [spec.md §14](spec.md#14-roadmap) has two halves. "A query sent with the API's role and without an owner filter returns only the current user's rows, and none when no user is stated" is parts 3 and 4 of the walk-through. "The complete test suite passes with the policies switched on" is the test numbers above; the suite connects as the two service roles, and only seeding uses the owner.

What the proof does not show is under [Still open](#7-still-open): the Docker Compose stack, and an upgrade of an installation that holds data, which the tests cover and the walk-through does not.

### The judgment calls

Every choice that the approved decisions did not settle is in the "Done" note of its step in [PHASE_3_PLAN.md §4](PHASE_3_PLAN.md#4-steps). Those notes are the one full list; they are not copied here. The decisions that were approved before any code are in [section 6](#6-the-decisions-and-what-the-steps-found).

The calls below are the ones that most deserve a second look: each either goes beyond what a decision said, limits what can be built later, or changes what someone who runs TinyFlow sees.

| Step | Call | Why it is on this list |
| --- | --- | --- |
| [1](PHASE_3_PLAN.md#step-1--the-tests-of-packagesdatabase-under-the-application-roles) | `seedRun` writes its three rows itself instead of sharing the insert of `startRun` | Two places write a run; a change to one has to reach the other |
| [2](PHASE_3_PLAN.md#step-2--migration-006-an-owner-on-every-table) | The API writes the `ownerId` it was called with and does not copy the owner of the parent row in SQL | A wrong caller is refused by the key instead of passing it; it also means the key is what a bug meets |
| 2 | No key follows a change of owner: a workflow that has rows below it cannot be handed to another user | Nothing does that today; if it is ever built, it starts with a migration |
| 2 | `runs.rerun_of_run_id` and `trigger_deliveries.run_id` keep their single-column keys | The only two references between user data that are not tied to one owner by the schema |
| [3](PHASE_3_PLAN.md#step-3--migration-007-login-and-sessions-through-functions) | `session_create` takes any user's ID | Whoever holds the API's connection string can create a session for a user whose ID they know. They could before; R3 does not narrow it |
| 3 | The functions compare the token hash as `char(64)` | Found by measuring: compared as text, every request scanned `sessions` |
| [4](PHASE_3_PLAN.md#step-4--every-owner-scoped-method-states-its-user) | The test that closes the list of methods finds them by the name of their first parameter, `ownerId` | A method that takes the owner under another name is not found by it |
| [5](PHASE_3_PLAN.md#step-5--migration-008-the-policies) | A superuser gets two warnings at startup, the one from Phase 2 and the new one | R11 asks for "a third warning"; the log of a process started with only `DATABASE_URL` grew by a line |
| 5 | `rls.test.ts` runs everything a second time on a database where the API's role is granted every privilege on the twelve tables | The only place the policies of `sessions` and `credentials` and the missing one of `users` can be seen. The grant is in the test's schema only |
| 5 | Each policy was dropped, opened, and switched off in turn, 40 runs, where the plan asked for a drop | A policy that lets too much through is noticed by `rls.test.ts` and `catalog.test.ts` only: the 737 tests of the API pass on such a database |
| 5, addition | A role with a privilege and no policy is reported at startup, not refused | A worker without its policies starts, logs one warning, and finds nothing to do |
| 5, addition | `assertWorkerSeesEveryRow` also asks `checkRole`, so a test that waits for a worker fails when any of the worker's six policies is missing | More tests fail for one dropped policy than need it; they fail in seconds instead of minutes |
| 5, addition | Not done: telling "the run is not visible" from "the lease is lost" in the worker's own error | It was the second of three proposals and was not asked for. Phase 4 touches the same code |
| [6](PHASE_3_PLAN.md#step-6--proof-and-documents) | The measurements compare the API's role with the owner of the tables on one schema, and do not rebuild the variants of the plan | "No policies" is what the owner gets; the variants A and C were not built |
| 6 | The README advises `docker compose stop api worker` before the setup step of an upgrade | Written from what the migrations do to old code. Not tried on the stack |
| 6 | This handoff holds the walk-through; there is no checkpoint document for Phase 3 | Phase 2 had both. No route changed, so [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md) still describes what the API does |
| 6 | [PHASE_2_HANDOFF.md](PHASE_2_HANDOFF.md) got a note at its top and was otherwise left as written | It still names `t.db` and `DatabaseClient.createRun`, which are gone |

Where the tests were not written first, or passed before their code existed, is stated in each "Done" note under "Test first".

### What an existing installation has to do

Nothing new is configured: no variable, no role, no password. The three migrations reach an installation through the setup step, like every migration before them.

```bash
docker compose build
docker compose stop api worker        # see below
docker compose run --rm setup         # applies 006, 007, and 008
docker compose up -d api worker
```

- **The old services do not work against the migrated database, and the new ones do not work against the old one.** Migrate and restart together.

    | After | A service that runs the code from before | The new code without the migration |
    | --- | --- | --- |
    | `006` | The API and the worker fail on their first insert into one of the eight tables: `owner_id` is `NOT NULL`. Reading still works. | Fails on the first statement that names the column. |
    | `007` | The API is refused on `users` at every login and on `sessions` at every request. | "function does not exist" at every login and every request. |
    | `008` | An API from before step 4 states no user: it finds no row and cannot add one, without an error from PostgreSQL. The worker is not affected by this one. | Nothing: without policies the code works as before. |

- **Stopping the two services first** keeps requests from failing and steps from being attempted between the migration and the restart. Nothing is lost either way: a run that was under way keeps its job, and the new worker carries it on. `migration-006.test.ts` shows that for a run queued before the migration.
- **Logins stay valid.** Sessions are not touched; `session_validate` finds a session that was created before `007`.
- **`006` adds a column to eight tables, fills it from the parent row, and builds three unique constraints, eight foreign keys, and one index, in one transaction.** On the tests' data that takes no time. How long it takes on a large database was not measured; the tables are locked while it runs.
- **Afterwards,** in the logs of `api` and `worker`: no line that starts with "! Connected to PostgreSQL as". Each such line is a warning of `checkRole` and says what is wrong with the role.
- **A role that was given privileges by hand,** for reports or a backup, is shown no row of the twelve tables after `008`, unless it is a superuser, has `BYPASSRLS`, or owns the tables. It needs a policy of its own. From the PostgreSQL documentation, not tried: `pg_dump` run as such a role stops with an error instead of writing a dump with rows missing; run as the owner, which is what `DATABASE_URL` names, it is not affected and writes the policies into the dump.
- **An installation from before the database roles** (before step 8 of Phase 2) first needs the two role passwords in `.env`: the four steps of the [README](../README.md#upgrading-an-installation-from-before-the-database-roles).

### Reviewer action on the Docker stack

Not done; the stack was not touched in Phase 1, 2, or 3. The containers `tinyflow-api-1`, `tinyflow-worker-1`, and `tinyflow-postgres-1` hold old images and a database without migrations `003` to `008`. It is an installation from before the database roles, so it needs, in this order:

1. `TINYFLOW_API_DB_PASSWORD` and `TINYFLOW_WORKER_DB_PASSWORD` in `.env`: at least 8 characters, letters, digits, and `- . _ ~` only.
2. `COOKIE_SECURE=false` in `.env` if it is not there and the API is reached over plain HTTP.
3. The four commands above.
4. In the logs of `api` and `worker`: no warning that starts with "Connected to PostgreSQL as".

After them, the `curl` commands of [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md#the-walk-through) can be repeated against the stack, and the `psql` part of this document with the stack's own passwords. That is also the Phase 1 Docker verification, which is still open ([PHASE_1_HANDOFF.md](PHASE_1_HANDOFF.md#1-verify-the-docker-stack-the-one-open-success-criterion)).

---

## 3. The proof

### The walk-through

Run on 2026-12-09 at `bc2d168`, on Windows 11 with Node.js 26.7.0, `curl` 8.21.0, and PostgreSQL 16.16 in the throwaway container the tests use (`tinyflow-test-pg`, port 55432), in a database of its own that was dropped afterwards. The passwords below existed only there.

What is shown is what was sent and what came back. Three things were changed for reading:

- The `curl` commands were sent by a small script that prints each command, the status, and the body. The bodies were re-indented. An ID that had been seen before is printed as the name of a shell variable: `$WF_A` and `$RUN_A` are the first user's workflow and run, `$WF_B` and `$RUN_B` the second user's.
- `psql` ran inside the container with `-a`, which prints each statement before its result, and read the statements from a file. `:'admin'`, `:'second'`, `:'wf_a'`, and `:'run_b'` are `psql` variables that hold the four IDs.
- `psql` writes errors to another stream than results, and three errors arrived one line late in the capture. Each is shown here under the statement it belongs to.

#### 1. Setup: one database, two users, the API and the worker as their roles

```text
$ docker exec tinyflow-test-pg psql -U postgres -c "CREATE DATABASE tinyflow_proof"

$ DATABASE_URL=postgres://postgres:test@localhost:55432/tinyflow_proof \
  TINYFLOW_API_DB_PASSWORD=walkthrough-api-pw TINYFLOW_WORKER_DB_PASSWORD=walkthrough-worker-pw \
  TINYFLOW_ADMIN_USERNAME=admin TINYFLOW_ADMIN_PASSWORD=walkthrough-admin-pw \
  pnpm --filter @tinyflow/cli run setup
✓ Applied migrations: 001_initial.sql, 002_sessions.sql, 003_step_durability.sql, 004_http_api.sql, 005_access_hardening.sql, 006_owner_columns.sql, 007_login_functions.sql, 008_row_level_security.sql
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
{"time":"2026-12-09T23:12:43.606Z","source":"worker","level":"info","message":"Worker started","workerId":"worker-4803e78c-1eae-47e6-8878-cf4059cab708"}
```

Neither process logged a warning about its role: none of the four things `checkRole` looks for is true of `tinyflow_api` or `tinyflow_worker` on a database the migrations built.

The product has one user, the admin the wizard creates. The second user was inserted by hand, as the owner of the tables, with a bcrypt hash of cost 12 as the wizard makes it, and the same shape of row (`id` and `owner_id` are the same value):

```sql
WITH u AS (SELECT gen_random_uuid() AS id)
INSERT INTO users (id, owner_id, username, password_hash) SELECT id, id, 'second', :'hash' FROM u;
```

#### 2. Two users through the API

Both log in, through `login_lookup` and `session_create`, since the API's role cannot read `users` or write `sessions` itself.

```text
$ curl -s -c admin.txt -X POST http://localhost:3000/auth/login -H 'Content-Type: application/json' -d '{"username":"admin","password":"walkthrough-admin-pw"}'
200
{
  "userId": "36e0e738-4910-4752-8507-ac4918323190"
}

$ curl -s -c second.txt -X POST http://localhost:3000/auth/login -H 'Content-Type: application/json' -d '{"username":"second","password":"walkthrough-second-pw"}'
200
{
  "userId": "df5618e0-c2f8-479f-b4d1-b003db405b30"
}

$ curl -s -b admin.txt http://localhost:3000/auth/me
200
{
  "userId": "36e0e738-4910-4752-8507-ac4918323190"
}

$ curl -s -b second.txt http://localhost:3000/auth/me
200
{
  "userId": "df5618e0-c2f8-479f-b4d1-b003db405b30"
}
```

Each creates a workflow, saves a draft, publishes it, and starts it. The draft is the one of the Phase 2 walk-through ([`draft.json` there](PHASE_2_CHECKPOINT.md#2-create-save-validate-publish)): a manual trigger, a Set node, an If / Else on the order total, a Log node on the `true` branch, and one End node per branch. `draft-admin.json` and `draft-second.json` differ in `definition.id` only, which is the ID of the workflow each is saved to.

```text
$ curl -s -b admin.txt -X POST http://localhost:3000/api/workflows -H 'Content-Type: application/json' -d '{"name":"Order triage"}'
201
{
  "id": "cd4ae995-58ed-4bdd-968c-03925e665e4b",
  "name": "Order triage",
  "createdAt": "2026-12-09T23:15:22.164Z",
  "updatedAt": "2026-12-09T23:15:22.164Z",
  "archivedAt": null,
  "latestVersion": null,
  "draftRevision": 1
}

$ curl -s -b admin.txt -X PUT http://localhost:3000/api/workflows/$WF_A/draft -H 'Content-Type: application/json' -d @draft-admin.json
200
{
  "revision": 2,
  "updatedAt": "2026-12-09T23:15:22.280Z"
}

$ curl -s -b admin.txt -X POST http://localhost:3000/api/workflows/$WF_A/publish
201
{
  "version": 1,
  "publishedAt": "2026-12-09T23:15:22.445Z"
}

$ curl -s -b admin.txt -X POST http://localhost:3000/api/workflows/$WF_A/runs -H 'Content-Type: application/json' -d '{"payload":{"orderId":"A-17","total":250}}'
202
{
  "runId": "b9750fe1-2f66-453b-b7c0-5c8a1d069cd2",
  "status": "queued",
  "mode": "published"
}

$ curl -s -b second.txt -X POST http://localhost:3000/api/workflows -H 'Content-Type: application/json' -d '{"name":"Returns"}'
201
{
  "id": "ee56562d-eaac-4cf7-95f2-fa6d453e0f03",
  "name": "Returns",
  "createdAt": "2026-12-09T23:15:22.536Z",
  "updatedAt": "2026-12-09T23:15:22.536Z",
  "archivedAt": null,
  "latestVersion": null,
  "draftRevision": 1
}

$ curl -s -b second.txt -X PUT http://localhost:3000/api/workflows/$WF_B/draft -H 'Content-Type: application/json' -d @draft-second.json
200
{
  "revision": 2,
  "updatedAt": "2026-12-09T23:15:22.576Z"
}

$ curl -s -b second.txt -X POST http://localhost:3000/api/workflows/$WF_B/publish
201
{
  "version": 1,
  "publishedAt": "2026-12-09T23:15:22.616Z"
}

$ curl -s -b second.txt -X POST http://localhost:3000/api/workflows/$WF_B/runs -H 'Content-Type: application/json' -d '{"payload":{"orderId":"B-3","total":40}}'
202
{
  "runId": "a5f8e39a-525c-41d1-ac9f-456cbfaf4835",
  "status": "queued",
  "mode": "published"
}
```

The worker ran both. It states no user; its policy shows it the jobs and the runs of both. The first run took the `true` branch and the worker's log has the line of its Log node; the second took the other branch.

```text
{"time":"2026-12-09T23:15:22.649Z","source":"node","level":"info","message":"Large order A-17: 250","data":{"label":"Order A-17","total":250,"orderId":"A-17"},"runId":"b9750fe1-2f66-453b-b7c0-5c8a1d069cd2","nodeId":"00000000-0000-4000-8000-000000000004","attempt":1}
```

```text
$ curl -s -b admin.txt http://localhost:3000/api/runs/$RUN_A
200
{
  "id": "$RUN_A",
  "workflowId": "$WF_A",
  "workflowName": "Order triage",
  "version": 1,
  "mode": "published",
  "status": "succeeded",
  "rerunOfRunId": null,
  "createdAt": "2026-12-09T23:15:22.482Z",
  "startedAt": "2026-12-09T23:15:22.545Z",
  "finishedAt": "2026-12-09T23:15:22.696Z",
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

$ curl -s -b second.txt http://localhost:3000/api/runs/$RUN_B
200
{
  "id": "$RUN_B",
  "workflowId": "$WF_B",
  "workflowName": "Returns",
  "version": 1,
  "mode": "published",
  "status": "succeeded",
  "rerunOfRunId": null,
  "createdAt": "2026-12-09T23:15:22.650Z",
  "startedAt": "2026-12-09T23:15:22.663Z",
  "finishedAt": "2026-12-09T23:15:22.757Z",
  "cancellationRequestedAt": null,
  "payload": {
    "total": 40,
    "orderId": "B-3"
  },
  "outputs": [
    {
      "nodeId": "00000000-0000-4000-8000-000000000006",
      "output": {
        "label": "Order B-3",
        "decision": "approved"
      },
      "nodeName": "small"
    }
  ],
  "failedStep": null
}
```

Each sees their own workflow and run in the lists:

```text
$ curl -s -b admin.txt http://localhost:3000/api/workflows
200
{
  "workflows": [
    {
      "id": "$WF_A",
      "name": "Order triage",
      "createdAt": "2026-12-09T23:15:22.164Z",
      "archivedAt": null,
      "latestVersion": 1,
      "draftUpdatedAt": "2026-12-09T23:15:22.280Z",
      "lastRun": {
        "id": "$RUN_A",
        "status": "succeeded",
        "mode": "published",
        "createdAt": "2026-12-09T23:15:22.482Z"
      }
    }
  ],
  "nextCursor": null
}

$ curl -s -b second.txt http://localhost:3000/api/workflows
200
{
  "workflows": [
    {
      "id": "$WF_B",
      "name": "Returns",
      "createdAt": "2026-12-09T23:15:22.536Z",
      "archivedAt": null,
      "latestVersion": 1,
      "draftUpdatedAt": "2026-12-09T23:15:22.576Z",
      "lastRun": {
        "id": "$RUN_B",
        "status": "succeeded",
        "mode": "published",
        "createdAt": "2026-12-09T23:15:22.650Z"
      }
    }
  ],
  "nextCursor": null
}

$ curl -s -b admin.txt http://localhost:3000/api/runs
200
{
  "runs": [
    {
      "id": "$RUN_A",
      "workflowId": "$WF_A",
      "workflowName": "Order triage",
      "version": 1,
      "mode": "published",
      "status": "succeeded",
      "rerunOfRunId": null,
      "createdAt": "2026-12-09T23:15:22.482Z",
      "startedAt": "2026-12-09T23:15:22.545Z",
      "finishedAt": "2026-12-09T23:15:22.696Z",
      "cancellationRequestedAt": null
    }
  ],
  "nextCursor": null
}

$ curl -s -b second.txt http://localhost:3000/api/runs
200
{
  "runs": [
    {
      "id": "$RUN_B",
      "workflowId": "$WF_B",
      "workflowName": "Returns",
      "version": 1,
      "mode": "published",
      "status": "succeeded",
      "rerunOfRunId": null,
      "createdAt": "2026-12-09T23:15:22.650Z",
      "startedAt": "2026-12-09T23:15:22.663Z",
      "finishedAt": "2026-12-09T23:15:22.757Z",
      "cancellationRequestedAt": null
    }
  ],
  "nextCursor": null
}
```

And not the other's, for reading and for starting:

```text
$ curl -s -b admin.txt http://localhost:3000/api/workflows/$WF_B
404
{
  "error": "Workflow not found",
  "code": "NOT_FOUND"
}

$ curl -s -b admin.txt http://localhost:3000/api/runs/$RUN_B/steps
404
{
  "error": "Run not found",
  "code": "NOT_FOUND"
}

$ curl -s -b second.txt http://localhost:3000/api/runs/$RUN_A
404
{
  "error": "Run not found",
  "code": "NOT_FOUND"
}

$ curl -s -b second.txt -X POST http://localhost:3000/api/workflows/$WF_A/runs -H 'Content-Type: application/json' -d '{"payload":{"orderId":"X-1","total":1}}'
404
{
  "error": "Workflow not found",
  "code": "NOT_FOUND"
}

$ curl -s -b second.txt -X POST http://localhost:3000/api/runs/$RUN_A/rerun
404
{
  "error": "Run not found",
  "code": "NOT_FOUND"
}
```

This part is what the API did before the phase, with the same answers. It shows that nothing broke: two users work side by side under the policies, and the worker serves both. It does not show the policies, because every query of the API still has its owner filter and would answer the same without them. The next part does.

#### 3. `psql` as `tinyflow_api`: statements without an owner filter

The same database, with the rows the two users just made. `psql` connects as the API's role with the API's password, through the container's own address (172.17.0.2), because the image lets a connection from inside the container to `localhost` in without a password.

```text
$ docker exec -i tinyflow-test-pg psql -a "postgresql://tinyflow_api:walkthrough-api-pw@172.17.0.2:5432/tinyflow_proof" \
  -v admin=36e0e738-4910-4752-8507-ac4918323190 -v second=df5618e0-c2f8-479f-b4d1-b003db405b30 \
  -v wf_a=cd4ae995-58ed-4bdd-968c-03925e665e4b -v run_b=a5f8e39a-525c-41d1-ac9f-456cbfaf4835 < api.sql
```

**No user stated.** The role holds `SELECT`, `INSERT`, and `UPDATE` on `workflows`, so none of these is a missing privilege. There are two workflows in the table. It reads none, changes none, and cannot add one.

```text
SELECT current_user;
 current_user 
--------------
 tinyflow_api
(1 row)

-- 1. No user stated. None of these statements has an owner filter.
SELECT current_setting('tinyflow.user_id', true) IS NULL AS no_user_stated;
 no_user_stated 
----------------
 t
(1 row)

SELECT name, owner_id FROM workflows;
 name | owner_id 
------+----------
(0 rows)

SELECT (SELECT count(*) FROM workflows) AS workflows, (SELECT count(*) FROM workflow_drafts) AS drafts, (SELECT count(*) FROM workflow_versions) AS versions, (SELECT count(*) FROM runs) AS runs, (SELECT count(*) FROM step_executions) AS steps, (SELECT count(*) FROM step_attempts) AS attempts;
 workflows | drafts | versions | runs | steps | attempts 
-----------+--------+----------+------+-------+----------
         0 |      0 |        0 |    0 |     0 |        0
(1 row)

UPDATE workflows SET name = 'renamed without a user';
UPDATE 0
INSERT INTO workflows (owner_id, name) VALUES (:'admin', 'added without a user');
ERROR:  new row violates row-level security policy for table "workflows"
```

**The first user stated,** the way `DatabaseClient` states it: for one transaction. The same statements now reach that user's rows and no others. An `UPDATE` without a `WHERE` renames one workflow, not two. An `UPDATE` that names the other user's run by its ID changes nothing. A row for the other user is refused.

```text
-- 2. The first user stated, as the API states it: for one transaction.
BEGIN;
BEGIN
SELECT set_config('tinyflow.user_id', :'admin', true) = :'admin' AS admin_stated;
 admin_stated 
--------------
 t
(1 row)

SELECT name, owner_id = :'admin' AS of_admin FROM workflows;
     name     | of_admin 
--------------+----------
 Order triage | t
(1 row)

SELECT status, trigger_payload_json AS payload, owner_id = :'admin' AS of_admin FROM runs;
  status   |              payload              | of_admin 
-----------+-----------------------------------+----------
 succeeded | {"total": 250, "orderId": "A-17"} | t
(1 row)

SELECT (SELECT count(*) FROM workflows) AS workflows, (SELECT count(*) FROM workflow_drafts) AS drafts, (SELECT count(*) FROM workflow_versions) AS versions, (SELECT count(*) FROM runs) AS runs, (SELECT count(*) FROM step_executions) AS steps, (SELECT count(*) FROM step_attempts) AS attempts;
 workflows | drafts | versions | runs | steps | attempts 
-----------+--------+----------+------+-------+----------
         1 |      1 |        1 |    1 |     6 |        5
(1 row)

UPDATE workflows SET name = name || ' (renamed)' RETURNING name;
          name          
------------------------
 Order triage (renamed)
(1 row)

UPDATE 1
UPDATE runs SET cancellation_requested_at = now() WHERE id = :'run_b';
UPDATE 0
INSERT INTO workflows (owner_id, name) VALUES (:'second', 'for the other user');
ERROR:  new row violates row-level security policy for table "workflows"
ROLLBACK;
ROLLBACK
```

Six steps and five attempts: the run took the `true` branch, and the End node of the other branch is a `skipped` step without an attempt.

**The same connection after that transaction.** The setting is empty and the rows are gone again. This is what keeps a pooled connection from carrying one request's user into the next.

```text
-- 3. The same connection after that transaction.
SELECT current_setting('tinyflow.user_id', true) AS stated, (SELECT count(*) FROM workflows) AS workflows, (SELECT count(*) FROM runs) AS runs;
 stated | workflows | runs 
--------+-----------+------
        |         0 |    0
(1 row)
```

**The other user stated.** The other workflow and the other run, and the first user's workflow is not found by its ID. A row cannot be handed to another user either: the policy checks the row as it would be after the `UPDATE`.

```text
-- 4. The other user stated.
BEGIN;
BEGIN
SELECT set_config('tinyflow.user_id', :'second', true) = :'second' AS second_stated;
 second_stated 
---------------
 t
(1 row)

SELECT name, owner_id = :'second' AS of_second FROM workflows;
  name   | of_second 
---------+-----------
 Returns | t
(1 row)

SELECT status, trigger_payload_json AS payload, owner_id = :'second' AS of_second FROM runs;
  status   |             payload             | of_second 
-----------+---------------------------------+-----------
 succeeded | {"total": 40, "orderId": "B-3"} | t
(1 row)

SELECT (SELECT count(*) FROM workflows) AS workflows, (SELECT count(*) FROM workflow_drafts) AS drafts, (SELECT count(*) FROM workflow_versions) AS versions, (SELECT count(*) FROM runs) AS runs, (SELECT count(*) FROM step_executions) AS steps, (SELECT count(*) FROM step_attempts) AS attempts;
 workflows | drafts | versions | runs | steps | attempts 
-----------+--------+----------+------+-------+----------
         1 |      1 |        1 |    1 |     6 |        4
(1 row)

SELECT name FROM workflows WHERE id = :'wf_a';
 name 
------
(0 rows)

UPDATE workflows SET owner_id = :'admin';
ERROR:  new row violates row-level security policy for table "workflows"
ROLLBACK;
ROLLBACK
```

**Users and sessions.** The role has no privilege on either table, which is an error and not an empty result. It gets one user through `login_lookup`, for a username it names, and nothing for a name that does not exist.

```text
-- 5. Users and sessions: no privilege on the tables, one row through a function.
SELECT username FROM users;
ERROR:  permission denied for table users
SELECT count(*) FROM sessions;
ERROR:  permission denied for table sessions
SELECT id = :'second' AS found_second, left(password_hash, 7) AS hash FROM login_lookup('second');
 found_second |  hash   
--------------+---------
 t            | $2b$12$
(1 row)

SELECT count(*) FROM login_lookup('nobody');
 count 
-------
     0
(1 row)
```

#### 4. `psql` as `tinyflow_worker`

Connected the same way with the worker's password and `-v admin=… -v second=…`. No user is stated, and the role sees the runs of both users: that is its policy, `worker_all_rows`, on the six tables it has privileges on. Twelve steps and nine attempts are the six and five of the first run and the six and four of the second. Outside those six tables it has no privilege, and it cannot call the functions of the login.

```text
SELECT current_user;
  current_user   
-----------------
 tinyflow_worker
(1 row)

SELECT current_setting('tinyflow.user_id', true) IS NULL AS no_user_stated;
 no_user_stated 
----------------
 t
(1 row)

SELECT status, trigger_payload_json AS payload, owner_id = :'admin' AS of_admin, owner_id = :'second' AS of_second FROM runs ORDER BY created_at;
  status   |              payload              | of_admin | of_second 
-----------+-----------------------------------+----------+-----------
 succeeded | {"total": 250, "orderId": "A-17"} | t        | f
 succeeded | {"total": 40, "orderId": "B-3"}   | f        | t
(2 rows)

SELECT (SELECT count(*) FROM workflow_versions) AS versions, (SELECT count(*) FROM runs) AS runs, (SELECT count(*) FROM step_executions) AS steps, (SELECT count(*) FROM step_attempts) AS attempts, (SELECT count(*) FROM jobs) AS jobs;
 versions | runs | steps | attempts | jobs 
----------+------+-------+----------+------
        2 |    2 |    12 |        9 |    0
(1 row)

SELECT count(*) FROM workflows;
ERROR:  permission denied for table workflows
SELECT count(*) FROM login_lookup('admin');
ERROR:  permission denied for function login_lookup
```

#### 5. The API started with only `DATABASE_URL`

The API was stopped and started again without `API_DATABASE_URL`. It falls back to `DATABASE_URL`, which names the `postgres` user of the container: a superuser, and the owner of the tables.

```text
$ DATABASE_URL=postgres://postgres:test@localhost:55432/tinyflow_proof COOKIE_SECURE=false \
  node --import tsx src/main.ts
✓ API server listening on http://localhost:3000
! COOKIE_SECURE=false: the session cookie is sent over plain HTTP. For localhost only.
! Connected to PostgreSQL as "postgres", a superuser: nothing in the database limits what this process can read, change, or drop. Run the setup wizard with passwords for tinyflow_api and tinyflow_worker, and connect with API_DATABASE_URL / WORKER_DATABASE_URL.
! Connected to PostgreSQL as "postgres", a superuser: row-level security does not apply to it, so the database does not keep this process to the rows of one user. Run the setup wizard with passwords for tinyflow_api and tinyflow_worker, and connect with API_DATABASE_URL / WORKER_DATABASE_URL.
```

The first warning is the one of Phase 2; the second is new (R11). The API starts either way. With the session cookies from before, `GET /api/workflows` as the first user answered `200` with that user's one workflow, and `GET /api/workflows/$WF_A` as the second user answered `404` "Workflow not found". No policy applied to this process; the owner filter of the queries gave those answers. That is why the filters stayed (R4): the two checks do not depend on each other.

### The measurements

The measurements of [PHASE_3_PLAN.md §2.2](PHASE_3_PLAN.md#22-what-the-policies-cost) again, on 2026-12-09, on the schema the migrations produce. A database of its own on the throwaway server (`tinyflow_measure`, dropped afterwards), built by the setup wizard and then filled with the data of the plan: two users with 40 workflows each, 2,500 runs per workflow (200,000 runs), two steps per run and one attempt per step (400,000 each), then `VACUUM ANALYZE`. One machine, Docker on Windows, warm cache. Everything was run twice; a range is the lowest and the highest value of both.

**Execution time,** from `EXPLAIN ANALYZE`, runs 3 to 5 of 5, in milliseconds. The statements are the ones `DatabaseClient` sends, taken from a pool that records them, with a page of 50. Each was run as `tinyflow_api` with one user stated, and as the owner of the tables, to whom no policy applies.

| Statement | `tinyflow_api`, user stated | Owner of the tables | Read through |
| --- | --- | --- | --- |
| Run list across workflows (`listRuns`) | 0.18 – 0.31 | 0.15 – 0.18 | `idx_runs_owner_created` |
| Run list of one workflow | 0.12 – 0.15 | 0.10 – 0.13 | `idx_runs_workflow_created` |
| Steps of one run (`listSteps`) | 0.17 – 0.23 | 0.18 – 0.36 | `idx_step_executions_run_id` |
| Workflow list, 40 workflows (`listWorkflows`) | 0.27 – 0.38 | 0.21 – 0.28 | a scan of `workflows` (80 rows) |
| One workflow (`getWorkflow`) | 0.06 – 0.10 | 0.05 – 0.10 | a scan of `workflows` |
| The run list with its owner filter taken out | 0.18 – 0.28 | 52 – 57 | the API: `idx_runs_owner_created`; the owner: a scan of `runs` and a sort |
| `count(*)` of `runs` | 8.0 – 8.4 (counts 100,000) | 11.4 – 12.7 (counts 200,000) | an index |
| `count(*)` of `step_executions` | 45 – 48 (counts 200,000) | 14 – 16 (counts 400,000) | the API: a scan of the table |
| `count(*)` of `step_attempts` | 45 – 47 (counts 200,000) | 11 – 13 (counts 400,000) | the API: a scan of the table |
| `count(*)` of `runs`, no user stated | 0.03 – 0.05 (counts 0) | | `idx_runs_owner_created` |
| `count(*)` of `step_executions`, no user stated | 16 – 20 (counts 0) | | a scan of the table |

Planning took 0.03 to 0.7 ms per statement and did not differ between the two roles by more than 0.2 ms.

- **The queries of the API cost what they cost without policies,** within a few hundredths of a millisecond, on a database with 200,000 runs. Each reads by a key or a page of an index, and the policy is one more comparison on the rows it reads.
- **The run list across workflows takes 0.2 to 0.3 ms.** At the end of Phase 2 it took about 20 ms and was a known limit ([system-design.md §11.4](system-design.md#114-runs)). The index of migration `006` removed it (R1).
- **A query that forgets its filter is served by the policy,** from the same index: 0.2 to 0.3 ms, and the stated user's runs only. As the owner of the tables the same statement reads and sorts every run, and returns the runs of both users. This row is the phase in one line.
- **A statement that reads a whole table pays for every row.** Counting `step_executions` takes three times as long for half the rows, since the policy is asked for each of the 400,000. With no user stated it still reads them all to return nothing. No statement of the API reads a whole table.
- **Against the plan's numbers** (variant B with the index): 0.15 ms for the run list then, 0.18 to 0.31 now; 24 ms and 43 ms for the two counts then, 8 and 45 to 47 now. The count of `runs` is served by the new index. The rest is the same within what one machine gives on two days.

**Wall clock through `pg`,** as the plan measured it: the median of 2,000 calls after 300 to warm up, three rounds, on `localhost`, in milliseconds.

| | Median |
| --- | --- |
| One statement on the pool, as the owner | 0.59 – 0.85 |
| One statement on the pool, as `tinyflow_api` with no user (finds no row) | 0.64 – 0.77 |
| `BEGIN`, `set_config`, the statement, `COMMIT`, by hand | 1.74 – 1.90 |
| `getWorkflow` | 1.74 – 2.10 |
| `listRuns` of one workflow, limit 50 | 1.82 – 2.73 |
| `listRuns` across workflows, limit 50 | 2.35 – 2.88 |
| `listSteps` | 2.36 – 3.31 |
| `listWorkflows`, limit 50 | 2.87 – 3.20 |

- **Stating the user is the cost that shows:** 1.0 to 1.2 ms per call of a method here, for three more round trips. The plan measured 0.7 ms on 2026-12-04 and step 4 measured 0.8 to 0.9 ms on 2026-12-07; one statement alone took 0.32 ms, 0.56 ms, and 0.6 to 0.85 ms on those three days, so the machine explains the difference and the proportion stayed between two and three.
- **`DatabaseClient` adds nothing measurable** to the four statements sent by hand (`getWorkflow` against the line above it).
- **A route that calls two methods pays twice** (R4: one transaction per method, not per request), and a database on another host makes each of the three round trips as long as the way there. This was accepted with R5.

---

## 4. Rules, and how to run things

### Rules the work was done under

Unchanged from [PHASE_2_HANDOFF.md §3](PHASE_2_HANDOFF.md#3-rules-and-how-to-run-things), and the working agreement for what follows until Anaïs changes them:

- **Decisions before code.** R1–R12 were approved on 2026-12-04, and with them the full phase. The addition to step 5 was asked for on 2026-12-08 ("do 1 and 3" of three proposals). **Phase 4 needs a plan of its own, approved before any code.**
- **Test first.** Features are built completely; no stubs.
- **One step at a time, with a check-in after each,** and a "Done" note under the step's heading in the plan.
- **Commits are made by Anaïs.** Nothing is staged, unstaged, or committed on their behalf. Run `git status` and `git log` before saying anything about commit state. Re-read a file before editing it.
- **All documentation goes in `docs/`.** [database-diagram.md](database-diagram.md) is updated in the same change as a migration; that was kept for `006`, `007`, and `008`.
- **Tests live in `src/__tests__/` of each package,** test-only helpers too. `packages/database/src/testing.ts` is the one exception.
- **The Docker stack is not touched,** and `TEST_DATABASE_URL` must never point at its database. Tests use a throwaway container that is stopped after each step.
- **No maximum number of nodes** (decided on 2026-12-02).

### How to run things

As in Phase 2, from the repository root:

```bash
pnpm typecheck
pnpm test                                   # database tests are skipped

# with database tests, against a throwaway PostgreSQL:
docker run -d --rm --name tinyflow-test-pg -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:16-alpine
docker exec tinyflow-test-pg pg_isready -U postgres      # repeat until it answers
TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres CI=1 pnpm test
docker stop tinyflow-test-pg
```

What changed for whoever writes a test:

- **A test database has no `t.db`.** `createTestDatabase` hands out `t.pool` (the owner: seeding, reading back, and what no service does) and `t.api` and `t.worker` (`{ pool, db }` as the two roles). A `DatabaseClient` method is called through `t.api.db` or `t.worker.db`, by who calls it in production.
- **A statement sent as the API's role outside `DatabaseClient` needs a transaction that states its user,** or it finds no row. `SELECT set_config('tinyflow.user_id', $1, true)` after `BEGIN`; the name is the constant `USER_ID_SETTING`.
- **A seed names the owner of every row.** `seedUser`, `seedWorkflowVersion`, and `seedRun` do. An `INSERT` written in a test takes it from the parent row, `(SELECT owner_id FROM workflows WHERE id = $1)`, or names the user the test has.
- **A test that waits for a worker calls `assertWorkerSeesEveryRow(t)` first.** A worker whose role lacks a policy finds nothing and reports nothing, and the test would wait until its own limit.
- **A migration test** builds its database up to the migration before the one under test (`createTestDatabase(url, { migrationsDir })`), writes rows, and applies the rest itself: `migration-006.test.ts` and `migration-007.test.ts` are the pattern. On a server that has never seen migration `005` the two roles cannot log in until `setRoleLogin` is called.
- The full suite takes about a minute on this machine; the database package alone 27 to 29 seconds.

### Repeating the walk-through

With the throwaway container running, from the repository root. The passwords are examples; a role password needs 8 or more characters from `A–Z a–z 0–9 - . _ ~`.

```bash
docker exec tinyflow-test-pg psql -U postgres -c "CREATE DATABASE tinyflow_proof"

DATABASE_URL=postgres://postgres:test@localhost:55432/tinyflow_proof \
TINYFLOW_API_DB_PASSWORD=walkthrough-api-pw TINYFLOW_WORKER_DB_PASSWORD=walkthrough-worker-pw \
TINYFLOW_ADMIN_USERNAME=admin TINYFLOW_ADMIN_PASSWORD=walkthrough-admin-pw \
	pnpm --filter @tinyflow/cli run setup

# the second user: a bcrypt hash of cost 12, inserted as the owner
(cd packages/auth && node -e "require('bcryptjs').hash(process.argv[1], 12).then(console.log)" walkthrough-second-pw)
docker exec -i tinyflow-test-pg psql -U postgres -d tinyflow_proof -v hash='<the hash>' < second-user.sql

# shell 1
cd apps/api
API_DATABASE_URL=postgresql://tinyflow_api:walkthrough-api-pw@localhost:55432/tinyflow_proof COOKIE_SECURE=false node --import tsx src/main.ts

# shell 2
cd apps/worker
WORKER_DATABASE_URL=postgresql://tinyflow_worker:walkthrough-worker-pw@localhost:55432/tinyflow_proof node --import tsx src/main.ts

# shell 3: the curl commands of part 2, then psql as each role (parts 3 and 4)
docker inspect -f "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}" tinyflow-test-pg
docker exec -i tinyflow-test-pg psql -a "postgresql://tinyflow_api:walkthrough-api-pw@<that address>:5432/tinyflow_proof" \
	-v admin=<id> -v second=<id> -v wf_a=<id> -v run_b=<id> < api.sql

# part 5: stop the API, then in shell 1
DATABASE_URL=postgres://postgres:test@localhost:55432/tinyflow_proof COOKIE_SECURE=false node --import tsx src/main.ts

# afterwards, with both processes stopped
docker exec tinyflow-test-pg psql -U postgres -c "DROP DATABASE tinyflow_proof"
```

- `second-user.sql` is the `INSERT` of part 1; `api.sql` holds the statements of part 3 as they are printed there, and the worker's file those of part 4. None of the three is in the repository.
- **`psql` has to reach the server through the container's address,** not through `localhost` or `-U`: from inside the container those connect without a password, and `-U tinyflow_api` would prove less.
- **The two roles belong to the server, not to the database.** The wizard sets their passwords for the whole throwaway server, and a run of the database tests sets them to the tests' password again. Run one or the other.
- **The cookie, the limit of ten failed logins, and port 3000** are as in [PHASE_2_HANDOFF.md](PHASE_2_HANDOFF.md#repeating-the-walk-through).
- **The measurements** were made by two scripts that are not in the repository: one SQL file that fills the tables as the owner (`generate_series`, then `VACUUM ANALYZE`), and one TypeScript file, run from `packages/database`, that records the statements of `DatabaseClient` and times them as each role. What they measure is described under [The measurements](#the-measurements) closely enough to write them again.

---

## 5. Starting points for Phase 4

Phase 4 is actions and reliability ([spec.md §14](spec.md#14-roadmap)): the HTTP Request node, retries with backoff, delays, lease renewal, idempotency, the webhook trigger with its receiver endpoint, persisted step logs, and fault-injection tests. Nothing of it is planned in detail, decided, or built. Phase 3 came first so that its tables are written with policies from the start.

**To decide in the plan of that phase, because of what Phase 3 built:**

1. **The webhook receiver has no session.** A delivery arrives with a token and without a user, like a login. Before the API can state a user it has to find the workflow and its owner by the token, and its role is shown no row without a stated user. `login_lookup` is the pattern that exists: a `SECURITY DEFINER` function that answers one row for the secret it is given, then the start of the run inside `asUser` with the owner it answered. The alternative of R3 (a second setting and a policy keyed on it) is described in the plan.
2. **Whether the worker reads `credentials`.** The table has `api_own_rows` and row-level security already, and no role has a privilege on it. If the HTTP Request node needs a stored secret, the worker's role needs a privilege and a policy, and `worker_all_rows` there means that whoever holds the worker's connection string reads every user's credentials. If credentials stay with Phase 6, nothing is to decide now. *Note of 2026-12-10:* how credentials work was decided in outline since ([system-design.md §12.2](system-design.md#122-credentials)). The worker reads a credential through a function that answers for the owner of a run, not through `worker_all_rows`, and what it reads is encrypted for a key only the worker holds. Credentials are built in Phase 4 with the HTTP Request node, also decided on 2026-12-10.
3. **Step logs.** The worker writes them and the API reads them: a table with policies for both roles, like `step_attempts`.
4. **The worker's error for a row it cannot see.** A worker that claims a job and finds no run logs that it no longer holds the job. Telling the two apart was proposed with the addition to step 5 and not done. Lease renewal changes the same code.

**What a new table needs.** `catalog.test.ts` fails until the first five are done; the rest are found by their own tests or not at all.

- `owner_id UUID NOT NULL`, and a foreign key on `(<parent>_id, owner_id)` to the parent's `(id, owner_id)`, beside the plain key and with the same delete rule. `workflows`, `runs`, and `step_executions` have the unique constraint such a key needs; another parent needs one.
- `ENABLE ROW LEVEL SECURITY`, not forced.
- `api_own_rows` with the condition of the other eleven, also when the API gets no privilege yet (R10). `worker_all_rows` if, and only if, the worker gets a privilege.
- The grants, command by command: nothing is granted by default.
- A line in `TABLES` of `catalog.test.ts`. A table without a user's data is listed as such there and gets no row-level security.
- A line in `TABLES` of `rls.test.ts` (what each role may send) and in the table of privileges of `roles.test.ts`.
- If the worker reads it: its name in `WORKER_TABLES` of `packages/database/src/testing.ts`, which is what `assertWorkerSeesEveryRow` counts.
- Every `INSERT` names the owner. The API writes the `ownerId` it was called with; the worker copies the owner of the run it has locked (`lockRun` reads it).
- [database-diagram.md](database-diagram.md) in the same change: the table, its keys, and the two lists of the section on row-level security.

**What a new method or function needs.**

- A `DatabaseClient` method that a route calls takes `ownerId` as its first parameter and runs inside `asUser`. `statedUser.test.ts` has one line per such method and a test that fails for a method that is not in its table.
- A method of the worker states no user and takes none.
- A function has the three properties of the five that exist (`SECURITY DEFINER`, the pinned `search_path`, `EXECUTE` revoked from `PUBLIC` and granted to one role), is created in the order of migration `007` (the right to execute is taken away before the function runs as its owner), and gets a line in `FUNCTIONS` of `catalog.test.ts`.

**What Phase 3 leaves in place:**

- **The cost of a method call is about 1 ms more than a statement** on this machine. A route that is called often and calls several methods pays for each; R4 chose a transaction per method over one per request so that no connection is held while a request does other work.
- **A role that reaches too little says so at startup.** A migration that adds a privilege for the worker and forgets the policy shows as a warning in the worker's log and as failing tests.
- **The policies are tested from both sides.** Each was dropped, opened, and switched off in turn (step 5). When a table is added, the same three changes on it are a quick check that its lines in the two test files work: a migration `009` with one statement, the suites, and the file removed again.
- **`sessions_delete_expired` exists and has no caller** (R12; Phase 6).

**The files Phase 4 builds on,** beyond the table in [PHASE_2_HANDOFF.md §4](PHASE_2_HANDOFF.md#4-starting-points-for-phase-3), which still holds for `apps/api` and `packages/schemas`:

| File | What it provides |
| --- | --- |
| `packages/database/migrations/006_owner_columns.sql` | `owner_id` on eight tables, filled from the parent; `uq_workflows_id_owner`, `uq_runs_id_owner`, `uq_step_executions_id_owner`; eight keys named `<table>_same_owner`; `idx_runs_owner_created`. |
| `packages/database/migrations/007_login_functions.sql` | The five functions and the revoke of the API's privileges on `users` and `sessions`. The pattern for a function. |
| `packages/database/migrations/008_row_level_security.sql` | Row-level security on twelve tables and the two policies, each statement written out. The pattern for a table. |
| `packages/database/src/queries.ts` | `USER_ID_SETTING`; `asUser(ownerId, fn)`, private, which every one of the seventeen owner-scoped methods runs in; the worker's five methods, which state no user; `lockRun`, which reads the run's `owner_id` for the worker's inserts. `createRun` is gone. |
| `packages/database/src/roles.ts` | `checkRole(db)`, which takes a pool or one connection and returns up to four kinds of warning: a superuser or a role that may create tables; a role that row-level security does not apply to; a role with a privilege on a table and no policy for it. |
| `packages/database/src/testing.ts` | `createTestDatabase` (`t.pool`, `t.api`, `t.worker`; no `t.db`), `seedUser`, `seedWorkflowVersion`, `seedRun`, `expireLease`, `assertWorkerSeesEveryRow`. |
| `packages/database/src/__tests__/catalog.test.ts` | One line per table and per function, compared with the whole catalog; sixteen tests that change the catalog and expect the comparison to fail. |
| `packages/database/src/__tests__/rls.test.ts` | What the policies do, table by table, as each role, on the database as migrated and on one with widened privileges; and a database whose owner is no superuser. |
| `packages/database/src/__tests__/roles.test.ts` | The 41 privileges one by one, what is refused, and the four warnings of `checkRole`. |
| `packages/database/src/__tests__/statedUser.test.ts`, `recordingPool.ts` | Every owner-scoped method states its user first and leaves none behind. The pool records each statement and asks the server what the setting is before it. |
| `packages/auth/src/session-store.ts` | `SessionStore`, one function call per method; it names no table. |
| `apps/api/src/auth.ts` | The login reads `SELECT id, password_hash FROM login_lookup($1)`. |

After Phase 4, the roadmap continues with Phase 5 (the visual editor) and Phase 6 (scheduling, credentials, deployment).

---

## 6. The decisions and what the steps found

The scope of each step and its "Done" note are in [PHASE_3_PLAN.md §4](PHASE_3_PLAN.md#4-steps) and are not copied here. All twelve decisions were approved as recommended on 2026-12-04; the alternatives are in [PHASE_3_PLAN.md §3](PHASE_3_PLAN.md#3-decisions-needed-before-coding).

| # | Question | Decision |
| --- | --- | --- |
| R1 | How a table without `owner_id` gets its policy | An `owner_id` on all eight tables, tied to the parent's owner by a composite foreign key, and an index on `runs (owner_id, created_at DESC, id DESC)`. |
| R2 | The worker | Exempt, through a policy of its own on each of its six tables. No `BYPASSRLS`. |
| R3 | Login and session lookup before a user is known | Five `SECURITY DEFINER` functions; the API's privileges on `users` and `sessions` are revoked. |
| R4 | Methods that are a single statement | One helper that opens a transaction and states the user; all seventeen owner-scoped methods go through it. The owner filters stay. |
| R5 | The cost | Accepted: one transaction per method call. Measured again at the end. |
| R6 | The form of a policy | `owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid`, written out in each policy; one policy per table and role, for all commands, with `USING` only. |
| R7 | The role that owns the tables | Not forced. Migrations, the wizard, the functions, and the seeding of tests run as it. |
| R8 | The tests of `packages/database` | Run as the role that makes each call in production. `TestDatabase.db` is removed; `createRun` becomes the seed helper `seedRun`. |
| R9 | The test that a table cannot be forgotten | One line for every table and every function of the schema, compared with the catalog. |
| R10 | Tables the API cannot reach, and tables without user data | `users`: row-level security and no policy. `sessions` and `credentials`: the owner policy, although the API has no privilege. `login_failures` and `schema_migrations`: none, and listed as such. |
| R11 | `checkRole` | A warning when policies do not apply to the connected role. The services start either way. |
| R12 | `SessionStore.deleteExpired` | Kept, through the fifth function. |

How PostgreSQL behaves under policies was tried on a scratch database before any code; the eight checks are in [PHASE_3_PLAN.md §2.1](PHASE_3_PLAN.md#21-how-postgresql-behaves). What the steps found beyond them:

- **A connection that never stated a user and one that did are different.** The setting is `NULL` on the first and the empty string on the second, after its transaction. A policy that casts it to `uuid` without `NULLIF` raises an error on a reused connection instead of returning nothing (R6; the walk-through shows both, parts 3.1 and 3.3).
- **The privileges of migration `005` were enough for every test of the database package under its role** (step 1). No test had to move to the owner's connection.
- **One test passed only in company** (step 1). `migration-004.test.ts`, run alone on a new server, could not log in as the worker's role: another file had let the role log in before it. It now calls `setRoleLogin` itself.
- **No test can tell a filter on `runs.owner_id` from one through `workflows`** (step 2): the key makes them return the same rows. The plan was read by hand, 0.24 ms against 17.8 ms.
- **A `char(64)` column compared with a `text` argument is not served by its index** (step 3). PostgreSQL casts the column. The functions compare `token_hash = p_token_hash::bpchar`.
- **A function that is created `SECURITY DEFINER` is, for a moment, one that everyone may call as its owner** (step 3). Migration `007` creates each function with the caller's rights, revokes `EXECUTE` from `PUBLIC`, and only then makes it `SECURITY DEFINER`.
- **A missing policy is not an error** (step 5 and its addition). A role with a privilege and no policy reads no row. A worker without its policy on `jobs` idles; without the one on `runs` or `step_executions` it claims a job, finds no run, and leaves the job leased for 30 seconds. A test that waited for such a worker waited 20 seconds, and a suite took nine minutes instead of one. This is what the fourth warning of `checkRole` and `assertWorkerSeesEveryRow` are for.
- **A policy that lets too much through is invisible to every test that goes through the API** (step 5). All 737 pass with `USING (true)`, because the queries have their filters. Only a statement without a filter, sent as the role, shows it.
- **`checkRole` asks whether a policy exists, not what it says.** A policy `USING (false)` is there and lets nothing through; the check does not report it, and `catalog.test.ts` does. A test pins this limit.
- **`psql -a` with its input from a file prints an error after the next statement's echo** (step 6), when both streams go to one file. Three errors of the walk-through were moved up one line for this document.
- **A connection from inside the `postgres` container to `localhost` is not asked for a password** (step 6). To show that a role logs in with its own password, `psql` has to come through the container's address, or from the host.

---

## 7. Still open

From this phase:

- **The Phase 3 review,** with the calls of [section 2](#the-judgment-calls).
- **The Docker stack** was not rebuilt or run with any of this ([Reviewer action](#reviewer-action-on-the-docker-stack)). The upgrade steps in the README, the advice to stop the two services first among them, were written and not run.
- **No upgrade of a database with data was made by hand.** `migration-006.test.ts` and `migration-007.test.ts` build a database from the migrations before, with rows of two users in every table, and migrate it; the walk-through started from an empty database.
- **How long migration `006` takes on a large database** was not measured.
- **The worker's own error for a run it cannot see** still reads as a lost lease ([section 5](#5-starting-points-for-phase-4), point 4).
- **What row-level security does not do** is not open, and is repeated here so that it is not mistaken for something left out: it does not check that the API states the right user, it does not limit the worker or the owner of the tables, and it does not protect against someone who holds the owner's password ([system-design.md §12.1](system-design.md#121-database-access)).

From before, unchanged and not blocking:

- The Phase 2 review ([PHASE_2_HANDOFF.md §2](PHASE_2_HANDOFF.md#2-what-to-review)), and what its walk-through does not show: a cancel that answers `202`, and a real TLS connection.
- The review of the Phase 1 judgment calls ([PHASE_1_NODE_HARDENING.md §4](PHASE_1_NODE_HARDENING.md#4-implementation-notes)).
- The Docker verification of Phase 1 ([PHASE_1_HANDOFF.md](PHASE_1_HANDOFF.md#1-verify-the-docker-stack-the-one-open-success-criterion)), which the reviewer action above would also settle.
