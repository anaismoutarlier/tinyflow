# TinyFlow Phase 2 Handoff

**Status (2026-12-04):** Phase 2 is implemented and waits for its review. All nine steps are done. Steps 1 to 8 are committed, the last one as `d4c037c`. Step 9 (the `curl` proof and the documents) changed no code; its documents were in the working tree when this was written. Nothing of Phase 3 has been started.

This document is for whoever reviews the phase, and for whoever plans the next one. It says where the phase stands, what to review, the rules the work was done under and how to run things, and what Phase 3 starts from. Section 5 is the record of what each step found and of the decisions approved before it.

**Changed since, by Phase 3 (note of 2026-12-09).** This document describes the end of Phase 2 and is otherwise left as written. Three things it names no longer exist as described: a test database has no `t.db` (the owner's side is `t.pool` only; sections 3 and 4); `DatabaseClient.createRun` is the test helper `seedRun` in `packages/database/src/testing.ts` (sections 4 and 5); and the API's role no longer reads `users` or `sessions` itself (sections 4 and 5, step 8). Section 4 is where Phase 3 started from, not where things are: [PHASE_3_HANDOFF.md](PHASE_3_HANDOFF.md) has the current state.

| Document                                                | Use it for                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md)          | What the code does today, guarantees and non-guarantees, test counts, and the `curl` walk-through with its output |
| [PHASE_2_PLAN.md](PHASE_2_PLAN.md)                      | The approved decisions (A1–A11, P1–P6), the nine steps, and a "Done" note under each with every judgment call |
| [system-design.md §11](system-design.md#11-api-surface) | How every route behaves, the conventions (§11.2), and the data model changes (§11.6)                         |
| [system-design.md §12.1](system-design.md#121-database-access) | The database roles and their privileges, the login limit, the cookie, TLS, and the outline of Phase 3  |
| [spec.md §8](spec.md#http-api)                          | The endpoint list, one line per route                                                                        |
| [PHASE_1_HANDOFF.md](PHASE_1_HANDOFF.md)                | Phase 1 items that are still open (judgment-call review, Docker verification)                                |

---

## 1. Where the phase stands

| Step | Content                                              | State                                                |
| ---- | ---------------------------------------------------- | ---------------------------------------------------- |
| 1    | Migration 004 and the queries that must keep working | Done 2026-12-01, committed as `2c4702a`              |
| 2    | API foundations, node catalog, stateless validation  | Done 2026-12-02, committed as `e4503e1`              |
| 3    | Workflows and drafts                                 | Done 2026-12-03, committed as `d8e41de`              |
| 4    | Validating the saved draft, publishing, versions     | Done 2026-12-03, committed as `d072447`              |
| 5    | Starting runs (manual start, test run, rerun)        | Done 2026-12-03, committed as `4d7494f`              |
| 6    | Run inspection                                       | Done 2026-12-03, committed as `2175a92`              |
| 7    | Cancellation                                         | Done 2026-12-04, committed as `a34a82b`              |
| 8    | Access hardening (added 2026-12-04)                  | Done 2026-12-04, committed as `d4c037c`              |
| 9    | `curl` proof and documentation                       | Done 2026-12-04; documents only, in the working tree |

Test numbers, measured on 2026-12-04 at `d4c037c`:

- `pnpm test` with `TEST_DATABASE_URL`: 2,006 of 2,006 pass.
- `pnpm test` without it: 1,308 pass, 698 database tests are skipped.
- `pnpm typecheck`: clean.

The API has 24 routes: the three under `/auth`, `/health`, and 20 under `/api`. They are listed with their answers and refusals in the [checkpoint](PHASE_2_CHECKPOINT.md#routes). The Phase 2 endpoint list of [spec.md §8](spec.md#http-api) is complete.

---

## 2. What to review

### The proof

[PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md#the-walk-through) holds the acceptance walk-through of the roadmap as it was run on 2026-12-04: the setup wizard, the API as `tinyflow_api`, the worker as `tinyflow_worker`, then `curl` only. Log in, create, save, validate, publish, start, read the steps; a draft with two structural errors refused with `422` by publish and by test run; a cancel answered `200`. How to run it again is in [section 3](#repeating-the-walk-through).

Two things the walk-through does not show are named there and under [Not verified](PHASE_2_CHECKPOINT.md#not-verified): a cancel that answers `202` (covered by tests with real workers, not by `curl`), and the Docker Compose stack.

### The judgment calls

Every choice that the approved decisions did not settle is in the "Done" note of its step in [PHASE_2_PLAN.md §3](PHASE_2_PLAN.md#3-steps). Those notes are the one full list; they are not copied here. The decisions that were approved before each step, with their alternatives, are in [section 5](#5-the-steps-findings-and-approved-decisions).

The calls below are the ones that most deserve a second look: each either departs from what the design or an approved decision said, changes Phase 1 code, or is visible to a client.

| Step | Call | Why it is on this list |
| ---- | ---- | ---------------------- |
| [1](PHASE_2_PLAN.md#step-1--migration-004-and-the-queries-that-must-keep-working) | Two composite foreign keys on `runs`, `created_at` made `NOT NULL` on `workflows` and `runs`, `idx_workflows_owner_id` dropped | Schema changes beyond the list in §11.6 |
| [2](PHASE_2_PLAN.md#step-2--api-foundations-node-catalog-stateless-validation) | Two defects of the Phase 1 validator fixed in `packages/engine` (a throw on an edge from a missing node; cubic time on long chains) | Phase 1 code changed; `GraphPlanner` now indexes its edges |
| 2 | A `ZodError` becomes a `400` only in `parseBody` and `parseQuery`; anywhere else it is a `500` | Stored data that fails its schema is treated as a server fault on every route |
| 2 | `/auth/*` got the content-type rule and a 10 KiB body limit | Changes routes that existed before the phase |
| [3](PHASE_2_PLAN.md#step-3--workflows-and-drafts) | `?archived=true` lists only the archived workflows | The design sentence can also be read as "includes them" |
| 3 | A draft save does not touch the workflow's `updatedAt` | A client that sorts by it does not see edits |
| 3 | The body is checked before the workflow is looked up (also in steps 4, 5, and 7) | A bad body is a `400` for a workflow that does not exist |
| 3 | A `__proto__` key and nesting deeper than 64 levels are refused in a definition | Stricter than "what PostgreSQL cannot store" |
| [4](PHASE_2_PLAN.md#step-4--validating-the-saved-draft-publishing-versions) | The lock of a publish is `FOR NO KEY UPDATE`, not the `FOR UPDATE` of the design | Departs from the design's wording |
| 4 | `publishedAt` is `clock_timestamp()` under the lock, not the column default | So that version `n + 1` is never dated before version `n` |
| [5](PHASE_2_PLAN.md#step-5--starting-runs) | A start locks the workflow row `FOR SHARE` and therefore waits for a publish in flight | Reverses what step 4 and §11.3 said; §11.3 was corrected |
| 5 | A named version on a workflow that was never published is `NOT_PUBLISHED`, not "Version not found" | An order of refusals nobody decided |
| 5 | `@tinyflow/worker` is a dev dependency of `apps/api`; `apps/worker/tsconfig.json` is `composite` | A dependency between the two apps, and a lockfile change |
| [6](PHASE_2_PLAN.md#step-6--run-inspection) | Node names and kinds are read in SQL from the stored definition; `nodeKind` and `nodeId` are typed as text | A run whose definition does not parse stays readable, at the price of looser types |
| 6 | How `failedStep` is found, with its fallbacks for rows the worker did not write | The first rule suggested was wrong in one case; this one rests on what `failStep` writes |
| 6 | The run detail and the step detail ignore the query string; the lists refuse an unknown parameter | Not uniform |
| [7](PHASE_2_PLAN.md#step-7--cancellation) | A cancel removes a job whose lease has ended; a worker that is alive but late loses its result | Approved (point 7), and the one place a cancel discards work |
| 7 | A failed run with a branch still executing is refused with `409 RUN_FINISHED` | That branch cannot be stopped through the API |
| 7 | A run that is `canceled` without a request time is accepted with `200` and nothing is written | A state no code produces, handled instead of refused |
| [8](PHASE_2_PLAN.md#step-8--access-hardening) | Under compose there is no fallback to `DATABASE_URL`: an existing installation needs the two passwords and a setup run | Corrects approved decision 4 |
| 8 | Role names are fixed per server; a role password has 8 or more characters from `A–Z a–z 0–9 - . _ ~` and travels inside `ALTER ROLE` | Limits on how the product can be installed |
| 8 | `TRUST_PROXY=true` and any `COOKIE_SECURE` other than `true`, `false`, or empty stop the API at startup; `NODE_ENV` is no longer read | A configuration that started before may not start now |
| 8 | One advisory lock serializes all logins; a refused login is not counted | Fine for one admin, not for a public sign-in |
| [9](PHASE_2_PLAN.md#step-9--proof-and-documentation) | This handoff links to the "Done" notes instead of repeating every judgment call | The plan asked for "every judgment call" here |

Where the tests were not written first is stated at the end of each "Done" note (one place in step 3; the tests that passed before their code existed are counted in steps 4 to 8).

### Reviewer action on the Docker stack

Not done; the stack was not touched in Phase 1 or Phase 2. The containers `tinyflow-api-1`, `tinyflow-worker-1`, and `tinyflow-postgres-1` hold old images and a database without migrations 003, 004, and 005. An installation from before step 8 needs, in this order:

1. `TINYFLOW_API_DB_PASSWORD` and `TINYFLOW_WORKER_DB_PASSWORD` in `.env`: at least 8 characters, letters, digits, and `- . _ ~` only.
2. `COOKIE_SECURE=false` in `.env` if it is not there and the API is reached over plain HTTP: the cookie is `Secure` otherwise.
3. `docker compose build`, then `docker compose run --rm setup` (applies the migrations that are missing and sets the role passwords; the admin and the data stay), then `docker compose up -d api worker`.
4. In the logs of `api` and `worker`: no warning that starts with "Connected to PostgreSQL as".

The same steps are in the [README](../README.md#upgrading-an-installation-from-before-the-database-roles). After them, the `curl` commands of the checkpoint can be repeated against the stack; that is also the Phase 1 Docker verification, which is still open ([PHASE_1_HANDOFF.md](PHASE_1_HANDOFF.md#1-verify-the-docker-stack-the-one-open-success-criterion)).

---

## 3. Rules, and how to run things

### Rules the work was done under

These come from the plan and from the way the steps were run. They are the working agreement for what follows as well, until Anaïs changes them.

- **Decisions before code.** A1–A11, P1–P6, and the three cancellation readings were approved on 2026-12-01; the nine points of step 3 on 2026-12-02; the eight points of step 4, the twelve points of step 5, and the ten points of step 6 on 2026-12-03; the ten points of step 7 on 2026-12-04, when the three cancellation readings were confirmed again; the ten points of step 8 on 2026-12-04. Anything a step needs that they do not settle is raised and approved before it is coded. **Phase 3 needs a plan of its own, approved before any code.**
- **Decided on 2026-12-02: no maximum number of nodes.** The 1 MB body limit is the only limit on the size of a definition. Do not add a node count check.
- **Test first.** The failing tests are written before the code. Features are built completely; no stubs.
- **One step at a time, with a check-in after each.** The check-in reports what was built and why, the test numbers, every judgment call, and what comes next. The next step starts only after a go-ahead.
- **Each finished step gets a "Done <date>" note** under its heading in the plan, listing where the result differs from the plan.
- **Commits are made by Anaïs, not by the implementer.** Nothing is staged, unstaged, or committed on their behalf. Run `git status` and `git log` before saying anything about commit state, because commits and doc edits (including Prettier on save) happen in parallel. Re-read a file before editing it.
- **All documentation goes in `docs/`.** [database-diagram.md](database-diagram.md) is updated in the same change as a migration; step 8 missed that for migration 005, and step 9 caught up.
- **Tests live in `src/__tests__/` of each package,** test-only helpers too. `packages/database/src/testing.ts` is the one exception (see below).
- **The Docker stack is not touched,** and `TEST_DATABASE_URL` must never point at its database. Tests use a throwaway container that is stopped after each step.

### How to run things

From the repository root:

```bash
pnpm typecheck
pnpm test                                   # database tests are skipped

# with database tests, against a throwaway PostgreSQL:
docker run -d --rm --name tinyflow-test-pg -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:16-alpine
docker exec tinyflow-test-pg pg_isready -U postgres      # repeat until it answers
TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres CI=1 pnpm test
docker stop tinyflow-test-pg
```

Things that cost time in steps 1 and 2:

- `pnpm exec vitest` and `pnpm exec tsc` fail in this repository. For one package, run its binary directly: `cd <package> && CI=1 ./node_modules/.bin/vitest run`. For the type check of everything, `./node_modules/.bin/tsc -b` at the root.
- `pnpm build` fails at `apps/web`. That is unrelated to Phase 2.
- Do not pipe a test run straight into `grep` or `tail`. A run that hangs then shows nothing at all. Write the output to a file with a time limit, and read the file: `(CI=1 timeout 120 ./node_modules/.bin/vitest run > /tmp/run.log 2>&1; echo "exit $?" >> /tmp/run.log)`.
- Each test file that needs PostgreSQL calls `createTestDatabase(url)` from `@tinyflow/database/testing`. It creates a schema of its own, so files run in parallel against one server, and `destroy()` drops it.
- Since step 8 a test database has three connections: `t.pool` and `t.db` (the owner, for seeding and for looking at what a test left), `t.api` and `t.worker` (`{ pool, db }` as `tinyflow_api` and `tinyflow_worker`). What a test hands to the app or to a worker is a role's connection, so a query that needs a privilege the role lacks fails with `42501` in the tests. The two roles belong to the server and are created by the first test database on it; `TEST_DATABASE_URL` must be a role that may create roles (the throwaway container's `postgres` is).
- New files follow `.prettierrc` (tabs, double quotes, width 140). `apps/api/src/main.ts`, `auth.ts`, `__tests__/auth.test.ts`, and parts of `packages/database` and `packages/engine` still use two spaces and single quotes; keep a file's style when only a few lines change.
- **Tests live in `src/__tests__/` of each package** (moved there on 2026-12-04; they sat next to the source before). The three `test-helpers.ts` (`apps/api`, `apps/worker`, `packages/nodes`) are in those folders too. `packages/database/src/testing.ts` stays in `src`: it is the export `@tinyflow/database/testing` that the tests of other packages import. A test imports what it tests as `../<file>.js`. No configuration changed.

### Repeating the walk-through

With the throwaway container running, from the repository root. The passwords are examples; a role password needs 8 or more characters from `A–Z a–z 0–9 - . _ ~`.

```bash
docker exec tinyflow-test-pg psql -U postgres -c "CREATE DATABASE tinyflow_proof"

DATABASE_URL=postgres://postgres:test@localhost:55432/tinyflow_proof \
TINYFLOW_API_DB_PASSWORD=walkthrough-api-pw TINYFLOW_WORKER_DB_PASSWORD=walkthrough-worker-pw \
TINYFLOW_ADMIN_USERNAME=admin TINYFLOW_ADMIN_PASSWORD=walkthrough-admin-pw \
	pnpm --filter @tinyflow/cli run setup

# shell 1
cd apps/api
API_DATABASE_URL=postgresql://tinyflow_api:walkthrough-api-pw@localhost:55432/tinyflow_proof COOKIE_SECURE=false node --import tsx src/main.ts

# shell 2
cd apps/worker
WORKER_DATABASE_URL=postgresql://tinyflow_worker:walkthrough-worker-pw@localhost:55432/tinyflow_proof node --import tsx src/main.ts

# shell 3: the curl commands of the checkpoint, sections 1 to 5

# afterwards, with both processes stopped
docker exec tinyflow-test-pg psql -U postgres -c "DROP DATABASE tinyflow_proof"
```

- **The two roles belong to the server, not to the database.** The wizard sets their passwords for the whole throwaway server. A run of the database tests sets them to the tests' password again (`createTestDatabase`), after which the two processes above can no longer open connections. Run one or the other.
- **The cookie.** `curl` 8.21.0 sends a `Secure` cookie from its jar back to `http://localhost` and not to `http://127.0.0.1` (checked on 2026-12-04). With `COOKIE_SECURE=false` the walk-through works under either name and with older versions of `curl`.
- **Ten failed logins from one address block it for fifteen minutes.** `DELETE FROM login_failures` as the owner lifts the block.
- **The cancel of section 5 needs the worker stopped first** (Ctrl+C in shell 2), so that the run stays `queued`.
- Port 3000 must be free; `PORT` changes it.

---

## 4. Starting points for Phase 3

Phase 3 is row-level security ([spec.md §14](spec.md#14-roadmap)): the owner check moves into PostgreSQL as a second line behind the filters of the queries, which stay. The outline, and what the phase will not do, are in [system-design.md §12.1](system-design.md#121-database-access) under "Phase 3: row-level security". Nothing of it is planned in detail, decided, or built.

**To decide in the plan of that phase, before any code** (from §12.1):

1. How a table without `owner_id` gets its policy: a lookup of the parent row in the policy, or an owner column copied onto each table (a migration, and a cheaper check).
2. Whether the worker's role is exempt (`BYPASSRLS`) or gets policies of its own.
3. How the login and the session lookup work before a user is known.
4. What the methods that are a single statement today do: they run on the pool without a transaction, and a transaction-local setting needs one.
5. What the policies cost on the list queries, measured.

**What Phase 2 leaves in place for it:**

- **The roles.** PostgreSQL applies no policy to a superuser or to the owner of a table. Since step 8 the API and the worker are neither, so a policy would apply to them.
- **The tests already connect as the roles.** `makeDatabaseTestApp` runs the app as `tinyflow_api`, and the workers of the integration tests run as `tinyflow_worker`; only seeding uses the owner. The database tests of the API and the worker will therefore exercise the policies as they are, and a policy that is too strict shows as failing tests.
- **Two signed-in users in every route test** (`alice` and `bob`), and on every route a test that another user's resource is answered like a missing one. Those tests pass through the owner filter of the queries. A test that a policy holds on its own has to go around the filter: a statement without it, sent as the API's role.
- **Which tables carry an owner.** `workflows`, `credentials`, and `sessions` have `owner_id` (`users.owner_id` exists too and is nullable). `workflow_drafts`, `workflow_versions`, `draft_snapshots`, `runs`, and `trigger_deliveries` belong to a workflow; `step_executions`, `step_attempts`, and `jobs` to a run. `login_failures` and `schema_migrations` hold no user data.
- **Every `DatabaseClient` method a route calls takes the owner's ID as its first parameter.** The queue methods of the worker (`claimJob`, `beginAttempt`, `loadStepContext`, `completeStep`, `failStep`) and `createRun` take none.
- **Who else sends SQL.** `SessionStore` in `packages/auth` (on `sessions`, by token hash), the login in `apps/api/src/auth.ts` (reads `users` by username), `LoginLimiter` (on `login_failures`), and the setup wizard as the owner.
- **A migration runs many times against one server in the tests,** once per test file, each in a schema of its own. Roles belong to the server; grants and policies belong to the schema. A migration that adds a table must grant on it, and `packages/database/src/__tests__/roles.test.ts` compares every table's privileges with a list.
- **Measured without policies,** as a baseline for point 5: on 200,000 runs, a page of one owner's runs takes about 20 ms and a page of one workflow's runs 0.2 ms (step 6).

**The files Phase 3 builds on:**

| File | What it provides |
| ---- | ---------------- |
| `apps/api/src/main.ts`                 | `createApp({ db, store, sessions, registry, loginLimiter, secureCookies, trustProxy })`; `store` is the `DatabaseClient`, `loginLimiter` is required, `secureCookies` defaults to on, `trustProxy` to none. The entry point reads `API_DATABASE_URL` (then `DATABASE_URL`), `COOKIE_SECURE`, and `TRUST_PROXY`, and warns about a role with more rights than the API needs. Under `/api`: session check, then content-type check, then JSON parsing (1 MB), then the routers. Ends with the JSON `404` and the error handler. |
| `apps/api/src/config.ts`               | `secureCookiesFrom(env)` and `trustProxyFrom(env)`: how `COOKIE_SECURE` and `TRUST_PROXY` are read. A value that cannot be read throws, and the entry point exits. |
| `apps/api/src/auth.ts`                 | `createAuthRouter(db, sessions, { loginLimiter, secureCookies })`. The login asks the limiter before it looks the user up (`429 RATE_LIMITED` with `Retry-After`) and tells it about a success. |
| `apps/api/src/errors.ts`               | `ApiError(status, code, message, details?)`, `sendError`, `errorHandler`. Anything that is not an `ApiError` or a body-parser error is logged and answered with `500 INTERNAL_ERROR`.                           |
| `apps/api/src/http.ts`                 | `parseBody(schema, body)` and `parseQuery(schema, req.query)` (the only places a Zod error becomes a `400`), `assertStorable(value, path)` (a `400` for what PostgreSQL cannot store, built on `findJsonProblem`), `uuidParam` for `router.param` (a non-UUID is a `404`), `asyncHandler` (needed for every async handler in Express 4), `notFound`. |
| `apps/api/src/pagination.ts`           | `pageQuery` (the `limit` and `cursor` parameters, to spread into a strict query schema), `encodeCursor`, `decodeCursor`: the `[createdAt, id]` cursor, made for the run list of step 6 as well. `versionPageQuery`, `encodeVersionCursor`, `decodeVersionCursor`: the same for the version list, whose cursor is a version number. |
| `apps/api/src/workflows.ts`            | `createWorkflowsRouter({ registry, store })` with `POST /workflows/validate`, the six routes of step 3, the four of step 4, and the manual start and the test run of step 5. `workflowNotFound()` is the one `404` for a missing or foreign workflow. `validateStored(definition)` parses a stored definition and runs the validator; a definition that does not parse becomes a `500`. |
| `apps/api/src/runs.ts`                 | `createRunsRouter({ store })` with the four read routes of step 6, `POST /runs/:runId/rerun`, and `POST /runs/:runId/cancel`. Its param handler answers a `:runId` that is not a UUID with `404` "Run not found", and `runNotFound()` is the one `404` for a missing or foreign run. `toRunSummary` and `toStepSummary` turn what the database returns into the response shapes. |
| `apps/api/src/runStarts.ts`            | What the three starts share: `payloadOf(req)` (`400` or `413`), `idempotencyKeyOf(req)`, `triggerOf(stored)` (the one trigger node of a stored definition; a throw that becomes a `500` otherwise), `sendRunStart(res, result)` (`202` or `200`), and the `WORKFLOW_ARCHIVED` and `NOT_PUBLISHED` errors of a start. |
| `apps/api/src/nodeTypes.ts`            | The node catalog. Complete.                                                                                                                                                                                      |
| `apps/api/src/__tests__/test-helpers.ts`         | `makeTestApp()` (real registry, one signed-in user, no store: for requests answered before a workflow is looked up), `makeDatabaseTestApp(t)` (the app on a test database, connected as the API's role, with two signed-in users, `alice` and `bob`), `allowEveryLogin` (a limiter for tests that are not about the limit), and the builders `id(n)`, `node`, `edge`, `definition`. |
| `packages/schemas/src/api.ts`          | `ApiErrorCodeSchema` (sixteen codes; it types `ApiError.code`, so a new code must be added here first), the error response, the validate and catalog schemas, and the request and response schemas of the workflow, draft, publish, version, and start routes (`RunModeSchema` with `published` and `test`, `EmptyRequestSchema` for a `POST` without input, `VersionNumberSchema`, `IdempotencyKeySchema`, and `RunStartResponseSchema` among them), and the response schemas of the read routes (`RunSummarySchema`, `RunListResponseSchema`, `RunResponseSchema`, `StepSummarySchema`, `StepListResponseSchema`, `StepResponseSchema`). Request schemas are `.strict()`. |
| `packages/database/src/queries.ts`     | `DatabaseClient`: `query`, `transaction`, the queue methods (`createRun`, `claimJob`, `beginAttempt`, `loadStepContext`, `completeStep`, `failStep`), and `createWorkflow`, `listWorkflows`, `getWorkflow`, `updateWorkflow`, `getDraft`, `saveDraft`, `publishDraft`, `listVersions`, `getVersion`, `startRun`, `createTestRun`, `rerunRun`, `listRuns`, `getRun`, `listSteps`, `getStep`, `cancelRun`, each with the owner's ID as its first parameter. The columns of a run as the read routes return it are in `RUN_RECORD_COLUMNS`. |
| `packages/database/src/roles.ts`       | `API_ROLE`, `WORKER_ROLE`, `resolveConnectionString(env, variable)` (a service's own variable, then `DATABASE_URL`), `roleConnectionString(url, role, password)`, `setRoleLogin(pool, role, password)` (what the setup wizard calls), `checkRole(pool)` (the warnings of the startup check). |
| `packages/auth/src/login-limiter.ts`   | `LoginLimiter(pool, { maxFailures, windowSeconds })` with `attempt(address)` and `succeeded(address)`, on the table `login_failures`. Defaults: 10 failures, 900 seconds. |
| `packages/database/src/testing.ts`     | `createTestDatabase` (with `api` and `worker` connections, see section 3), `seedUser`, `seedWorkflowVersion` (user, workflow, draft, version 1; the definition is stored as given, without validation), `expireLease`.                                                |
| `packages/database/migrations/004_http_api.sql` | Everything Phase 2 needs from the schema is already there: `workflow_drafts.revision`, `workflows.archived_at`, `draft_snapshots`, `runs.workflow_id`, `runs.draft_snapshot_id`, `runs.rerun_of_run_id`, and the two list indexes. No further migration is planned for the routes. |
| `packages/database/migrations/005_access_hardening.sql` | The two roles (created when missing, without a login), their grants table by table, the revoke of `CREATE` on the schema from `PUBLIC`, and the table `login_failures`. A migration that adds a table must grant on it: nothing is granted by default, and `roles.test.ts` compares every table's privileges with a list. |
| `packages/engine` (`validateWorkflow`, `findTriggerNodes`, `findJsonProblem`, `jsonByteLength`, `LIMITS`) | The structural validator, the trigger nodes of a definition, and the check that a value can be stored as JSONB within a size limit. |
| `@tinyflow/worker` (dev dependency of `apps/api`) | `WorkflowWorker`, for API tests that let a real worker run what the API created. `work(runId)` in `apps/api/src/__tests__/runStarts.test.ts` and in `apps/api/src/__tests__/runs.test.ts` runs one until a run is over; the second file also has helpers that read a run and its steps through the routes (`stepsOf`) and that make a node fail (`failLogNodeWith`). `apps/api/src/__tests__/cancel.test.ts` has `hold(kind)`, which keeps a node's `execute` open until the test releases it, and `workUntilHeld`. |

After Phase 3, the roadmap continues with Phase 4 (actions and reliability). What Phase 2 noted for later phases is in [system-design.md §11.7](system-design.md#117-endpoints-of-later-phases).

---

## 5. The steps: findings and approved decisions

The scope of each step is in [PHASE_2_PLAN.md §3](PHASE_2_PLAN.md#3-steps) and is not copied here. What follows is the record of what the plan does not say: the facts found in the code while preparing each step, the traps, and the decisions that were approved before it was coded. Steps 1 and 2 needed none beyond the plan.

### Step 3 — Workflows and drafts

**Done 2026-12-03.** What was built, and every choice made beyond the approved decisions, is in the "Done" note of [PHASE_2_PLAN.md, step 3](PHASE_2_PLAN.md#step-3--workflows-and-drafts). The rest of this section is kept as the record of what the step started from.

Found while preparing:

- **`createApp` gains `store` (the `DatabaseClient`).** Four call sites change: the CLI entry in `main.ts`, `makeApp` in `auth.test.ts`, `makeTestApp` in `test-helpers.ts`, and one test in `nodeTypes.test.ts` ("follows the registry it was given").
- **A database-backed test app is needed** next to `makeTestApp`: a real `DatabaseClient` from `createTestDatabase`, and at least two users inserted into `users` (`workflows.owner_id` references it), each with a session the fake session store accepts. Two users are what make "another user's workflow is answered exactly like a missing one" testable on every route.
- **New error codes:** `DRAFT_CONFLICT` and `WORKFLOW_ARCHIVED`, added to `ApiErrorCodeSchema`.
- **Nothing maintains `updated_at`.** `workflows.updated_at` and `workflow_drafts.updated_at` have a default and no trigger; a rename and a save must set them. Both columns are nullable.
- **The empty draft** is `{ schemaVersion: 1, id: <workflow id>, version: 0, nodes: [], edges: [] }`, the same document migration 004 writes for a workflow without a draft.
- **A definition can pass the shape check and still be refused by PostgreSQL.** `config` is `z.record(z.unknown())`, so a string inside it may contain a NUL character or an unpaired surrogate. JSONB stores neither (see [section 6](#6-what-postgresql-refuses)), and the route would answer `500`. `findJsonProblem` from `packages/engine` detects both and is what node outputs are already checked with. The workflow name has the same problem with a NUL character.
- **`revision` in a request body needs an upper bound** (it is an `INTEGER` column). Without one, a value above 2,147,483,647 reaches PostgreSQL and comes back as a `500`.
- **A query string needs its own parser.** `parseBody` says "Request body is not valid". `?limit=`, `?cursor=`, and `?archived=` in this step and the filters of step 6 need the same treatment with their own message.
- **The cursor.** `pg` returns a `timestamptz` as a `Date` and drops the microseconds, so the cursor must be built from `created_at::text` selected in SQL, together with the ID. The decoded cursor comes from the client: check both parts before they reach a query, or a made-up cursor is a `500`. The page query is `WHERE (created_at, id) < ($1::timestamptz, $2::uuid) ORDER BY created_at DESC, id DESC`, which is the order of `idx_workflows_owner_created`.
- **Telling the three refusals of a save apart.** `UPDATE … WHERE revision = $given` returns no row for a workflow that does not exist, one that is archived, and a stale revision alike. The method has to report which, without a window between the update and the follow-up read in which the answer can change. Two concurrent saves of the same revision need no extra lock: the second update waits for the first, re-checks its condition, and matches nothing.
- **JSONB does not keep a document byte for byte.** Keys come back sorted and a repeated key keeps its last value. Tests compare definitions with `toEqual`, never as strings.
- **Route order.** `POST /workflows/validate` is registered before any `/workflows/:id` route and must stay so.

Decided on 2026-12-02 (every suggestion was approved as written):

| Question                                                                 | Decision                                                                                                        |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Status for a draft save whose `definition.id` differs from the URL       | `400 VALIDATION_FAILED` with the path `["definition", "id"]`. The plan says "refuses" without a status.         |
| Status for a definition or name PostgreSQL cannot store (NUL, surrogate) | `400 VALIDATION_FAILED`, with the location `findJsonProblem` reports.                                           |
| What is stored for `definition.version` in a draft                       | Always `0`. The design says the field is ignored in a draft and set when publishing.                            |
| A malformed `cursor` or `limit`                                          | `400 VALIDATION_FAILED`. A `limit` above 200 is refused rather than silently lowered.                           |
| `PATCH` with an empty body                                               | `400`: there is nothing to change.                                                                              |
| Renaming an archived workflow                                            | Allowed. The design lists runs, saves, and publishes as refused, and restoring must stay possible in any case.  |
| Whether "last run" in the workflow list counts test runs                 | Yes, with its `mode`, so the list shows what happened last. The alternative is published runs only.             |
| Shape of `details` in a `409 DRAFT_CONFLICT`                             | `[{ "revision": <current> }]`, because `details` is an array in the error format.                               |
| Unknown keys inside a definition, a node, or an edge                     | Dropped, as before: `WorkflowDefinitionSchema` stays non-strict. A test and a line in the system design say so. |

### Step 4 — Validating the saved draft, publishing, versions

**Done 2026-12-03.** What was built, and every choice made beyond the approved decisions, is in the "Done" note of [PHASE_2_PLAN.md, step 4](PHASE_2_PLAN.md#step-4--validating-the-saved-draft-publishing-versions). The rest of this section is kept as the record of what the step started from.

- **`saveDraft` holds the workflow row `FOR SHARE` while it saves.** A publish that locks the same row `FOR UPDATE` (as §11.3 describes) therefore waits for a save in flight, and a save waits for a publish in flight; neither sees half of the other. An archive (`updateWorkflow`) waits the same way.
- New error code: `WORKFLOW_INVALID` (`422`, with the validator's errors in `details`).
- `publishDraft` receives the validator as a function, so `packages/database` keeps not depending on `packages/engine`. It may use `@tinyflow/schemas`, which it already depends on.
- Publish, cancel, and logout are sent without a body and then need no content type; `req.body` is `{}` in that case.
- `:version` in the path must be checked as a positive integer within the `INTEGER` range before it reaches a query, and anything else answered with `404`, as `uuidParam` does for IDs.
- A stored draft is not guaranteed to match `WorkflowDefinitionSchema`. Drafts written by the API do. Rows written by `seedWorkflowVersion` in tests, or present before the API existed, may not. By the rule from step 2, a stored document that fails its schema is a `500`, not a `400`; if that is not wanted for the validate and publish routes, it needs a decision.
- The test "a published version does not change when the draft is saved again" depends on step 3's save.

Found while preparing on 2026-12-03 (at `515ec59`, tree clean):

- **The lock of a publish should be `FOR NO KEY UPDATE`, not `FOR UPDATE`.** Both make a publish wait for a save (`FOR SHARE`), an archive (an `UPDATE`), and another publish, and make those wait for it. `FOR UPDATE` also conflicts with the `FOR KEY SHARE` lock that every insert into `runs` and `draft_snapshots` takes on the workflow row for its foreign key, so starting a run (step 5) would wait for a publish in flight without a reason.
- **`published_at` from the column default is the time the transaction began**, not the time it got the lock. Of two publishes at the same moment, the one that began first can get the lock second, and version `n + 1` would then carry an earlier time than version `n`. The insert writes `clock_timestamp()` while it holds the lock. The list is ordered by version number in any case.
- **`workflow_versions.published_at` is nullable** (a default, no `NOT NULL`). A row without one is dated from the creation of its workflow, as step 3 does for `updated_at`.
- **Validating the saved draft needs no new query:** `getDraft`, parse with `WorkflowDefinitionSchema`, `validateWorkflow`. The worker parses a stored definition the same way before it runs it (`parseDefinition` in `apps/worker/src/worker.ts`).
- **`publishDraft` reports its outcome as a status**, like `saveDraft`: `published` (version, time), `not_found`, `archived`, `conflict` (current revision), `invalid` (the errors the validator function returned). The function gets the stored definition as `unknown` and returns the error list; if it throws, the transaction is rolled back and the error reaches the caller.
- **The version is a copy of the draft row made in SQL** (`definition_json || jsonb_build_object('version', n)`), in the transaction that holds the lock, so what was validated is what is stored. The number is `COALESCE(MAX(version), 0) + 1`, read under the lock.
- **The cursor of `pagination.ts` is `[createdAt, id]`.** Versions are ordered by their number, so a paged version list needs a cursor of its own form (the number).
- **The `publish` helpers of the step 3 tests** insert `{}` as the definition of a version. The step 4 tests publish through `publishDraft` and the route instead.
- **The table-driven checks of `apps/api/src/__tests__/workflows.test.ts`** (session required, an ID that is not a UUID, another user's workflow answered like a missing one) have to cover the four new routes. That file has 873 lines; the step 4 tests go into files of their own (`apps/api/src/__tests__/versions.test.ts`, `packages/database/src/__tests__/versions.test.ts`).
- New request schema: `{ revision? }`, strict, for publish. The comment of `WORKFLOW_ARCHIVED` in `ApiErrorCodeSchema` ("takes no saves") grows by "or publishes".

Decided on 2026-12-03 (every suggestion was approved as written):

| #   | Question                                                                       | Decision                                                                                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The `Location` header of a created version                                     | `/api/workflows/:id/versions/:version`.                                                                                                                                                                                                 |
| 2   | A stored draft that fails `WorkflowDefinitionSchema`, on validate and publish  | `500 INTERNAL_ERROR`, logged: the rule from step 2. A draft written through the API cannot be in that state. The alternative is a `422` with an error code that is not one of the validator's.                                          |
| 3   | Whether the version list is paged                                              | Yes, like every collection (§11.2): `{ versions, nextCursor }` with `limit` and `cursor`, newest first, keyed on the version number. The number of versions has no limit. The alternative is to return all versions in one answer.      |
| 4   | The order of the refusals of a publish                                         | `404`, then `409 WORKFLOW_ARCHIVED`, then `409 DRAFT_CONFLICT`, then `422 WORKFLOW_INVALID`. A stale revision on an invalid draft is therefore a `409`. The conflict carries `details: [{ "revision": n }]`, as a save does.            |
| 5   | A body on the two `POST` routes                                                | Validate takes no body or `{}`; publish takes no body, `{}`, or `{ revision }`. Any other key is a `400`, as on every route.                                                                                                             |
| 6   | Validating the draft of an archived workflow                                   | Allowed: it reads and changes nothing. Publishing stays refused with `409`.                                                                                                                                                             |
| 7   | A version that does not exist, and a `:version` that is not a number           | `404 NOT_FOUND` with "Version not found" for a workflow the caller owns; another user's workflow is answered like a missing workflow. Only digits without a leading zero, up to 2,147,483,647, count as a number; `01` and `1.0` are a `404`. |
| 8   | What a publish changes besides the new version                                 | Nothing. The draft keeps its revision, its `updatedAt`, and `version: 0`; the workflow's `updatedAt` stays the last rename, archive, or restore (step 3). `latestVersion` and the version's `publishedAt` show the publish.              |

### Step 5 — Starting runs

**Done 2026-12-03.** What was built, and every choice made beyond the approved decisions, is in the "Done" note of [PHASE_2_PLAN.md, step 5](PHASE_2_PLAN.md#step-5--starting-runs); how the routes behave is in [system-design.md §11.4](system-design.md#114-runs). The rest of this section is kept as the record of what the step started from.

- New error codes: `NOT_PUBLISHED`, `TRIGGER_NOT_MANUAL`, `RUN_NOT_FINISHED` (rerun of a run that is still active, P4). `WORKFLOW_ARCHIVED` and `WORKFLOW_INVALID` exist.
- **What step 4 left for this step.** `validateStored` in `workflows.ts` is what a test run validates its draft with. `publishDraft` shows the pattern for `createTestRun`: lock the workflow row, read the draft, compare the revision, call the validator that was passed in, copy the draft row in SQL. The lock of a publish (`FOR NO KEY UPDATE`) does not block the foreign-key lock an insert into `runs` or `draft_snapshots` takes; a start that locks the workflow row `FOR SHARE` to check the archive state, as a save does, waits for a publish in flight. `VersionNumberSchema` is the type of `version` in the body of a manual start.
- The existing `createRun({ workflowVersionId, triggerNodeId, triggerPayload })` is called by `queries.test.ts` and `worker.integration.test.ts` and keeps its signature. The three new methods share its insert.
- The trigger node ID is not stored anywhere; the start has to find the trigger node in the definition it is about to run.
- **The payload must be typed `z.unknown()` in the request schema.** Zod drops a `__proto__` key inside `z.record`, and the refusal the design asks for would then never be reached. `findJsonProblem(payload, { maxBytes: LIMITS.nodeOutputBytes })` reports that key, NUL characters, and the size.
- A missing payload is stored as SQL `NULL`; `manualTrigger` then falls back to its `defaultPayload`, and to `{}` after that (`input ?? config.defaultPayload ?? {}`).
- `Idempotency-Key`: `trigger_deliveries` has `UNIQUE (workflow_id, source, delivery_id)` and `delivery_id VARCHAR(255)`. With `source = 'api'`, an insert with `ON CONFLICT DO NOTHING` inside the run's transaction makes the second of two concurrent starts wait for the first and then find its run.
- **"One test per start route runs a real worker to the end" needs `WorkflowWorker` in an API test.** `apps/api` does not depend on `apps/worker` today, and `@tinyflow/worker` declares no exports. Either direction adds a dependency between the two apps and changes `pnpm-lock.yaml`.

Decided on 2026-12-03 (every suggestion was approved as written):

| Question                                               | Decision                                                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Where the tests with a real worker live                | In `apps/api`, with `@tinyflow/worker` as a dev dependency and an export for `WorkflowWorker`.                         |
| Status for a payload that is refused                   | `413 PAYLOAD_TOO_LARGE` for size, `400 VALIDATION_FAILED` for everything else.                                         |
| Status for an `Idempotency-Key` longer than 255 characters | `400 VALIDATION_FAILED`.                                                                                           |

Found while preparing on 2026-12-03 (at `d072447`, tree clean):

- **`manualTrigger` is the only trigger kind in the registry.** A draft with a `webhookTrigger` or `scheduleTrigger` fails validation, so it can be neither published nor test-run through the API in Phase 2. `TRIGGER_NOT_MANUAL` can only be reached with a version written straight into the database; its test has to seed one.
- **`findJsonProblem` reports a structural problem before the size.** To answer `400` for one and `413` for the other, the route checks the structure first (`maxBytes: Infinity`, as `assertStorable` does) and the size second (`jsonByteLength`, exported by `@tinyflow/engine`). A payload with both problems is a `400`.
- **A JSON `null` payload and a missing payload run the same way.** `manualTrigger` computes `input ?? config.defaultPayload ?? {}`, and both arrive as `null`.
- **`this.transaction` commits when its function returns.** A start that is refused must not leave its idempotency key behind, so the key is inserted after the state checks, not before them.
- **A save holds only `FOR SHARE` on the workflow row.** A test run that takes the same lock does not keep a save from changing the draft between validation and the copy into `draft_snapshots`. A publish avoids this with `FOR NO KEY UPDATE`.
- **`@tinyflow/worker` needs an `exports` entry that points at `src/worker.ts`**, not at `src/main.ts`, which starts a worker when it is imported. `apps/api/tsconfig.json` needs a reference to `../worker` for `tsc -b`.
- **A rerun copies the stored payload in SQL**, like the version copy of a publish; the payload is not checked again.

Also decided on 2026-12-03, before any step 5 code was written (every suggestion was approved as written):

| #   | Question                                                         | Decision                                                                                                                                                                                                                                                                                                                                |
| --- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The answer of a start                                            | One shape on all three routes: `202 { runId, status: "queued", mode }`, with `mode` `published` or `test`. A repeated key answers `200` with the same shape and the run's current status (P5). No `Location` header: §11.2 names it for workflows and versions only, and the run route does not exist before step 6. The alternative is `Location: /api/runs/:runId`. |
| 2   | The order of the checks                                          | The request itself first, before anything is looked up, as in steps 3 and 4: body, payload, and key (`400`, `413`). Then `404`. Then the state. Manual start: `WORKFLOW_ARCHIVED`, `NOT_PUBLISHED`, the named version, `TRIGGER_NOT_MANUAL`. Test run: `WORKFLOW_ARCHIVED`, `DRAFT_CONFLICT` (with the current revision, as on a publish), `WORKFLOW_INVALID`. Rerun: `WORKFLOW_ARCHIVED`, `RUN_NOT_FINISHED`, `NOT_PUBLISHED`. |
| 3   | A manual start that names a version that does not exist          | `404 NOT_FOUND` with "Version not found", as the version route answers. The alternative is a `409`.                                                                                                                                                                                                                                      |
| 4   | Where a repeated key is answered                                 | After the `404` and before the state checks. A retry of a start that succeeded gets its run back even when the workflow was archived or the draft changed in between. The key is shared by the three routes of one workflow (P5: unique per workflow), so a key used for a manual start and then for a test run of the same workflow returns the manual run; `mode` in the answer shows which it was. |
| 5   | An empty `Idempotency-Key` header                                | `400 VALIDATION_FAILED`. A key has 1 to 255 characters. The alternative is to treat an empty header as no header.                                                                                                                                                                                                                       |
| 6   | What a payload may be                                            | Any JSON value. `null` means "no payload" and is stored as SQL `NULL`, like a missing one. The alternative is to accept only an object.                                                                                                                                                                                                 |
| 7   | Rerun details                                                    | The body is empty, `{}`, or `{ version }`. No check of the trigger kind: a rerun repeats a run that existed, and Phase 4 will want to replay webhook runs. `rerun_of_run_id` is the run named in the path, also when that run is itself a rerun. A canceled run counts as finished. A missing or foreign run, and an ID that is not a UUID, is a `404` "Run not found". |
| 8   | The locks of a start                                             | All three lock the workflow row `FOR SHARE`, as a save does: a start waits for an archive, a restore, or a publish in flight, and starts and saves do not wait for each other. A test run also locks the draft row `FOR SHARE`, so a save waits the moment between validation and the snapshot copy. This corrects the sentence in §11.3 that says a start does not wait for a publish. The alternative for manual start and rerun is no lock at all. |
| 9   | A stored version or snapshot that cannot be started              | `500 INTERNAL_ERROR`, logged, when it does not parse with `WorkflowDefinitionSchema` or does not have exactly one trigger node: the rule of step 4, point 2. A version published through the API cannot be in that state.                                                                                                              |

### Step 6 — Run inspection

**Done 2026-12-03.** What was built, and every choice made beyond the approved decisions, is in the "Done" note of [PHASE_2_PLAN.md, step 6](PHASE_2_PLAN.md#step-6--run-inspection); how the routes behave is in [system-design.md §11.4](system-design.md#114-runs). The rest of this section is kept as the record of what the step started from.

- **What step 5 left for this step.** `apps/api/src/runs.ts` holds the run router, its `:runId` param handler, and `runNotFound()`. A run's owner is found through its workflow (`runs.workflow_id`, then `workflows.owner_id`), as `rerunRun` does. `findRunOfKey` in `queries.ts` already computes a run's mode in SQL (`draft_snapshot_id IS NOT NULL`). The step 5 tests read runs and steps straight from the database (`runRow`, `stepsOf` in `apps/api/src/__tests__/runStarts.test.ts`); once the read routes exist, the worker tests of the proof step (now step 9) can read through the API instead. A start sends no `Location` header; whether it should once `GET /api/runs/:runId` exists was decided as "no" for step 5 and can be raised again.
- `mode` is `test` when `draft_snapshot_id` is set, otherwise the run is one of a published version. The version number comes from a join and is `null` for a test run.
- The pagination helper and the query-string parser from step 3 are reused. The run list of an owner joins `runs` to `workflows`; `idx_runs_workflow_created` serves the list of one workflow.
- `outputs` (P3) has one entry per End step that succeeded. `nodeName` comes from the definition the run executed (version or snapshot), where `name` is optional.
- `stepId` in the path is `step_executions.id`, a UUID. `step_executions.node_id` is a `VARCHAR`.
- Errors are sanitized by the worker before they are stored (`sanitizeErrorMessage` in `apps/worker/src/worker.ts`), and `step_attempts.error` is cut at 1,000 characters.

Decided on 2026-12-03: **"the step that failed" is the step whose failure ended the run.** `settleUnfinishedSteps` closes steps that were abandoned or waiting for a retry as `failed_terminal` when a run ends, so a failed run can hold several.

How that step is found. The suggestion first written here, "the one whose last attempt finished first", names the wrong step in one case and is replaced:

- A run becomes `failed` in one place, the terminal branch of `failStep`. One transaction closes the attempt, fails the step, and sets the run's `finished_at`, all with `NOW()`, which has one value per transaction (checked). The attempt that ended the run therefore has status `failed_terminal` and a `finished_at` equal to the run's.
- A step that was waiting for a retry when the run failed becomes `failed_terminal` too, but its last attempt keeps the status `failed_retryable` and finished _before_ the failure that ended the run. "Finished first" would pick it.
- An attempt that `settleUnfinishedSteps` closes in the same transaction has the same `finished_at` as the one that ended the run. It carries the code `ATTEMPT_ABANDONED`.
- A step that was in flight with a live lease is settled later, with a later `finished_at`.

So: among the `failed_terminal` steps of a `failed` run, the one whose last attempt is `failed_terminal`, finished at the run's `finished_at`, and is not `ATTEMPT_ABANDONED`. For rows the worker did not write (tests set statuses directly), the order falls back to: last attempt `failed_terminal` first, then earliest `finished_at`, then the step's `created_at` and `id`. `failedStep` is `null` when the run is not `failed` or holds no `failed_terminal` step.

Found while preparing on 2026-12-03 (at `4d7494f`, tree clean):

- **`step_executions` has no start or finish column.** It has `created_at` and `updated_at`, and `updated_at` is set on every status change, so it is the time a step reached its final status. Attempts have `started_at` and `finished_at`; an attempt is inserted as `running`.
- **The steps of an untaken branch are rows** with status `skipped` and no attempts, inserted together with the steps that do run.
- **A stored definition may not parse.** The worker then fails the step with `WORKFLOW_INVALID`, and that run must still be readable. Node names and kinds are therefore looked up in SQL from the stored JSON, and a node that cannot be found gives `null`. The lookup was checked against `nodes` that is missing, not an array, or holds elements that are not objects.
- **No index serves the run list across workflows.** `idx_runs_workflow_created` starts with `workflow_id`; a list of all runs of an owner sorts the owner's runs.
- **The definition a test run executed cannot be read through any route.** It is a `draft_snapshots` row, and the draft may have changed since. A run of a published version names its version, which can be read. To be noted for Phase 5 (the editor will want to show what a test run ran).
- **A `Date` passed to `pg` has milliseconds; the rows have microseconds.** A run created at `…28.463401` and reported as `…28.463Z` is included by `createdAfter=…28.463Z` and excluded by `createdBefore=…28.463Z` (checked), which is what a client that copies a `createdAt` expects.
- **`new Date("2026-02-30T00:00:00Z")` is March 2 in V8.** A time filter needs a check that the date exists.

Also decided on 2026-12-03, before any step 6 code was written (every suggestion was approved as written):

| #   | Question                                        | Decision                                                                                                                                                                                                                                                                                                                                                               |
| --- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The fields of a run, in the list and the detail | `{ id, workflowId, workflowName, version, mode, status, rerunOfRunId, createdAt, startedAt, finishedAt }`. `version` is the version number, `null` for a test run. Runs of archived workflows are listed. `cancellationRequestedAt` is added by step 7.                                                                                                                 |
| 2   | The filters of `GET /api/runs`                  | `workflowId` (not a UUID is a `400`; a missing or foreign workflow gives an empty list, not a `404`), `status` (one of the six, one value), `mode` (`published` or `test`), `createdAfter` (inclusive), `createdBefore` (exclusive). Times are ISO 8601 with `Z` or an offset; a date without time is a `400`. Newest first; the cursor is the workflow list's `[createdAt, id]`. An unknown parameter is a `400`. |
| 3   | What the run detail adds                        | `payload` (`null` when there is none), `outputs` (P3: `[{ nodeId, nodeName, output }]`, one per End step that succeeded, in step order, also while the run is running or after it failed), and `failedStep`: `{ id, nodeId, nodeName, nodeKind, errorCode, error }`, or `null`.                                                                                          |
| 4   | Node name and kind                              | Every step, and `failedStep`, carries `nodeId`, `nodeName`, and `nodeKind` from the definition the run executed. `nodeName` is `null` for a node without a name; both are `null` when the node cannot be found in the stored definition. Never a `500`.                                                                                                                 |
| 5   | The fields and the order of a step              | `{ id, nodeId, nodeName, nodeKind, status, createdAt, startedAt, finishedAt, attempts }`. `startedAt` is the start of the first attempt (`null` for a step that never ran); `finishedAt` is `updated_at` once the status is `succeeded`, `skipped`, or `failed_terminal`. An attempt is `{ attemptNo, status, startedAt, finishedAt, errorCode, error }`; `status` is an addition to the design's list. Steps come in creation order. The step detail adds `input` and `output`. |
| 6   | Whether the step list is paged                  | No: `{ steps: [...] }` without `nextCursor`, and any query parameter is a `400`. A run has at most one step per node, and a run view wants all of them. This is an exception to §11.2. The alternative is to page it like every collection.                                                                                                                            |
| 7   | A step that does not exist                      | `404` "Step not found" on a run of the caller, for an unknown ID, an ID that is not a UUID, and a step of another run. A missing or foreign run is "Run not found", as the version route does.                                                                                                                                                                          |
| 8   | An index for the run list across workflows      | None in this step; the limit is recorded in the design. The alternative is migration 005 with an index on `runs (created_at DESC, id DESC)`, which helps only when one owner holds most runs.                                                                                                                                                                          |
| 9   | A `Location` header on the three start routes   | Still none, as decided in step 5. The alternative is `Location: /api/runs/:runId` now that the route exists; it would change step 5's answers and tests.                                                                                                                                                                                                                |

### Step 7 — Cancellation

**Done 2026-12-04.** What was built, and every choice made beyond the approved decisions, is in the "Done" note of [PHASE_2_PLAN.md, step 7](PHASE_2_PLAN.md#step-7--cancellation); how a cancel behaves is in [system-design.md §11.4](system-design.md#114-runs) under "Canceling a run, in detail". The rest of this section is kept as the record of what the step started from.

This is the only step that changes the Phase 1 state machine. The three readings from [PHASE_2_PLAN.md §2.2](PHASE_2_PLAN.md#22-new-choices-the-design-does-not-settle) were approved on 2026-12-01 and, as agreed then, repeated and confirmed on 2026-12-04 before any code:

1. A job that is claimed but whose attempt has not begun: `beginAttempt` refuses, the step becomes `skipped`, the run `canceled`.
2. A step waiting for a retry: its job is removed and the step becomes `failed_terminal`.
3. A step in flight that fails after the cancel: the step records its real error as `failed_terminal`; the run becomes `canceled`, not `failed`.

What step 6 left for this step:

- **The read routes are what show a cancel.** The tests of this step can read a run and its steps through `GET /api/runs/:runId` and `GET /api/runs/:runId/steps` instead of from the tables. `apps/api/src/__tests__/runs.test.ts` has the helpers (a workflow with a branch, a real worker, a log node that fails or is retried).
- **`cancellationRequestedAt` is not in a run yet** (step 6, decision 1: "added by step 7"). It goes into `RUN_RECORD_COLUMNS` and `RunRecord` in `queries.ts`, `RunSummarySchema` in `packages/schemas/src/api.ts`, and `toRunSummary` in `apps/api/src/runs.ts`. The tests of step 6 compare whole run objects and change with it.
- **`failedStep` is `null` for a run that is not `failed`.** With reading 3, a step that fails after the cancel is `failed_terminal` in a `canceled` run: the step list shows its error, the run detail names no failed step. Decided on 2026-12-04: it stays that way, because that failure did not end the run.
- **`failedStep` relies on what `failStep` writes today:** the attempt that ends a run and the run get the same `finished_at`, in one transaction. A change to the terminal branch of `failStep` has to keep that, or the lookup falls back to its second rule (the earliest `failed_terminal` attempt).
- **The status of a run is one of six**, and the `status` filter of the list takes `canceled` already.

What the code did before the step, in `packages/database/src/queries.ts`:

- New error code: `RUN_FINISHED`.
- `lockRun` selects only `id` and `status`. It has to return `cancellation_requested_at` as well.
- `settleUnfinishedSteps` already removes the jobs nobody holds, turns `pending` steps into `skipped` and steps that ran without succeeding into `failed_terminal`, and leaves a job with a live lease alone. That is what readings 1 and 2 ask for, so `cancelRun` can call it.
- `beginAttempt` returns `null` and removes the job when the run is finished, and the worker already drops the job in that case (`if (!attempt) return`). A run with a cancellation requested is not finished yet, so the check has to cover it too.
- `completeStep` stops after recording the result when the run is not `running`. `failStep` decides between retry and terminal with `isFinished(run.status)`. Both need the cancellation case.
- The lock order stays run, then job.

Decided on 2026-12-04 (both suggestions were approved as written):

| Question                                                         | Decision                                                                                                              |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Two branches in flight when the cancel arrives                   | The run becomes `canceled` when the last of them finishes, so a `canceled` run never has a step still executing.      |
| `failedStep` of a `canceled` run in which a step failed after the cancel | `null`. The step list shows the step's error; the run detail names a failed step only for a run that is `failed`. |

Found while preparing on 2026-12-04 (at `2175a92`, tree clean):

- **The worker needs no change.** It makes four storage calls per step and already drops a job when `beginAttempt` answers `null`. Everything a cancel does happens in `cancelRun` and in the three transactions of `beginAttempt`, `completeStep`, and `failStep`. The fake store of `apps/worker/src/__tests__/worker.test.ts` is not affected.
- **The node that is executing is not told about the cancel.** Its abort signal fires only when the lease ends. A cancel therefore takes effect when the node returns or the lease runs out.
- **"No job is left" is the test for "the run is over".** After `settleUnfinishedSteps`, every step that is `pending`, `running`, or `failed_retryable` has a job with a live lease, and every job belongs to such a step. The run becomes `canceled` in the transaction that removes the last job: in `cancelRun`, or in the `beginAttempt`, `completeStep`, or `failStep` of the last worker that held one.
- **`settleUnfinishedSteps` treats a job whose lease has expired like a job nobody holds.** It removes the job, closes the attempt as `ATTEMPT_ABANDONED`, and fails the step. A worker that is alive but past its lease then gets a `FencingError` at its write, and its result is dropped. That is what happens today when a run fails.
- **A worker that died between `claimJob` and its last write leaves a job with a live lease.** The run stays in "cancellation requested" until the lease ends. Then either a worker claims the job and `beginAttempt` refuses it, or a second cancel removes it. Without any worker running, a second cancel after the lease has ended is what finishes the cancel.
- **`beginAttempt` on a finished run already does what reading 1 asks:** it removes its job and calls `settleUnfinishedSteps`, which turns a `pending` step into `skipped` and a step with earlier attempts into `failed_terminal`. The cancel case adds the check of `cancellation_requested_at` and the move to `canceled`.
- **A queued run that is canceled at once goes from `queued` to `canceled`.** The state diagram in [system-design.md §7](system-design.md#run-state-machine) only has the arrow from `running`.
- **No code sets the run status `waiting`** (it is for delays, Phase 4). `cancelRun` treats it like `running`.
- **`cancelRun` needs no workflow lock.** It locks the run `FOR UPDATE`, as the worker's transactions do, and then touches jobs: the lock order run, then job is kept. A start does not lock runs.
- **A cancel request always ends in `canceled`.** Once `cancellation_requested_at` is set, no transaction moves the run to `succeeded` or `failed` any more.
- **The run of a rerun link and of an idempotency key is not affected:** a run with a cancel requested is not finished (`RUN_NOT_FINISHED` for a rerun), and a canceled run is.

Decided on 2026-12-04 as well ("I approve these choices": all eight as suggested):

| #   | Question                                                  | Decision                                                                                                                                                                                                                                                                                                                                   |
| --- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | The answer of a cancel                                    | The run as the run list shows it (the summary, now with `cancellationRequestedAt`): `200` when its status is `canceled`, `202` when a step is still in flight and the status is still `queued` or `running`. The alternative is `{ runId, status }`, like a start.                                                                         |
| 2   | `cancellationRequestedAt`                                 | A field of every run in the list and the detail: the time of the first cancel request, `null` for a run nobody asked to cancel. It stays set after the run is `canceled`.                                                                                                                                                                  |
| 3   | A cancel that is repeated                                 | While the run is still stopping: `202` again, and `cancellationRequestedAt` keeps the first time. The repeat removes the jobs whose lease has ended since, so it can be the request that finishes the cancel. Once the run is `canceled`: `200`, nothing changes.                                                                          |
| 4   | The request and the order of the refusals                 | No body or `{}`; any key is a `400`, as on a publish. An `Idempotency-Key` header is not read: a cancel can be repeated as it is. Then `404` "Run not found" (missing, foreign, not a UUID), then `409 RUN_FINISHED` for a run that succeeded or failed, with a message that names the status and no `details`.                         |
| 5   | A run of an archived workflow                             | Can be canceled. Archiving refuses saves, publishes, and starts; stopping a run must stay possible. The alternative is `409 WORKFLOW_ARCHIVED`.                                                                                                                                                                                            |
| 6   | A step in flight that succeeds after the cancel           | Its output is stored and its attempt is `succeeded`. No row is created for any node after it: not for the next steps, and no `skipped` rows for a branch that was not taken. The step list ends where the run stopped. The run becomes `canceled` also when that step was the last one of the run; `outputs` then holds the output of an End step in a canceled run. The alternative for that last case is `succeeded`. |
| 7   | A job whose lease has ended when the cancel arrives       | It counts as held by nobody, as when a run fails: the job is removed, the attempt closed as `ATTEMPT_ABANDONED`, the step `failed_terminal`, and the run can be `canceled` at once. A worker that is alive but past its lease loses its result. The alternative is to leave the job for a worker to claim and refuse; a cancel then depends on a worker being up. |
| 8   | What a cancel does not do                                 | It does not interrupt the node that is executing, and the worker is not changed. The run is `canceled` when that node returns or its lease ends. Interrupting a node belongs with lease renewal in Phase 4. A queued run that is canceled before a worker took it has a `skipped` trigger step and no `startedAt`; the state diagram gains the arrow from `queued` to `canceled`. |

### Step 8 — Access hardening

Added on 2026-12-04, after the review of what protects the database ([system-design.md §12.1](system-design.md#121-database-access)). **Done 2026-12-04**; the judgment calls are in the "Done" note of [PHASE_2_PLAN.md, step 8](PHASE_2_PLAN.md#step-8--access-hardening), and §12.1 describes what exists now. Row-level security is not part of it: that is Phase 3 of the roadmap, and this step prepares it with the roles.

Found in the review on 2026-12-04 (at `8a993e3`), before the step; kept as the record of what the decisions were made on:

- **One role does everything, and it is a superuser.** `docker-compose.yml` builds one `DATABASE_URL` from `POSTGRES_USER` and hands it to `setup`, `api`, and `worker`. The `postgres` image creates that user as a superuser. No migration contains a role, a `GRANT`, or a `REVOKE`.
- **Where SQL is sent from.** `packages/database` (`DatabaseClient`, the migrator), `packages/auth` (`SessionStore`, on `sessions`), `apps/api/src/auth.ts` (the login reads `users`), and `apps/cli/src/setup.ts` (creates the admin). The API's role therefore needs to read `users` and to read and write `sessions` besides the workflow and run tables. The worker's role needs neither.
- **Who reads `DATABASE_URL`.** `apps/api/src/main.ts`, `apps/worker/src/main.ts`, `apps/cli` (`main.ts` and `setup.ts`, which can write it into `.env`), and `packages/database/src/migrate.ts`. In compose each service can be given its own value. On the host all processes read the same `.env`, so one variable cannot give each its own role there.
- **A role belongs to the server, a grant to a schema.** `createTestDatabase` gives every test file a schema of its own in one database and runs the migrations in it. A migration that creates a role therefore runs many times against one server and must do nothing when the role exists (the migrator's advisory lock already keeps two runs from doing it at once). Its grants must name the schema it runs in, and a later migration must grant for the tables it adds.
- **No `ssl` option is passed to `pg` anywhere.** Whether a connection uses TLS depends on the connection string alone. What the installed `pg` does with each `sslmode` value is to be checked, not assumed.
- **The login.** A 10 KB body limit, bcrypt with cost 12, the same answer for an unknown user and a wrong password, and no count of failures. The API does not set Express's `trust proxy`, so behind a proxy `req.ip` is the proxy's address.
- **The cookie.** `secureCookies` is `COOKIE_SECURE === 'true'` when the variable is set, and `NODE_ENV === 'production'` when it is not. `docker-compose.yml` sets the variable to `false` unless `.env` says otherwise, and `.env.example` says `false`. Whether `curl` sends a `Secure` cookie to `http://localhost` depends on its version; that matters for the walk-through of step 9 and is to be checked.

The points that were to decide. **All ten were approved as suggested on 2026-12-04:**

| #   | Question                                   | Suggestion                                                                                                                                                                                                                                                                                                                                                              |
| --- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | How many roles                             | Three: the owner (today's `POSTGRES_USER`, from then on used by the setup wizard and the migrations only), `tinyflow_api`, and `tinyflow_worker`. The alternative is one application role for both; it is simpler, but Phase 3 has to tell the API from the worker.                                                                                                     |
| 2   | What each role may do                      | The least that works, table by table, found by running the suites under the roles. Neither can change the schema. The worker's role has no access to `users` and `sessions`; neither has access to `credentials` and `schema_migrations` until a phase needs it. The alternative is reading and writing every table for both.                                           |
| 3   | How the roles come to exist                | Migration `005` creates both without a login when they are missing, and holds the grants. The setup wizard, which already runs the migrations and creates the admin, gives them a login and a password from the environment. The alternative is an init script of the `postgres` container, which runs only on an empty volume and not at all on a managed database.    |
| 4   | The environment variables                  | `DATABASE_URL` stays the owner's and is read by the CLI and the migrations. The API reads `API_DATABASE_URL` and the worker `WORKER_DATABASE_URL`; each falls back to `DATABASE_URL`, so an existing installation keeps starting. Compose builds the two from two new passwords in `.env`. The alternative is no fallback: a process without its own URL does not start. |
| 5   | A process that is connected as a superuser | The API and the worker ask once at startup and log a warning. The alternative is to refuse to start unless a variable allows it: stricter, and it stops every existing installation until the setup wizard has run again.                                                                                                                                               |
| 6   | TLS                                        | Through the connection string (`sslmode`), documented in `.env.example` and the README, and no new variable, provided the check of `pg` shows the string is enough. A real TLS connection is first exercised at deployment (Phase 6). The alternative is a `DATABASE_SSL` variable and a refusal to connect to a host that is not local without TLS.                    |
| 7   | What the login limit counts                | Failed logins per client address: 10 in 15 minutes, then `429 RATE_LIMITED` (the sixteenth code) with `Retry-After`, answered before bcrypt runs. Not per username: with one admin, anyone could lock the admin out by failing on purpose. A `TRUST_PROXY` setting makes the address the client's behind a proxy. The alternative is username and address together.     |
| 8   | Where the counts are kept                  | In PostgreSQL, in a small table of migration `005`: the count survives a restart and holds for several API processes. The alternative is memory, per process: no table, and the count is lost with a restart.                                                                                                                                                           |
| 9   | The default of the cookie flag             | `Secure` unless `COOKIE_SECURE=false`. Compose passes the variable through without a default of its own, and `.env.example` keeps `COOKIE_SECURE=false` with a comment that it is for `http://localhost` only. The alternative is today's default and a warning at startup.                                                                                             |
| 10  | How the tests connect                      | `createTestDatabase` hands out a pool for each role besides the owner's. `makeDatabaseTestApp` uses the API's and the worker's integration tests the worker's, so every existing test also shows that the grants are enough; seeding stays on the owner's pool. The alternative is a few dedicated tests and everything else as the owner.                              |

One correction to point 4: under compose an existing installation does not keep starting by itself. Compose gives each service only its own connection string and refuses every command while one of the two role passwords is missing from `.env`. The fallback to `DATABASE_URL` works for a process started by hand.

**Reviewer action on the Docker stack:** the four steps an installation from before this step needs are in [section 2](#reviewer-action-on-the-docker-stack) and in the README.

What the step leaves open, for the review:

- **No real TLS connection was made.** What `pg` does with `sslmode` is pinned by a test; a connection to a server with a certificate comes with deployment (Phase 6).
- **The compose stack was not run with the new file.** `docker compose config` renders it with placeholder values; the real processes were run by hand against the throwaway server, each as its role.
- **The wizard's "Save DATABASE_URL to .env" offer** saves the owner's string only and is of little use since nothing on the host reads `.env`; left as it was.
- **Known limits,** all in §12.1: fixed role names shared by every installation on a server; the role password inside an `ALTER ROLE` statement; a limit per address that many addresses get around; one advisory lock for all login attempts; the API's role can read password hashes.


### Step 9 — Proof and documentation

**Done 2026-12-04.** The walk-through and its output are in [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md#the-walk-through); the judgment calls are in the "Done" note of [PHASE_2_PLAN.md, step 9](PHASE_2_PLAN.md#step-9--proof-and-documentation). The step changed no code and no test.

Decided on 2026-12-04, before the step: the walk-through includes a cancel, although the roadmap's acceptance list does not name one, in the short form (a queued run with no worker running, answered `200`).

Found while running it:

- **Both processes start without a warning about their role** when each gets its own connection string, and PostgreSQL shows one connection of `tinyflow_api` and two of `tinyflow_worker` while they run.
- **The run of six nodes was over before the first poll,** half a second after the start: 119 ms from the first step to the last, about 20 ms per step, on one machine with one worker.
- **A cancel that answers `202` cannot be shown with `curl` and the five nodes that exist.** None runs long enough for a second command to arrive while it executes. `apps/api/src/__tests__/cancel.test.ts` covers it by holding a node's `execute` open. Phase 4's `delay` and `httpRequest` nodes will make it showable.
- **The keys of a payload come back in another order than they were sent in** (`{"orderId", "total"}` is returned as `{"total", "orderId"}`): JSONB orders keys by length, then by bytes. A client must not compare bodies as text.
- **`docs/database-diagram.md` had not been updated for migration 005,** although the file asks for it in the same change. It is now.
- **The `dev` scripts were not used.** The processes were started as `node --import tsx src/main.ts`, which is what `tsx src/main.ts` runs, so that the script could stop each by its process ID. Shutdown on `SIGTERM` is still not verified on Windows.

What stays open after the phase is in the checkpoint under [Not verified](PHASE_2_CHECKPOINT.md#not-verified) and in [section 2](#reviewer-action-on-the-docker-stack).

---

## 6. What PostgreSQL refuses

Checked on 2026-12-02 against `postgres:16-alpine` through `pg`. Each of these reaches the central error handler as a `500` unless the route checks the value first.

| Value sent to a query                                  | Result                                                         |
| ------------------------------------------------------ | -------------------------------------------------------------- |
| A string with a NUL character, inside a JSONB document | Error `22P05`, unsupported Unicode escape sequence             |
| A string with an unpaired surrogate, inside JSONB      | Error `22P02`, invalid input syntax for type json              |
| A string with a NUL character, as `VARCHAR`            | Error `22021`, invalid byte sequence for encoding UTF8         |
| `2147483648` as `INTEGER`                              | Error `22003`, out of range                                    |
| `wf-1` as `UUID`                                       | Error `22P02`, invalid input syntax for type uuid              |

Also observed: `now()` comes back from `pg` as `2026-12-03T03:25:28.463Z`, while `now()::text` is `2026-12-03 03:25:28.463401+00`. The three digits that are lost are why a cursor built from a `Date` skips or repeats rows.

Not probed, from the PostgreSQL documentation: inserting a name longer than 255 characters into `workflows.name` (`VARCHAR(255)`) is an error, not a truncation. The plan already limits names to 255 characters after trimming.

---

## 7. Still open from Phase 1

Not blocking, unchanged since [PHASE_1_HANDOFF.md](PHASE_1_HANDOFF.md):

- The review of the Phase 1 judgment calls ([PHASE_1_NODE_HARDENING.md §4](PHASE_1_NODE_HARDENING.md#4-implementation-notes)).
- The Docker verification.
