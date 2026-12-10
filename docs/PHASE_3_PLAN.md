# Phase 3 — Row-Level Security: Implementation Plan

**Status (2026-12-09): approved and implemented; all six steps are done, and the phase waits for its review.** The proof, the measurements, and what an existing installation has to do are in [PHASE_3_HANDOFF.md](PHASE_3_HANDOFF.md). All twelve decisions in [section 3](#3-decisions-needed-before-coding) (R1–R12) were approved as recommended on 2026-12-04, and with them the full phase rather than a reduced one. The steps in [section 4](#4-steps) follow the recommendation in every row; what a step would have been under another answer to R1 or R3 is kept in the text for the record.

**Scope:** [spec.md §14](spec.md#14-roadmap) (Phase 3) and the outline in [system-design.md §12.1](system-design.md#121-database-access). The five points that outline leaves open are listed in [PHASE_2_HANDOFF.md §4](PHASE_2_HANDOFF.md). This document settles them, adds the choices that only became visible when reading the code and trying the policies on a scratch database, and gives the order of work.

**Done when** ([spec.md §14](spec.md#14-roadmap)): a query sent with the API's role and without an owner filter returns only the current user's rows, and none when no user is stated. The complete test suite passes with the policies switched on.

**What it will not do** ([system-design.md §12.1](system-design.md#121-database-access)): protect against someone who holds the migration role's password, or the worker's if the worker is exempt (R2). It also does not check that the API states the right user: the API's role can state any user. It turns "every query must remember the filter" into "a query that forgets it returns nothing".

---

## 1. Where the code stands

Read on 2026-12-04 at `3c35308`, working tree clean.

| Area | Today | Consequence for Phase 3 |
| --- | --- | --- |
| Policies | No table has row-level security. Migrations `001`–`005` contain no function and no trigger. | Everything is new. |
| Roles (migration `005`) | `tinyflow_api` and `tinyflow_worker`, 46 table privileges, pinned one by one in `roles.test.ts`. The same test asserts `rolbypassrls = false` for both. | Policies are written `TO` these roles. The table of privileges changes if R3 is approved. |
| Owner columns | `workflows`, `sessions`, and `credentials` have `owner_id`. Eight tables do not: `workflow_drafts`, `workflow_versions`, `draft_snapshots`, `runs`, `trigger_deliveries` (children of a workflow), `step_executions` (child of a run), `step_attempts`, `jobs` (children of a step). | R1. The longest chain to an owner is `step_attempts` → `step_executions` → `runs` → `workflows`. |
| The worker's role | No privilege on `workflows`. It inserts into `step_executions`, `step_attempts`, and `jobs`. | A policy that looks up the workflow cannot work for the worker as it stands. R1 and R2 depend on each other. |
| Statements without a user | Four: the login reads `users` by username (`apps/api/src/auth.ts`); `SessionStore.validate`, `destroy`, and `deleteExpired` reach `sessions` by token hash or by expiry. `SessionStore.create` knows its user. | R3. `deleteExpired` is called by tests only (R12). |
| `DatabaseClient`, owner-scoped | Seventeen methods take an `ownerId`. Eleven are a single statement on the pool: `createWorkflow`, `listWorkflows`, `getWorkflow`, `updateWorkflow`, `getDraft`, `listVersions`, `getVersion`, `listRuns`, `getRun`, `listSteps`, `getStep`. Six are transactions: `saveDraft`, `publishDraft`, `startRun`, `createTestRun`, `rerunRun`, `cancelRun`. | A transaction-local setting needs a transaction. The eleven have none (R4). |
| `createWorkflow` | One statement that inserts the workflow and its draft in two CTEs. | Fails under a policy that looks up the workflow ([section 2](#2-what-was-tried-and-measured), check 5). |
| `DatabaseClient`, without an owner | `claimJob`, `beginAttempt`, `loadStepContext`, `completeStep`, `failStep` are the worker's. `createRun` is called by tests only, to seed a run; it names no owner. | The worker's methods state no user (R2). `createRun` cannot run as a service once the policies exist (R8). |
| The run list across workflows | No index serves it; about 20 ms on 200,000 runs ([system-design.md §11.4](system-design.md#114-runs), known limit). | R1 can remove this limit. |
| Tests of `packages/database` | 284 calls go through `t.db`, the `DatabaseClient` of the role that owns the tables (7 files; 2 more calls in `worker.integration.test.ts`). On the throwaway server that role is a superuser. No policy applies to it. | "The complete suite passes with the policies on" would be true of these tests without testing anything. They must call through `t.api.db` and `t.worker.db` (R8). |
| Tests of `apps/api` | Already run as `tinyflow_api` (`makeDatabaseTestApp`), with a fake session store. `login.test.ts` uses the real `SessionStore` and the real login on `t.api.pool`. | `login.test.ts` is where R3 shows. |
| Test seeding | `seedUser`, `seedWorkflowVersion`, and about 31 `INSERT` statements in tests write through `t.pool`, the owner's connection. | Seeding keeps working: the owner is exempt (R7). With R1 the inserts name an owner. |
| `checkRole` | Warns at startup when the role is a superuser or may create tables. | Says nothing when policies do not apply to the role (R11). |
| The Docker stack | Not touched since November; has none of the migrations after `002`. | Not touched in this phase either. The migrations of this phase reach an existing installation through the setup step, like `005`. |

Still open and not blocking: the Phase 2 review, the Phase 1 review of [PHASE_1_NODE_HARDENING.md §4](PHASE_1_NODE_HARDENING.md#4-implementation-notes), and the Docker verification.

---

## 2. What was tried and measured

On 2026-12-04, on the throwaway PostgreSQL 16 server, in a scratch database with migrations `001`–`005` applied and policies written by hand. Nothing of this is in the repository; the scratch database is gone with the container. The numbers are from one machine (Docker on Windows, warm cache, the third run of each query); they show proportions, not absolutes.

### 2.1 How PostgreSQL behaves

| # | Tried | Result |
| --- | --- | --- |
| 1 | `current_setting('tinyflow.user_id', true)` on a connection that never set it | `NULL`. The policy matches no row. |
| 2 | The same on the same connection after a transaction that set it with `set_config(…, true)` | The empty string, not `NULL`. A policy that casts it to `uuid` raises `invalid input syntax for type uuid: ""`. With `NULLIF(…, '')::uuid` the policy matches no row. |
| 3 | A policy with `USING` only, as `tinyflow_api` with a user stated | Own rows are read. An `INSERT` for another owner and an `UPDATE` that hands a row to another owner are refused (`new row violates row-level security policy`). An `UPDATE` of another owner's row changes 0 rows. `FOR SHARE` and `FOR NO KEY UPDATE` work on own rows. |
| 4 | Foreign keys | Checked without regard to policies: the API inserts a session for a user while it cannot read `users`. |
| 5 | `createWorkflow` as it is, under a policy on `workflow_drafts` that looks up the workflow | Refused. The workflow inserted by the same statement is not visible to the check on the draft. With an owner column on the draft it works. |
| 6 | A policy `TO tinyflow_worker USING (true) WITH CHECK (true)` | The worker reads all 200,000 runs. No role attribute is needed. |
| 7 | `SECURITY DEFINER` functions owned by a table owner that is no superuser, `search_path` pinned with `format('%I', current_schema())`, `EXECUTE` revoked from `PUBLIC` and granted to `tinyflow_api` | The API has no privilege on `users` and `sessions` and can still look up a login by username, look up a session by token hash, and end one. A wrong token returns nothing. |
| 8 | `FORCE ROW LEVEL SECURITY` on `users` with such an owner | The owner sees no row, and neither do the functions of check 7. Foreign-key checks still pass. |

### 2.2 What the policies cost

Data: two users with 40 workflows each, 2,500 runs per workflow (200,000 runs), two steps per run, one attempt per step. All queries as `tinyflow_api` with one user stated. Execution time in milliseconds.

| Variant | Run list across workflows | Run list of one workflow | Steps of one run | Workflow list | `count(*)` of `runs` / `step_attempts`, no filter |
| --- | --- | --- | --- | --- | --- |
| No policies (today) | 22–25 | 0.1–0.3 | 0.1–0.2 | 0.3–0.8 | 6 / 9 (all users' rows) |
| A: lookup of the parent in every policy | 71–74 | 0.2–0.4 | 0.5 | 0.3 | 97–188 / 364–406 |
| B: `owner_id` on every table | 16 | 0.1 | 0.1 | 0.4–0.5 | 24 / 43 |
| B with an index on `runs (owner_id, created_at DESC, id DESC)` | 0.15 | 0.1 | 0.1 | 0.4–0.5 | 24 / 43 |
| C: `owner_id` and that index on `runs` only, lookups elsewhere | 0.15 | 0.2 | 0.15 | 0.3 | 24–29 / 330–724 |

- Rows B and C were measured after the tables had been rewritten for the new column. On the rewritten tables the run list without any policy takes 16 ms, so B without the index costs nothing measurable there.
- With the index the planner uses the policy's own condition: the run list is fast with the query unchanged (0.15 ms), filtered on `runs.owner_id` (0.13–0.25 ms), and with no owner filter at all (0.25–0.43 ms).
- The last column is the case the phase exists for: a query that forgot its filter. It returns half the rows in every variant, which is right. What differs is its price.

**One statement against a transaction** (through `pg`, as `tinyflow_api`, 2,000 calls each, localhost): one statement on the pool takes 0.32 ms (median); `BEGIN`, `set_config`, the statement, `COMMIT` take 1.0 ms. Stating the user costs about 0.7 ms per call here, and three more round trips wherever the database is further away.

---

## 3. Decisions needed before coding

### 3.1 The five points of the handoff

| # | Decision | Recommendation | Alternative |
| --- | --- | --- | --- |
| R1 | How a table without `owner_id` gets its policy | **An `owner_id` on all eight tables** (variant B). `NOT NULL`, filled from the parent by the migration, and tied to the parent's owner by a composite foreign key (`(workflow_id, owner_id)` → `workflows (id, owner_id)`, likewise to `runs` and `step_executions`), as migration `004` ties a run to the workflow of its version. Every table then has the same one-line policy, a later table needs no thought about chains, `createWorkflow` stays one statement, and the index on `runs (owner_id, created_at DESC, id DESC)` removes the known limit of the run list (22 ms → 0.15 ms). The price: the largest migration so far (8 columns, 3 unique constraints, 8 foreign keys, 1 index), about 11 `INSERT` statements in `queries.ts` and 31 in tests name an owner, and the worker's three inserts copy the owner of the run. | **C: `owner_id` on `runs` only,** lookups for the other seven. One column, one foreign key, the same index and the same run list. Four different policy texts; `createWorkflow` becomes two statements; a forgotten filter on steps or attempts is slow (330 ms and more). **A: lookups everywhere.** No schema change. The run list across workflows goes from 22 ms to 72 ms; `createWorkflow` becomes two statements. |
| R2 | The worker | **Exempt, through a policy of its own** on each of the six tables it has privileges on: `TO tinyflow_worker USING (true) WITH CHECK (true)`. It is visible in the schema, needs no superuser, and `rolbypassrls` stays `false`. The worker runs steps for every user and has no user to state. | The role attribute `BYPASSRLS`: applies to every database of the server, needs a superuser to set, and is not part of the schema. Or real policies for the worker, keyed on the run of the job it holds: every worker transaction would state a run, for a process that by design touches all users' runs. |
| R3 | Login and session lookup before a user is known | **Five `SECURITY DEFINER` functions,** named after what calls them: `login_lookup(username)`, `session_create(user_id, token_hash, expires_at)`, `session_validate(token_hash)`, `session_destroy(token_hash)`, `sessions_delete_expired()`. Owned by the migration role, `search_path` pinned, `EXECUTE` for `tinyflow_api` only. The API's privileges on `users` (1) and `sessions` (4) are revoked, so it can no longer read all password hashes or all sessions with one query; it reaches one row when it knows the username or the token. `SessionStore` stays one statement per call, and `packages/auth` needs no dependency on `packages/database`. These are the first functions in the schema. | Policies keyed on a second setting (`tinyflow.login_username`, `tinyflow.session_token_hash`), stated per transaction. No functions; the API keeps its privileges; every request's session check becomes a transaction of four round trips. Or a permissive policy for the API on these two tables: simplest, and it leaves both tables as readable as today. |
| R4 | Methods that are a single statement | **One private helper in `DatabaseClient`** that opens a transaction, runs `SELECT set_config('tinyflow.user_id', $1, true)`, runs the method's statements, and commits. All seventeen owner-scoped methods go through it: the eleven single statements gain a transaction, the six transactions gain the `set_config`. The owner filters in the queries stay, as decided in the design. | A session-level `SET` when a connection is taken and a reset when it is returned: one missed reset hands one request's user to the next. Or one transaction per HTTP request, opened by a middleware: a connection is then held while a request validates a workflow. The design already rules out the first. |
| R5 | The cost | **Accept about 0.7 ms per call for the transaction** (section 2.2) and take the index of R1. `BEGIN` and `set_config` stay two bound statements. The queries of section 2.2 are measured again in the last step, on the schema the migrations produce, and the numbers go into [system-design.md §12.1](system-design.md#121-database-access). | Send `BEGIN` and `set_config` as one unparameterized query with the user's ID written into the text: one round trip less, against the rule that every value is a bound parameter. |

### 3.2 New: choices the design does not settle

| # | Decision | Recommendation | Alternative |
| --- | --- | --- | --- |
| R6 | The form of a policy | The setting is `tinyflow.user_id`. A policy reads `owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid`, written out in each policy; this is the form that was measured, and without the `NULLIF` a reused connection raises an error instead of returning nothing (check 2). One policy per table and role, for all commands, with `USING` only, so the same condition holds for rows read and rows written (check 3). Which commands a role may send at all stays with the privileges of migration `005`. | A SQL function `current_user_id()` that every policy calls: shorter policies, one more thing between the planner and the index, not measured. Or one policy per command: more text for the same rule. |
| R7 | The role that owns the tables | **Not forced.** The owner stays outside the policies: the migrations, the setup wizard (it creates the admin), the functions of R3, and the seeding in tests all run as the owner. `FORCE ROW LEVEL SECURITY` would need policies for each of them (check 8). The catalog test asserts that no table is forced. | Force it and give the owner policies of its own. Protects against nothing new: the owner can drop a policy. |
| R8 | The tests of `packages/database` | **Run them as the role that makes each call in production:** owner-scoped methods through `t.api.db`, the worker's through `t.worker.db`, seeding and reading back through `t.pool`. **`TestDatabase.db` (the owner's `DatabaseClient`) is removed,** so that no test can call a method as the owner without meaning to. `createRun` names no owner and only tests call it: it leaves `DatabaseClient` and becomes a seed helper in `testing.ts`, on the owner's connection like the other seeds. This is the first step, before any policy, and it also shows whether the privileges of `005` are enough for these tests. | Keep `t.db` and rely on care. A test written against it later passes with or without policies. |
| R9 | The test that a table cannot be forgotten | In `packages/database/src/__tests__/`, built like the table of privileges in `roles.test.ts`: **one line for every table of the schema,** saying either which policy each role has (the exact text) or that the table holds no user's data. It reads `pg_class` and `pg_policies` and fails for a table that is not listed, a listed table without row-level security, a policy that differs, and a forced table. **It lists the functions as well:** every function of the schema, whether it is `SECURITY DEFINER`, its `search_path`, and who may execute it, since a new function is executable by everyone unless that is revoked. | A test that only checks `relrowsecurity` for every table: it passes for a table whose policy is `USING (true)`. |
| R10 | Tables the API cannot reach, and tables without user data | `users`: row-level security on, no policy; after R3 no service role has a privilege on it. `sessions`: the owner policy of R6, like every table with an `owner_id`, although after R3 the API reaches it through the functions only. `credentials`: row-level security on and the owner policy of R6 for the API now, although the API gets its privileges only in Phase 4; the privilege can then not arrive without the rule. `login_failures` and `schema_migrations` hold no user's data and stay without row-level security, on the list of R9. `users.owner_id` (nullable, unused) is left as it is. | Leave `credentials` until Phase 4. The test of R9 would need an exception that someone has to remember to remove. |
| R11 | `checkRole` | **A third warning:** when the connected role owns the tables or has `BYPASSRLS`, the API and the worker log at startup that row-level security does not apply to them. This is the case of a process started with only `DATABASE_URL`. They start either way, as today. The worker's own role is exempt by policy (R2) and gets no warning. | Refuse to start. The fallback to `DATABASE_URL` was kept on purpose in Phase 2 (decision 4 of step 8). |
| R12 | `SessionStore.deleteExpired` | **Keep it,** through the fifth function of R3. It deletes expired sessions of all users, which no policy keyed on one user allows; no production code calls it yet (Phase 6 will). | Remove the method and its tests until something calls it. One function less. |

---

## 4. Steps

Every step is test-first: the failing tests are written before the code. Every step ends with `pnpm typecheck`, the full `pnpm test` against a throwaway PostgreSQL (`tinyflow-test-pg` on port 55432, started for the step and stopped afterwards), and a check-in.

**Check-ins.** After each step I stop and report: what was built and why it was built that way, what the tests show (with numbers), every judgment call made during the step, and what comes next. I continue when you say so. Nothing is staged or committed by me; each check-in is a natural commit point. A finished step gets a "Done" note under its heading.

`docs/database-diagram.md` is updated in the same step as each migration.

### Step 1 — The tests of `packages/database` under the application roles

**Why first:** the criterion of the phase is a test suite that passes with the policies on. Today 286 calls run as a role no policy applies to. Moving them before any policy exists separates two questions: are the privileges of `005` enough for these tests, and later, are the policies right.

- Every `t.db` call in the seven test files of `packages/database` and in `worker.integration.test.ts` moves to `t.api.db` or `t.worker.db`, by who makes the call in production.
- `createRun` (five calls, all seeding a run) becomes a seed helper in `testing.ts` and leaves `DatabaseClient` (R8).
- `db` is removed from the owner's side of `TestDatabase` (R8). `t.pool` stays for seeding, for reading back, and for what no service does (`expireLease`).
- No other production code changes. A test that fails under its role is a finding and is reported, not worked around: either a privilege is missing, or the test does something no service does and belongs on `t.pool`.
- Tests: the existing ones; the count stays at 2,006.

**Done 2026-12-04.** Not committed at the time of writing (HEAD `3c35308`).

- **What moved.** 302 calls on 286 lines (the 286 above counted lines): 228 calls of the seventeen owner-scoped methods go through `t.api.db`, 69 calls of `claimJob`, `beginAttempt`, `loadStepContext`, `completeStep`, and `failStep` through `t.worker.db`, and the five `createRun` calls became `seedRun(t.pool, …)`. No `t.db` is left in a test.
- **`seedRun`** in `testing.ts` takes what `createRun` took and returns what it returned. It writes its three rows itself, on the owner's connection, and does not go through `DatabaseClient`. `createRun` and `CreateRunParams` are gone from `queries.ts` and `index.ts`; `insertRun` stays, for `startRun`, `createTestRun`, and `rerunRun`. `TestDatabase` has no `db` any more.
- **Test first.** With the tests moved and no `seedRun` yet: 48 tests failed (37 in the database package, 11 in the worker), every one with "seedRun is not a function". The other 381 database tests passed under their roles at once.
- **Result: the 46 privileges of `005` are enough.** No test failed for a missing privilege, and none had to move to `t.pool`. 2,006 tests pass with a database (database 418, worker 46, api 733, the rest unchanged); `pnpm typecheck` is clean.
- **One finding, in the test setup and not in a privilege.** `migration-004.test.ts` builds its database from migrations `001`–`003` and applies the rest itself. On a server that has never seen migration `005`, `createTestDatabase` finds no roles and lets none log in; the test then failed with "password authentication failed for user tinyflow_worker" when run alone on a new server. In a run of the whole package it passed only because another file had let the role log in by then. The test now calls `setRoleLogin` for the worker's role after its migrations, as a setup does. Checked alone on a new server: 9 of 10 before, 10 of 10 after.
- **Judgment calls.** (1) `seedRun` repeats three inserts of `insertRun` instead of sharing them: a test helper that reached into a private method would keep `createRun` alive under another name. Step 2 adds the owner to both. (2) The two groups of tests of `createRun` (eight in `queries.test.ts`, one in `runStarts.test.ts`) are kept as tests of `seedRun`, since the queue tests rest on what it writes; this is also why the count did not change. (3) The fix of the finding is in the one test and not in `createTestDatabase`: no other file passes a `migrationsDir`.
- **Left for step 6.** `PHASE_2_HANDOFF.md` (sections 3, 4, and 5: `t.db`, `createRun` among the queue methods) and `system-design.md` (§11.1 and §11.6: `DatabaseClient.createRun`) describe the state at the end of Phase 2 and still name both.

### Step 2 — Migration `006`: an owner on every table

**Why:** R1. Done before the policies, so that this step changes the schema and nothing about who sees what: the suite must pass unchanged in behavior.

- `owner_id` on the eight tables: added nullable, filled from the parent, set `NOT NULL`. Unique constraints on `workflows`, `runs`, and `step_executions` `(id, owner_id)`; a composite foreign key from each child, beside the key that exists, with the same delete rule. `idx_runs_owner_created` on `runs (owner_id, created_at DESC, id DESC)`.
- Every `INSERT` into the eight tables names the owner: in `queries.ts` (the API's and the worker's), in `testing.ts`, and in the tests' seeds. The worker copies the owner of the run it holds.
- `listRuns` filters on `runs.owner_id`, so that it is fast for a role without policies as well. The other queries keep their filter through `workflows`.
- Tests first: a migration test in the manner of `migration-004.test.ts` (rows written under `005` have the right owner after `006`); a child row with another user's `owner_id` is refused, for each of the eight tables, as the owner and as each service role; the run list returns what it returned.
- If R1 is answered with C, this step adds the column, the key, and the index to `runs` only and splits `createWorkflow` into two statements. With A it only splits `createWorkflow`.

**Done 2026-12-04.** Not committed at the time of writing (HEAD `3c35308`; the changes of step 1 are in the same working tree).

- **The migration** (`006_owner_columns.sql`) does what the first bullet says, in that order. The three unique constraints are `uq_workflows_id_owner`, `uq_runs_id_owner`, and `uq_step_executions_id_owner`. The eight keys are named `<table>_same_owner`. Seven delete by cascade, like the key beside them; `runs_same_owner` refuses, like `runs.workflow_id`. No grant changes: a foreign key is checked as the owner of the tables.
- **The code.** The API's methods write the `ownerId` they were called with (`publishDraft`, `startRun`, `createTestRun`, `rerunRun`, and through them `claimKey` and `insertRun`); the draft of `createWorkflow` takes the owner of the workflow written in the same statement. The worker's `beginAttempt` and `completeStep` take the owner from the run they have locked: `lockRun` now reads `owner_id`. `listRuns` filters on `r.owner_id`. The eight row types in `schema.ts` have `owner_id`. No response of the API gained a field: the API's queries name their columns.
- **Test first.** `migration-006.test.ts`, 51 tests, written before the migration: 11 failed and 39 could not start (their setup needs the column). Only "the run list returns what it returned" passed, as it should before and after. In it: a database built from `001`–`005` with rows of two users in all eight tables, then `006` (every row has the owner of its parent; a worker carries on a run queued before the migration and its new rows have the run's owner); a row with another user's `owner_id` is refused in each table as the owner role (8), as the API (7; it may not insert attempts), and as a worker (3); a row without an owner is refused (8); the owner of a row cannot be changed (8), nor that of a workflow with rows below it; the delete rules, from the catalog and by deleting; the index.
- **Result.** 2,057 tests pass with a database (2,006 + 51; database 469, worker 46, api 733, the rest unchanged), none skipped; `pnpm typecheck` is clean. Behavior is unchanged: no existing test changed what it expects.
- **The run list, measured.** On a scratch schema of the throwaway server with 100,000 runs of two users (50,000 each, over 50 workflows each), the first page of one user's list: 17.8 ms with the filter on `w.owner_id` (reads every run and sorts), 0.24 ms with the filter on `r.owner_id` (reads 51 entries of `idx_runs_owner_created`). A page from the middle of the list: 0.28 ms, the keyset condition is part of the index condition. No test can tell the two filters apart, because the key makes them return the same rows; the plan was read by hand. Step 6 repeats the measurement.
- **Judgment calls.**
  - *The API names the owner it was given; it does not copy the workflow's.* The value is the same when the code is right, and when it is not, the key refuses the row. A copy in SQL would always pass the key and check nothing. The trigger step of a new run does copy its run's owner, in the statement that already reads the run.
  - *No key follows a change of owner* (`ON UPDATE` is left at its default). Nothing in TinyFlow hands a workflow to another user; if that is ever built, it has to decide what happens to the rows below. Until then the database refuses it.
  - *No foreign key from the new columns to `users`.* The key to the parent already guarantees that the owner is the owner of the workflow, and that one points at `users`.
  - *`runs.rerun_of_run_id` and `trigger_deliveries.run_id` keep their single-column keys.* R1 names the parent of each table, and both runs of such a pair belong to the same workflow by the code that writes them. A key with the owner there is possible later.
  - *The tests' seeds take the owner from the parent row* (`(SELECT owner_id FROM workflows WHERE id = $1)` and the like), 23 statements in seven files, or name the user the test already has. They then never fail on the new key, and the tests that expect another refusal (a duplicate, the version of another workflow, a missing creation time) still get that one. `migration-004.test.ts` did not change: its rows are written before `004` and `006` fills them in.
- **To know when deploying.** After `006`, a service that still runs the code from before fails on its first insert (`owner_id` is `NOT NULL`). Migrate and restart together, as the setup step does. This goes into the handoff in step 6.
- **Left for step 6.** `system-design.md` §7 (the data model) does not show the eight columns yet, and §11.4 still lists the run list across workflows as a known limit. `database-diagram.md` is current (updated with this step).

### Step 3 — Migration `007`: login and sessions through functions

**Why:** R3 and R12. Independent of the policies, and it takes the two tables the API reads before it knows a user out of the question before step 5.

- The five functions, created in the schema of the migration with a pinned `search_path`; `EXECUTE` revoked from `PUBLIC` and granted to `tinyflow_api`. The API's privileges on `users` and `sessions` are revoked.
- `SessionStore` and the login in `apps/api/src/auth.ts` call the functions. Their behavior does not change: the same answers, the same timing of the bcrypt comparison for an unknown user.
- `roles.test.ts`: the table of privileges loses five lines' worth for the API (46 → 41); both roles are refused on `users` and `sessions`; the worker is refused on all five functions.
- Tests first: `login.test.ts` and the tests of `packages/auth` against the functions; a session is found by its token and by nothing else; an expired session is not found; `sessions_delete_expired` deletes only expired ones.
- If R3 is answered with the second setting, this step writes those two policies and the transaction in `SessionStore` instead, and moves after step 4.

**Done 2026-12-07.** Not committed at the time of writing (HEAD `cae703c`, which holds steps 1 and 2).

- **The migration.** `packages/database/migrations/007_login_functions.sql` creates the five functions and revokes the API's `SELECT` on `users` and its `SELECT`, `INSERT`, `UPDATE`, `DELETE` on `sessions`. The two roles hold 41 table privileges (API 27, worker 14). Each function is `SECURITY DEFINER`, owned by the role that owns the tables, with `search_path` set to the schema of the migration and `pg_temp` after it; `EXECUTE` is revoked from `PUBLIC` and granted to `tinyflow_api`. Sessions that existed before the migration stay valid.
- **The code.** `SessionStore` calls one function per method (`SELECT session_create($1, $2, $3)`, `SELECT session_validate($1) AS user_id`, `SELECT session_destroy($1)`, `SELECT sessions_delete_expired() AS deleted`), still one statement each, and `packages/auth` has no new dependency. The login in `apps/api/src/auth.ts` reads `SELECT id, password_hash FROM login_lookup($1)`; the limiter is still asked first and the bcrypt comparison still runs for an unknown user. No other production code changed.
- **Test first.** With the tests written and neither the migration nor the code: 52 tests failed (database 37, auth 5, api 10). The tests that describe behavior that does not change (a session found by its token only, an expired one not found, one session ended alone) passed before and after, as they should.
- **Result.** 2,100 tests pass with a database, none skipped (database 505, api 737, auth 35, the rest unchanged); `pnpm typecheck` is clean.
    - `migration-007.test.ts` (new, 29 tests) builds a database from `001`–`006` with two users and their sessions, and migrates it. It shows what the API could read before, the 46 → 41, the six statements that are refused since, each function called as the API's role, and the properties of the functions read from the catalog. Two tests call a function with the caller's `search_path` changed and with a temporary table named `users` in front: the function reads the real table both times.
    - `roles.test.ts`: the two lines of the table; both roles refused on every kind of statement on `users` and `sessions`; the API's role through all five functions; the worker's role refused on each of the five; a second database's functions read that database's users.
    - `login.test.ts` (real `SessionStore`, real login, as the API's role): a session is found by its token and not by its stored hash, its id, a part of the token, or its user; an expired one is refused by `/auth/me` and `/api` and left for the cleanup; ending one session leaves the others; `deleteExpired` removes the expired ones only; the worker's role is refused on all four methods.
    - `session-store.test.ts` (fake pool) asserts the call and its parameters, and that no statement names the table.
- **One thing measured.** `sessions.token_hash` is `CHAR(64)` and the functions take the hash as `TEXT`. Compared as it comes, PostgreSQL casts the column to `text` and does not use the unique index: a sequential scan on every request (read from `EXPLAIN` on 50,000 sessions). The functions therefore compare `token_hash = p_token_hash::bpchar`, which uses the index. A hash with a character more or less finds nothing.
- **Judgment calls.**
    - *What the functions return.* R3 names them and their arguments. `login_lookup` returns the rows `(id, password_hash)`, one or none; `session_validate` returns the user's id or `NULL` (always one row); `session_create` and `session_destroy` return nothing; `sessions_delete_expired` returns the number of sessions it removed.
    - *The order inside the migration.* A function is created with the rights of its caller, then loses `EXECUTE` for `PUBLIC`, and only then becomes `SECURITY DEFINER` with its `search_path`, in one `ALTER FUNCTION`. At no point is there a function that runs as the owner and that everyone may call, also when the file is run by hand outside the migrator's transaction.
    - *`session_create` takes any user id,* as R3 writes it. The API could insert such a row before; the login decides whom a session is created for. What the API's role can no longer do is list users, password hashes, or sessions.
    - *"Cannot be given away" in `roles.test.ts`* used `users`, on which the API has nothing left. It now grants on `workflows` and on `login_lookup` (a warning, and the worker is still refused), and a new test shows that a grant on `users` by the API is an error.
    - *The catalog assertions on the functions* (definer, `search_path`, owner, who may execute, no sixth function) are in `migration-007.test.ts`. The test of R9 in step 5 lists the functions again on a database built in one go; what overlaps is sorted out there.
    - *The fake database of `auth.test.ts`* answers `login_lookup` and refuses a statement that names `users`, as PostgreSQL now does.
- **To know when deploying.** After `007` an API that still runs the code from before is refused on `users` at every login and on `sessions` at every request. The new code on a database without `007` fails with "function does not exist". Migrate and restart together. This goes into the handoff in step 6.
- **Left for step 6.** `system-design.md` §12.1 still has the two lines of the table as `005` wrote them, "the 46 privileges", and the sentence that the API can read the password hashes. `database-diagram.md` is current (a section on the functions) and says in one sentence that §12.1 is behind; that sentence goes when §12.1 is updated.

### Step 4 — Every owner-scoped method states its user

**Why:** R4. Without policies this changes nothing a user can see, which makes it reviewable on its own: after it, the suite passes and every call of the seventeen methods is a transaction that begins by naming its user.

- The helper in `DatabaseClient`; the seventeen methods use it. The setting's name is a constant in `packages/database`.
- Tests first, on a real database with a pool that records what is sent: for each of the seventeen methods, `set_config` with the caller's ID comes after `BEGIN` and before any other statement, on the same connection; the setting is gone after the method returns, also when it throws; the worker's methods state no user.
- The cost is measured as in section 2.2 and reported in the check-in.

**Done 2026-12-07.** Not committed at the time of writing (HEAD `bc50be9`, which holds step 3).

- **The helper.** `asUser(ownerId, fn)` in `DatabaseClient` (`packages/database/src/queries.ts`), private. It is the existing `transaction` with one statement in front of what the method does: `SELECT set_config('tinyflow.user_id', $1, true)`, the user's ID as its parameter. The name of the setting is the constant `USER_ID_SETTING`, exported from `packages/database`.
- **The seventeen methods.** The six transactions call `asUser` where they called `transaction`. The eleven single statements send their statement inside `asUser`; `listSteps` and `getStep` share one statement (`readSteps`), so ten places changed. No SQL changed: every owner filter is where it was. A check that is made before the database is asked (the limit of the three lists) is still made first, and such a call sends nothing. The worker's five methods, `query`, and `transaction` are as they were. No code outside `packages/database` changed.
- **Test first.** With the tests written and no code, 39 of 42 failed: 38 for what they were written for, and one through a mistake in the test (it expected an order among steps that are created together), corrected before the code was written. The three that passed describe what does not change: a list refused for its limit, and two of the worker's.
- **Result.** 2,142 tests pass with a database, none skipped (database 547, the rest unchanged); `pnpm typecheck` is clean.
    - `recordingPool.ts` (in `__tests__`) wraps a real pool. It records each statement with its connection, and each connection that goes back to the pool. Before each statement and before each return it asks the server, on that connection, what `tinyflow.user_id` is. The tests therefore read the setting from PostgreSQL and do not only compare text.
    - `statedUser.test.ts` (new, 42 tests), as `tinyflow_api` and `tinyflow_worker`. For each of the seventeen methods, a call that goes through: one connection taken; `BEGIN`; the `set_config` with the caller's ID; then the method's statements, each sent while the server holds that ID; `COMMIT`; the connection back in the pool without a user. For each of the seventeen, a call the database refuses in the middle (an ID that is none, a cursor that is no time, a name that is too long): the same beginning, `ROLLBACK`, no `COMMIT`, no user left. One call whose validator throws: the same. Four calls of two users at the same time: four connections, each with its own user from the `set_config` to the `COMMIT`. The worker's five methods, also when a write is refused: no `set_config`, and no user on the connection at any statement.
    - One test closes the list: the methods of `DatabaseClient` whose first parameter is `ownerId` are the seventeen of the test's table and the two private ones they go through (`asUser`, `readSteps`). A method that is added and not tested fails it.
- **The cost,** measured as in section 2.2 (through `pg`, as `tinyflow_api`, 2,000 calls each after 300 to warm up, localhost, median, three rounds), with the statement of `getWorkflow` on a database with 51 workflows:

    | | Median (three rounds) |
    | --- | --- |
    | One statement on the pool | 0.54 – 0.58 ms |
    | `BEGIN`, `set_config`, the statement, `COMMIT`, by hand | 1.35 – 1.48 ms |
    | `getWorkflow` as it is now | 1.37 – 1.56 ms |
    | `listWorkflows` (limit 20) as it is now | 1.73 – 1.84 ms |

    Stating the user costs 0.8 to 0.9 ms per call here, against the 0.7 ms of section 2.2. Everything was slower on this day (one statement 0.56 ms against 0.32 ms), and the proportion is the same or better: 2.4 to 2.7 times one statement, against 3.1 times. The helper adds nothing measurable to the four statements sent by hand. A route that calls two methods pays twice (R4: one transaction per method, not per request).
- **Judgment calls.**
    - *Names.* `asUser` for the helper, `USER_ID_SETTING` for the constant, which lives in `queries.ts` next to the code that uses it.
    - *The text of the statement.* The name of the setting is written into the text from the constant; the user's ID is a bound parameter. The statement reads in a server log as R4 writes it.
    - *The tests ask the server.* The plan asks for a pool that records what is sent. The pool also reads the setting before each statement, which is what the policies of step 5 will do. A `set_config` with the right text and no effect would pass a comparison of text.
    - *The method that reads its own source.* The test that closes the list finds the methods by the name of their first parameter. It depends on that name staying `ownerId`.
    - *Indentation.* A statement inside `asUser` sits one level deeper, so the diff of `queries.ts` changes 477 lines; `git diff -w` shows the 86 that are not indentation.
- **Left for later.** The comment on `USER_ID_SETTING` says that nothing in the database reads it yet; step 5 changes that sentence. `system-design.md` §12.1 still describes the setting as something to come; step 6.

### Step 5 — Migration `008`: the policies

**Why:** the phase. Everything before it was preparation that could be checked alone.

- Row-level security on the twelve tables with user data; the owner policy of R6 for the API on eleven of them (`users` has none); the worker's policy of R2 on its six. No table is forced (R7).
- `checkRole` gains its third warning (R11).
- Tests first, in a new `rls.test.ts`, as `tinyflow_api` on the bare pool, for every table: no row without a user stated; only the stated user's rows with one; no row on the same connection after the transaction has ended; an `UPDATE` and a `DELETE` without a filter touch only own rows, where the role has the privilege; an `INSERT` for another user is refused. As `tinyflow_worker`: all rows on its six tables. Then the catalog test of R9.
- The complete suite passes. Then each policy is dropped in turn and the suite is run, as was done for the 46 privileges in Phase 2: a policy whose removal no test notices is reported.

**Done 2026-12-08.** Not committed at the time of writing (HEAD `26560d8`, which holds step 4).

- **The migration.** `008_row_level_security.sql`, 29 statements, each written out. Row-level security is turned on for the twelve tables and forced on none. `api_own_rows` is the policy for `tinyflow_api` on eleven of them (all but `users`), with the condition of R6 in each. `worker_all_rows` is the policy for `tinyflow_worker` on its six, `USING (true) WITH CHECK (true)`. No privilege changes: the two roles have their 41.
- **`checkRole`.** It asks two more things of the server: whether the role has `BYPASSRLS`, and whether it owns a table of its schema that has row-level security and is not forced, itself or as a member of the owner. For any of the three it adds a warning that row-level security does not apply to the role, which names the reason. The warnings from before are unchanged and come first, so a superuser gets two. The two service roles get none. `main.ts` of the API and of the worker log every warning already and did not change.
- **Nothing else changed in the code.** No statement of `DatabaseClient` and nothing in `apps/`. The 737 tests of the API, the 46 of the worker and the 30 of the CLI pass as they were: every path of the API states its user since step 4, and the worker needs none.
- **Test first.** With the tests written and neither the migration nor the change to `checkRole`, 162 of the 277 tests in the four files failed (`rls.test.ts` 146 of 177, `catalog.test.ts` 12 of 22, `roles.test.ts` 4 of 53; the 25 of `migration-007.test.ts` passed). Without policies the statements under test did what the tests say they must not: an `UPDATE` and a `DELETE` without a filter reached the rows of every user, and tests further down then failed for the rows that were gone. Three statements that are sent without a stated user were therefore put into a transaction that is rolled back, so that a missing policy fails its own test and leaves the rows for the others. With the migration and the code, all 277 passed at the first run.
- **Result.** 2,341 tests pass with a database, none skipped (database 746, the rest unchanged); `pnpm typecheck` is clean.
    - `rls.test.ts` (new, 177 tests) seeds three users (one with one row in each table, one with two, one with none) and runs everything twice: on the database as migrated, and on one where the API's role was granted every privilege on the twelve tables and the worker's role may read all twelve, in the test's schema only. The second is the only place where the policies of `sessions` and `credentials` and the missing one of `users` can be seen, as the API has no privilege on the three. For each of the eleven tables, as `tinyflow_api`: no row without a user; the stated user's rows and no others; no row on the same connection after `COMMIT` and after `ROLLBACK`; an `UPDATE` and a `DELETE` without a filter change the stated user's rows only, and none without a user; an `UPDATE` that hands a row to another user, an `INSERT` for another user, and any `INSERT` without a user are refused by the policy (SQLSTATE 42501, "row-level security policy", told apart from a missing privilege); a row of the stated user is let through. `users` shows nothing and takes nothing, and `login_lookup` still finds its user. As `tinyflow_worker`: every user's rows on its six tables, with and without a user stated, for reading and for writing; no row on the other six.
    - The same file, on what is stated: the setting is `NULL` on a new connection and empty after a transaction, and both mean no row; the ID of nobody means no row; a value that is no UUID is an error (22P02); a filter, a subquery, or a join does not widen what is seen; a run of one user in another user's workflow passes the policy and is refused by the key of step 2 (`runs_same_owner`).
    - The same file, R7 in practice: a database whose tables belong to a role that is no superuser. That role sees every row, the API's role is kept to its user, the five functions work, and `checkRole` warns the owner and not the API.
    - `catalog.test.ts` (new, 22 tests) is the list of R9: one line for each of the fourteen tables (the exact text of the policy per role, as `pg_policies` prints it, or "no user's data") and one for each of the five functions (owner, `SECURITY DEFINER`, `search_path`, who may execute). It compares the whole catalog with the list. Sixteen tests change the catalog inside a transaction and expect the comparison to fail: a table that is not listed, row-level security turned off, a table forced, a policy dropped, a policy widened in `USING` or in `WITH CHECK`, a policy for `PUBLIC`, a second policy, a policy or row-level security on `login_failures`, a new function, a function without `SECURITY DEFINER` or without its `search_path`, `EXECUTE` for the worker or for `PUBLIC`, `EXECUTE` taken from the API.
    - `roles.test.ts` (49 → 53): the new warning for a superuser, for `BYPASSRLS` (gone when the attribute is taken back), for the owner of a table with row-level security (none without it, none when it is forced), and for a member of the owning role, which is shown to read `users`.
    - `migration-007.test.ts` (29 → 25): its four assertions on the catalog of the functions moved to `catalog.test.ts`, as announced in step 3.
    - `migration-006.test.ts`: seven tests wrote as the API without a user and were refused by the new policy. They now state the user the row is for. What they show is unchanged and a little stronger: the policy lets the row through, and the key of step 2 refuses it below another user's row.
- **Each policy dropped in turn.** A migration `009` with one statement was added, the suites that use the database were run (database, api, worker, cli: 1,559 tests), and the file was removed; a run with a `009` that changes nothing passed. Three kinds of change, 40 runs. Every one was noticed, so there is no policy to report.

    | Change | Runs | Noticed by `rls.test.ts` | Noticed by `catalog.test.ts` | Noticed elsewhere |
    | --- | --- | --- | --- | --- |
    | `DROP POLICY api_own_rows` | 11 | all, 7 to 18 tests | all | 9 of 11, 36 to 599 tests in database and api. Not `sessions` and `credentials`: the API has no privilege on them. |
    | `DROP POLICY worker_all_rows` | 6 | all, 2 to 8 tests | all | all, 7 to 155 tests in database and api, and 11 in worker for five of the six |
    | `ALTER POLICY api_own_rows … USING (true)` | 11 | all, 8 to 21 tests | all | none |
    | `DISABLE ROW LEVEL SECURITY` | 12 | all, 2 to 19 tests | all | none |

    - A dropped policy closes a table to its role, and most of the suite fails with it. The two changes that open a table are the ones that count, and only the two new files notice them. This is as it should be: every statement of the API still has its owner filter, so the 737 tests of the API pass on a database whose policy lets every row through. It also means that `rls.test.ts` is the only test of what the policies do, and `catalog.test.ts` the only one of what they say.
    - With the worker's policy on `runs`, `step_executions`, or `jobs` dropped, the run takes nine minutes instead of one: the worker finds no row and reports no error, and each test that waits for a run waits until its own limit. Measured for `jobs`: 26 tests of the API and 7 of the worker wait 20 seconds each, and one of the worker 30. All three runs end, with 38 failures in the API's suite each. The addition at the end of this step makes these tests fail at once.
    - The runs of the last two kinds were made while the machine was busy, and one to five tests per run timed out in files that have nothing to do with the change (the setup of `migration-004`, `-006`, `-007`, and one test of `roles.test.ts` that builds a second database in five seconds). One such run was repeated for the database package on a quiet machine and had no timeout; the suite without a change passed three times in a row (27 to 29 s for the database package).
- **Judgment calls.**
    - *Names.* `008_row_level_security.sql`; `api_own_rows` and `worker_all_rows`, the same name on every table.
    - *The warnings add up.* R11 asks for a third warning. A superuser now gets two, the old one and the new one, so that a process started with only `DATABASE_URL` shows the new one whichever role that is. Each warning ends with the same advice.
    - *"Owns the tables", exactly.* The warning is given when the role owns, or is a member of the role that owns, a table of its schema that has row-level security and is not forced. That is the condition under which PostgreSQL skips the policies. A role that may create tables and owns none gets the old warning only.
    - *Two databases in `rls.test.ts`.* The plan asks for every table as `tinyflow_api`. On three tables the API has no privilege, so the test would only see "permission denied". The second database, with privileges granted for the test, shows the policies themselves on all twelve.
    - *More than the plan lists* in `rls.test.ts`: the `UPDATE` that hands a row away, the value that is no UUID, the key against the policy, and the database of an owner that is no superuser.
    - *The catalog test is its own file,* with tests that it fails when it should. A list that cannot fail would be worth nothing, and "fails for a table that is not listed" is what R9 asks of it.
    - *Three kinds of change, not one.* The plan asks for each policy to be dropped. A drop cannot show whether a test would notice a policy that lets too much through, so each API policy was also opened and each table also switched off.
- **To know when deploying.** After `008` an API that runs the code from before step 4 states no user: it finds no row and cannot add one. A worker is not affected. Migrate and restart together, as for `007`. This goes into the handoff in step 6.
- **Left for step 6.** `database-diagram.md` is current (a section on row-level security). `system-design.md` §12.1 does not describe the policies, the functions, or the 41 privileges yet, and still calls the setting something to come. Its entry on the check at startup names two of the four warnings.

**Addition, done 2026-12-08: a role that is shown no row.** Asked for after the check-in of this step. Not committed at the time of writing (HEAD `26560d8`).

- **Why.** A role without a policy on a table gets no rows and no error. A worker in that state does not fail: without its policy on `jobs` it finds an empty queue and idles; without the one on `runs` or `step_executions` it claims a job, finds no run for it, logs that it no longer holds the job, and leaves the job leased for 30 seconds. Nothing says that the policies are what is wrong. The migrations do not produce this state. A policy dropped by hand, a restored dump without its policies, or a later migration with a mistake would.
- **`checkRole`, a fourth warning.** The role has a privilege on a table of its schema that has row-level security, and no policy lets it use that privilege. The warning names every such table, in one sentence, in the order of their names. It is exact about what PostgreSQL does:
    - A policy counts when it is permissive, is for the command (`ALL`, or the one the privilege is for), and is for the role, for a role it is a member of, or for `PUBLIC`. A restrictive policy alone lets nothing through and does not count.
    - Each of `SELECT`, `INSERT`, `UPDATE`, `DELETE` that the role may send is looked at by itself: a role that may read and update, with a policy for reading only, is warned.
    - A superuser and a role with `BYPASSRLS` are not warned; the owner of a table is, when the table is forced.
    - Row-level security on a table the role has no privilege on is nobody's concern: the API is not warned about `users`, `sessions`, or `credentials`.
    - For the two service roles the warning ends with "the policies of this database are not the ones the migrations create" and points at `database-diagram.md`. For any other role it ends with the advice of the other warnings.
- **What it does not see.** A policy that is there and lets no row through (`USING (false)`). The check asks whether a policy exists for the role and the command, not what it says. `catalog.test.ts` compares the text of every policy and notices that one. A test pins this limit.
- **The tests fail at once.** `assertWorkerSeesEveryRow(t)` in `packages/database/src/testing.ts`: on one connection of the owner, in one snapshot, it counts the rows of the worker's six tables, becomes the worker's role (`SET LOCAL ROLE`), counts again, and asks `checkRole`. It fails when a count differs or there is a warning, and names the tables ("not shown every row of runs (0 of 1)"). It is called where a test is about to wait for a worker: in `work` of `runs.test.ts` and of `runStarts.test.ts` in the API, and in `worker.integration.test.ts` in `runUntilOver` and in the three tests that wait for a worker of their own (several workers, the step in flight, the lease that is handed over).
- **A correction.** The proposal named "the two unbounded loops in the API's tests" (`while (await worker.runOnce());`) as what takes nine minutes. That was wrong. Those loops end by themselves in under a second: each job is claimed once, is then leased, and the next call finds nothing. The time is spent in the helpers that poll a run for 20 seconds. The check went there instead, and the two loops are as they were. This also reaches the worker's test file, which the proposal did not name.
- **Test first.** With the tests written and no code, 29 of 291 tests in `roles.test.ts`, `rls.test.ts`, and `catalog.test.ts` failed, all for the missing warning or the missing helper. One more test followed for a table that has no row yet (see the judgment calls).
- **Result.** 2,381 tests pass with a database, none skipped (database 786, the rest unchanged); `pnpm typecheck` is clean.
    - `roles.test.ts` (53 → 90): the warning for a privilege without a policy, and none for either half alone; seven kinds of policy, four that reach the rows and three that do not, each compared with the rows the role is in fact shown; one command without a policy; `BYPASSRLS`; each of the worker's six policies and of the API's nine dropped in turn, with the other role told nothing; `sessions` and `credentials`; three tables in one warning; `login_failures` with row-level security turned on; the policy that lets nothing through. Then a worker on a database that loses its policies one by one: what `claimJob` and `beginAttempt` do, what `checkRole` says, and what the helper says.
    - `rls.test.ts` (177 → 180): on the database as migrated neither role is warned; on the one with widened privileges the API is warned about `users` and the worker about the six tables it has no policy on.
    - One test changed: a table that is forced, owned by the role, and without a policy used to mean no warning. It now means this one, until a policy is added.
- **Measured.** The suites of the API and of the worker, with one policy of the worker dropped by a migration `009` that was removed afterwards. Before, for `jobs`: 297 s and 173 s. After, for each of the six tables: 17 to 18 s and 3 s, which is what they take without a change (18 s and 3 s). The API's suite has 38 failures for `jobs`, `runs`, and `step_executions` as before; 26 of them now say which table the worker cannot read.
- **Judgment calls.**
    - *The helper asks `checkRole` too.* Counting rows cannot notice a missing policy on a table without rows. With the policy on `step_attempts` dropped the worker is refused on its first `INSERT`, which is an error and is logged, and two tests of the worker still waited 20 and 30 seconds. With `checkRole` asked, they fail at once.
    - *More tests fail for a dropped policy than before,* as a consequence. With the worker's policy on `draft_snapshots` dropped, 11 tests of the worker and 26 of the API fail, where none and 5 did: the helper refuses a worker whose role lacks any of its policies, also one the test at hand would not have needed. The line of the table above that says "11 in worker for five of the six" is now true of all six.
    - *One warning, not one per table,* so that a database without any policy logs one line per service.
    - *`checkRole` takes anything with `query`,* a pool or one connection. The tests ask on a connection of the owner after `SET LOCAL ROLE`, inside a transaction that is rolled back; one test shows that the answer is the same as on a connection that logged in as the role.
    - *Reported, not refused.* The services start either way, as for the other three warnings (R11).
    - *Not done:* telling "the run is not visible" from "the lease is lost" in the worker's own error. It was the second of the three proposals and was not asked for.

### Step 6 — Proof and documents

- By hand, on a database of its own on the throwaway server, with the real processes and `psql`: the API as `tinyflow_api` with two users; `psql` as `tinyflow_api` without a user, with one, and with the other; a workflow run by the worker; the API started with only `DATABASE_URL` (the new warning).
- The measurements of section 2.2 again, on the schema of the migrations.
- Documents: [system-design.md §12.1](system-design.md#121-database-access) describes what exists (the policies, the functions, the new table of privileges, the numbers) and §11.4 loses its known limit if the index is in; `README.md` where it speaks of roles; [spec.md §14](spec.md#14-roadmap) (status); `docs/architecture-diagram.md` if a box changes; a handoff for Phase 3 in the form of Phase 2's, with the walk-through and its output and what an existing installation has to do.

**Done 2026-12-09.** No code and no test changed in this step.

- **The proof by hand** is in [PHASE_3_HANDOFF.md](PHASE_3_HANDOFF.md#the-walk-through) with its output, in five parts: the setup; two users through the API, each with a workflow that the worker ran, and five requests for the other user's rows that answer `404`; `psql` as `tinyflow_api` with statements that have no owner filter (no user stated: no row, `UPDATE 0`, an `INSERT` refused; one user stated: that user's rows; the same connection afterwards: none again; the other user stated: the other rows); `psql` as `tinyflow_worker` (the runs of both); the API started with only `DATABASE_URL` (the two warnings, and the answers still right).
- **The measurements** of section 2.2 again, in the same document, on a database built by the setup wizard and filled with the data of that section (200,000 runs, 400,000 steps and attempts).
    - The API's queries take 0.06 to 0.38 ms as `tinyflow_api` with a user stated, and 0.05 to 0.36 ms as the owner of the tables, to whom no policy applies. The run list across workflows takes 0.18 to 0.31 ms (section 2.2: 0.15 ms).
    - The run list with its owner filter taken out takes 0.18 to 0.28 ms as the API's role and returns the stated user's runs; as the owner it takes 52 to 57 ms and returns everyone's.
    - A statement that reads a whole table pays for every row: `count(*)` of `step_executions` takes 45 to 48 ms as the API's role and 14 to 16 ms as the owner (section 2.2: 43 ms).
    - Stating the user costs 1.0 to 1.2 ms per call of a method (one statement 0.6 to 0.85 ms; `BEGIN`, `set_config`, the statement, `COMMIT` 1.74 to 1.90 ms). Section 2.2 measured 0.7 ms and step 4 measured 0.8 to 0.9 ms; one statement alone was slower by the same proportion on each of the three days.
- **Documents.** `system-design.md` §12.1 (rewritten for what exists), §7, §11.1, §11.4 (the known limit is gone), §11.6, the table of risks, and §14; `README.md` (the roles and the upgrade); `spec.md` §14 (status); `architecture-diagram.md` (two boxes and three rows of the table; no new box or arrow); `database-diagram.md` (the wording of two sections); a note at the top of `PHASE_2_HANDOFF.md`; and the new `PHASE_3_HANDOFF.md`.
- **Result.** 2,381 tests pass with a database and none is skipped; without one, 1,311 pass and 1,070 are skipped; `pnpm typecheck` is clean. All three were run again on 2026-12-09 at `bc2d168`.
- **Judgment calls.**
    - *The second user was inserted by hand,* as the owner of the tables, with a hash of the wizard's cost and the wizard's shape of row. The product creates one user (section 5).
    - *`psql` ran inside the container and came in through the container's address.* From inside the container, `localhost` and `-U` connect without a password, which would not show that the role logs in with its own.
    - *The proof shows more than the list above:* the `404`s between the two users; an `UPDATE` that would hand a row to the other user, refused; `users` and `sessions` refused and `login_lookup` answering; the worker's role in `psql`; and the owner-connected API still answering each user with their own rows, through the owner filters.
    - *The measurements compare two roles on one schema* instead of the three variants of section 2.2: the owner of the tables is "no policies", and variants A and C were not built. The statements are the ones `DatabaseClient` sends, taken from a pool that records them, with a page of 50. Two lines were added: `count(*)` with no user stated.
    - *Three errors of `psql` were moved up one line in the document.* With `-a` and both streams in one file, an error is printed after the echo of the next statement. The document says so.
    - *The IDs in the bodies are printed as the names of shell variables* once they have been seen, as in the Phase 2 walk-through.
    - *The README advises `docker compose stop api worker` before the setup step of an upgrade.* It follows from what each migration does to the code from before it. It was not tried on the stack.
    - *No checkpoint document for Phase 3.* Phase 2 had a checkpoint for what the API does and a handoff; no route changed, and the handoff holds the walk-through.
    - *`PHASE_2_HANDOFF.md` got a note at its top* that names the three things it describes that no longer exist, and was otherwise left as written.
    - *The scripts that drove the walk-through and the measurements are not in the repository.* The handoff gives the commands and describes what was measured.
- **Left open.** The Docker stack was not touched, so the upgrade steps of the README were written and not run. No database with data was upgraded by hand: the two migration tests do that, the walk-through started empty. How long migration `006` takes on a large database was not measured.

---

## 5. Not in this phase

- Policies for tables that do not exist yet (webhook tokens, step logs). They come with their tables; the test of R9 makes sure of it.
- Policies of its own for the worker, and anything that limits the role that owns the tables.
- Privileges per column, encryption of stored data, an audit log.
- More than one user in the product: there is still one admin, created by the setup wizard. The tests use two users, as since Phase 2.
- A caller for `sessions_delete_expired` (Phase 6), a password change, and everything else listed for later phases in [system-design.md §11.7](system-design.md#117-endpoints-of-later-phases).
- Rebuilding the Docker stack. It stays a reviewer action, now with migrations `003`–`008` to apply.
