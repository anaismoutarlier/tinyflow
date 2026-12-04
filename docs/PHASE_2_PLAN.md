# Phase 2 — HTTP API: Implementation Plan

**Status (2026-12-04): all nine steps done; the phase waits for its review.** All decisions in [section 2](#2-decisions-needed-before-coding) (A1–A11, P1–P6, and the three cancellation readings) were approved as recommended on 2026-12-01. What each step did, and where it differs from what was planned, is recorded in [section 3](#3-steps). **On 2026-12-04 a step was added:** after a review of what protects the database ([system-design.md §12.1](system-design.md#121-database-access)), access hardening became step 8, and the proof and the documents moved from step 8 to step 9. The result of the phase is described in [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md); what to review is in [PHASE_2_HANDOFF.md](PHASE_2_HANDOFF.md).

**Scope:** [spec.md §8](spec.md#http-api) (endpoint list) and [system-design.md §11](system-design.md#11-api-surface) (behavior, conventions, data model). This document adds what those two leave open: the order of work, what each step touches, how it is tested, and the choices that only became visible when reading the code.

**Done when** ([spec.md §14](spec.md#14-roadmap)): with nothing but `curl` and a session cookie, a user can create a workflow, save and validate a draft, publish it, start it, and read what every step did. A draft with structural errors can be neither published nor run, and the response says why. Since 2026-12-04 also: the API and the worker do this with database roles that cannot change the schema (step 8).

---

## 1. Where the code stands

Read on 2026-12-01 at `6bdbb8b`, working tree clean.

| Area                                  | Today                                                                                                                                                                         | Consequence for Phase 2                                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/main.ts`                | Auth router, `/health`, four stub routes returning placeholder data. `createApp` takes a `Pool` and a session store.                                                          | Stubs are replaced. `createApp` also needs a `DatabaseClient` and a node registry.                                              |
| Body parsing                          | `express.json()` with its default limit (100 KB). The central error handler answers every error with `500`.                                                                   | **Malformed JSON is answered with `500` today.** Parser errors need their own mapping (`400`, `413`), and the limit must rise to 1 MB. |
| Unknown routes                        | Express's default HTML `404`.                                                                                                                                                 | A JSON `404` in the common error format.                                                                                        |
| `DatabaseClient`                      | Queue and step state machine only: `createRun`, `claimJob`, `beginAttempt`, `loadStepContext`, `completeStep`, `failStep`. Nothing reads or writes workflows.                 | Every workflow, draft, version, and run query is new.                                                                           |
| `loadStepContext`                     | Inner join `runs → workflow_versions`.                                                                                                                                        | Must read the definition from a version **or** a draft snapshot.                                                                |
| `runs.cancellation_requested_at`      | Exists; nothing reads it.                                                                                                                                                     | `beginAttempt`, `completeStep`, `failStep` must honor it.                                                                       |
| `trigger_deliveries`                  | Exists with `UNIQUE (workflow_id, source, delivery_id)`; unused.                                                                                                              | Ready for `Idempotency-Key`; the key is therefore unique per workflow.                                                          |
| `GraphPlanner.planNext`               | Several edges may leave the selected port, so a run can fan out.                                                                                                              | A run can finish with **more than one End step**. "The output of the End step" (§11.4) is not always one value (decision P3).   |
| Node config schemas                   | Zod with `.strict()` and `superRefine`; the JSON-value schema is `z.unknown()` with a refinement.                                                                             | Generated JSON Schema will be loose in places (`{}` for any JSON value). Acceptable for a hint (A9).                            |
| Timestamps                            | PostgreSQL stores microseconds; `pg` returns `Date` (milliseconds).                                                                                                           | A pagination cursor built from a `Date` would skip or repeat rows. The cursor must carry the timestamp as text from SQL.        |
| `apps/api/src/__tests__/auth.test.ts`           | Uses a fake `query` function and `GET /api/workflows` as "some protected route". Two assertions compare error bodies with `toEqual({ error: … })`.                            | The tests need a protected route that works without a database, and adding `code` to those responses changes two assertions (P2). |
| Existing callers of `createRun`       | `queries.test.ts`, `worker.integration.test.ts` pass `{ workflowVersionId, triggerNodeId, triggerPayload }`.                                                                  | The low-level signature stays; `workflow_id` is derived from the version in SQL.                                                |
| Code style                            | `.prettierrc` (tabs, double quotes) since D12; `apps/api` and parts of `packages/database` and `packages/engine` still use two spaces and single quotes.                     | New files follow `.prettierrc`. Existing files keep their style where only a few lines change.                                  |

Still open from Phase 1 and not blocking: the review of the judgment calls in [PHASE_1_NODE_HARDENING.md §4](PHASE_1_NODE_HARDENING.md#4-implementation-notes), and the Docker verification. The Docker stack that has been running since November still has the old images and no migration 003; it will also need migration 004. It is not touched during this work.

---

## 2. Decisions needed before coding

### 2.1 A1–A11 from the system design

Listed in [system-design.md §11.8](system-design.md#118-decisions) with alternatives. The plan below assumes the recommendation in every row. A1 (the API is Phase 2) is already reflected in the committed roadmap.

| #   | Recommendation in one line                                                             |
| --- | -------------------------------------------------------------------------------------- |
| A1  | The API is Phase 2.                                                                    |
| A2  | A test run executes a copy of the draft stored in `draft_snapshots`.                   |
| A3  | A manual start requires a `manualTrigger`; a test run may stand in for any trigger.    |
| A4  | A draft save checks shape only; a stale revision is refused with `409`.                |
| A5  | Archive through `PATCH`; no hard delete.                                               |
| A6  | Cancellation endpoint and worker support together in Phase 2.                          |
| A7  | Rerun in Phase 2; retry step in Phase 4.                                               |
| A8  | Errors are `{ error, code, details? }`; `404` for other users' resources; `422` for a structurally invalid draft. |
| A9  | Config schemas as JSON Schema via `zod-to-json-schema` (new dependency, changes `pnpm-lock.yaml`). |
| A10 | Two validate routes: the saved draft, and a definition in the body.                    |
| A11 | `Idempotency-Key` on run starts, stored in `trigger_deliveries`.                       |

### 2.2 New: choices the design does not settle

| #   | Decision                                   | Recommendation                                                                                                                                                                                                                                                                  | Alternative                                                                                                                                               |
| --- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | How route tests reach the database         | Against a real PostgreSQL, through `createTestDatabase` (skipped without `TEST_DATABASE_URL`, like the existing database tests). Handlers are thin and the behavior lives in SQL, so a fake would test the fake. Routes that need no database (auth gate, body parsing, error format, node catalog, stateless validate) run everywhere. | An in-memory fake behind an `ApiStore` interface, as the worker has. All route tests run without a database, at the cost of a second implementation that can drift from the SQL. |
| P2  | `code` on the responses that already exist | Add it everywhere: `UNAUTHENTICATED`, `INVALID_CREDENTIALS`, `VALIDATION_FAILED`, `INTERNAL_ERROR`. `error` keeps its current text. Two `toEqual` assertions in `auth.test.ts` gain the `code` key.                                                                             | Leave `/auth/*` and the `500` response as they are; only new routes carry `code`. Clients then need two ways to read an error.                            |
| P3  | The final output of a run                  | `outputs: [{ nodeId, nodeName, output }]`, one entry per End step that succeeded. A run that fans out can reach several End nodes.                                                                                                                                              | A single `output`, filled only when exactly one End step ran, otherwise `null`.                                                                           |
| P4  | What can be rerun                          | Only a finished run (`409 RUN_NOT_FINISHED` otherwise). `"same"` on a test run reuses its snapshot and is again a test run. `"latest"` always means the latest published version (`409 NOT_PUBLISHED` if there is none). An archived workflow refuses reruns.                   | Allow rerunning a run that is still active; or refuse to rerun test runs at all.                                                                          |
| P5  | A repeated `Idempotency-Key`               | Applies to manual start, test run, and rerun. The repeat answers `200` with the first run's ID and its current status, not `202`. Keys are at most 255 characters, unique per workflow, and never expire. A repeat with a different body is not detected; that is documented.  | Answer the repeat with `202` like the original; or compare a hash of the body and refuse a mismatch with `422`.                                           |
| P6  | Statuses the design names without a number | `415 UNSUPPORTED_MEDIA_TYPE` for a mutating request with a body that is not `application/json`; `400 MALFORMED_JSON` for a body that does not parse; `404 NOT_FOUND` as JSON for unknown routes. A `POST` without a body (cancel, publish) needs no content type.              | `400` for all three.                                                                                                                                      |

How I read the cancellation rules of §11.4 in the three cases it does not spell out (these are stated here so they can be corrected before step 7, and are repeated at that check-in):

- **A job is claimed but its attempt has not begun** when the cancel arrives: `beginAttempt` refuses to start it, the step becomes `skipped`, and the run becomes `canceled`.
- **A step is waiting for a retry:** its job is removed and the step becomes `failed_terminal`, since it did run and fail.
- **A step that was in flight fails after the cancel:** the step records its real error as `failed_terminal`; the run becomes `canceled`, not `failed`, because cancellation was requested first.

---

## 3. Steps

Every step is test-first: the failing tests are written before the code. Every step ends with `pnpm typecheck`, the full `pnpm test` against a throwaway PostgreSQL (`tinyflow-test-pg` on port 55432, started for the step and stopped afterwards), and a check-in.

**Check-ins.** After each step I stop and report: what was built and why it was built that way, what the tests show (with numbers), every judgment call made during the step, and what comes next. I continue when you say so. Nothing is staged or committed by me; each check-in is a natural commit point.

### Step 1 — Migration 004 and the queries that must keep working

**Why first:** every later step depends on the new columns, and this is the only step that changes existing data and existing queries. Doing it alone shows that Phase 1 still works on the new schema before anything is built on it.

- `packages/database/migrations/004_http_api.sql`, as listed in [§11.6](system-design.md#116-what-phase-2-needs-from-the-data-model):
    - `workflow_drafts.revision`, `workflows.archived_at`, table `draft_snapshots`.
    - `runs.draft_snapshot_id`; `runs.workflow_version_id` nullable; a check that exactly one of the two is set.
    - `runs.workflow_id`, filled from the version for existing rows, then `NOT NULL`.
    - `runs.rerun_of_run_id`.
    - Indexes `runs (workflow_id, created_at DESC, id)` and `workflows (owner_id, created_at DESC, id)`.
    - A draft row for every workflow that has none (copied from its latest version, otherwise empty), so that "every workflow has a draft" holds from here on.
- `schema.ts` types for the new columns and table.
- `createRun` derives `workflow_id` from the version. `loadStepContext` reads the definition from the version or the snapshot.
- Tests: migration applies to a database that already holds Phase 1 rows and fills `workflow_id`; the check constraint refuses a run with both or neither reference; a run on a snapshot loads its definition; all 741 existing tests still pass.

**Done 2026-12-01.** 762 tests pass with a database (741 existing + 21 new); 688 pass and 74 are skipped without one. `pnpm typecheck` is clean. Added beyond the list above, each with a test:

- Two composite foreign keys (`runs_version_same_workflow`, `runs_snapshot_same_workflow`) so that `runs.workflow_id` cannot name a different workflow than the run's version or snapshot belongs to.
- `created_at` is `NOT NULL` on `workflows` and `runs` (rows without one are dated from `updated_at` / `started_at`), because lists are paged by `(created_at, id)`.
- The two new indexes order `id DESC` as well, to match the page order exactly; `idx_workflows_owner_id` is dropped because the new index covers it.
- `rerun_of_run_id` is `ON DELETE SET NULL`.
- `createRun` fails with "Workflow version … not found" instead of a foreign-key error.
- `seedWorkflowVersion` (test helper) also writes the draft row; `createTestDatabase` accepts a `migrationsDir`, which is how the migration test builds a Phase 1 database first.

### Step 2 — API foundations, node catalog, stateless validation

**Why second:** it fixes the conventions (§11.2) once, in code every later route uses, and it produces the first two real endpoints without needing any new query.

- `apps/api/src/errors.ts`: an `ApiError` (status, code, message, details), `sendError`, and the central handler. Body-parser errors map to `400 MALFORMED_JSON` and `413 PAYLOAD_TOO_LARGE`; a `ZodError` maps to `400 VALIDATION_FAILED` with the issues in `details`; anything else stays a generic `500` with nothing leaked.
- `apps/api/src/http.ts`: JSON body limit of 1 MB, content-type check for mutating routes, UUID path parameters (a non-UUID is a `404`), an async handler wrapper, and the JSON `404` fallback.
- `createApp` takes `{ db, sessions, store, registry }`. `main.ts` builds the `DatabaseClient` and the registry with `registerBuiltinNodes`. All of `/api` sits behind `requireAuth` once, instead of per route.
- `packages/schemas/src/api.ts`: request and response schemas, added to as each step needs them.
- `category` on `NodeDefinition` (`trigger`, `transform`, `control`, `utility`) and on the five nodes.
- `GET /api/node-types` (§11.5) with `zod-to-json-schema`.
- `POST /api/workflows/validate` (§11.3): shape errors are a `400`; structural errors are data in a `200`.
- P2 applied to the existing responses, if approved.
- Tests (no database needed): error format for every status above, oversized and malformed bodies, wrong content type, unknown route, both endpoints with and without a session, one catalog entry per registered node and none for unimplemented kinds, every validator code reachable through the validate route.

**Done 2026-12-02.** 870 tests pass with a database (762 existing + 108 new); 796 pass and 74 are skipped without one. `pnpm typecheck` is clean. The four stub routes in `main.ts` are gone. Where the result differs from the list above:

- Two defects in the Phase 1 validator, found by the route tests and fixed in `packages/engine`:
    - An edge whose source node does not exist made `validate` (and `topologicalSort`) throw instead of reporting `INVALID_EDGE_SOURCE`. Through the route that was a `500`.
    - Validation time grew with the cube of the chain length (`GraphPlanner.ancestors` scanned all edges at every node it visited, once per node): 0.9 s for a chain of 800 nodes and eight times more for every doubling, on the API's only thread, where a 1 MB body holds a chain of more than 3,000. The planner now indexes the edges once per walk, and the validator walks only for a node that refers to another one. 3,000 nodes take about 30 ms.
- Only `parseBody` (in `http.ts`) turns a Zod error into `400 VALIDATION_FAILED`. The central handler does not: a `ZodError` raised anywhere else (stored data that no longer matches its schema) is not the caller's mistake and stays a `500`. `details` holds `{ path, message }` per issue, at most 100.
- `createApp` takes `{ db, sessions, registry, secureCookies }`. `store` (the `DatabaseClient`) is added in step 3, with the first route that uses it.
- Order under `/api`: session check, then content type, then body parsing. A caller without a session gets `401` for every path, known or not, and its body is not read.
- The content-type rule and a JSON body parser also cover `/auth/*`; bodies there are limited to 10 KiB (before: Express's default of 100 KB).
- Request body schemas are strict: an unknown top-level key is a `400`.
- `configSchema` in the catalog is generated without `$ref` and without the `$schema` key, as in the example in §11.5.
- `ApiErrorCodeSchema` lists the codes in use (eight so far) and types `ApiError.code`; it grows with the routes.

### Step 3 — Workflows and drafts

- `DatabaseClient`: `createWorkflow`, `listWorkflows`, `getWorkflow`, `updateWorkflow`, `getDraft`, `saveDraft`. Each takes the owner's ID; there is no unscoped variant.
- Routes: `GET` and `POST /api/workflows`, `GET` and `PATCH /api/workflows/:id`, `GET` and `PUT /api/workflows/:id/draft`.
- Behavior worth naming:
    - The server writes the workflow ID into `definition.id` on create (import and duplication), and refuses a draft save whose `definition.id` differs from the URL.
    - `saveDraft` is `UPDATE … WHERE revision = $given`; no row means `409 DRAFT_CONFLICT` with the current revision in `details`.
    - Names are trimmed, 1 to 255 characters, and need not be unique.
    - An archived workflow can be read; saves answer `409 WORKFLOW_ARCHIVED`.
    - Keyset pagination with an opaque cursor that carries the timestamp as text (see section 1). The same helper serves the run list in step 6.
- Tests: queries against PostgreSQL; routes with and without a session; another user's workflow answered exactly like a missing one, on every route; stale revision; two concurrent saves of the same revision (exactly one wins); pagination that stays stable while rows are inserted; an unfinished graph can be saved.

**Done 2026-12-03.** 1,122 tests pass with a database (870 existing + 252 new: 39 schema, 42 database, 171 API); 952 pass and 170 are skipped without one. `pnpm typecheck` is clean. The nine points this step needed a decision on (eight from the handoff, plus what happens to unknown keys inside a definition) were approved on 2026-12-02 as suggested; they are listed in [PHASE_2_HANDOFF.md §5](PHASE_2_HANDOFF.md#step-3--workflows-and-drafts). Where the result differs from the list above, and the choices the approved decisions did not settle:

- **Save.** `saveDraft` runs in a transaction: it locks the workflow row `FOR SHARE`, then does the conditional update, then reads the current revision in a new statement. The lock is what lets it tell "archived" from "stale revision" without a window in which the answer can change; saves do not block each other on it. An archived workflow answers `409 WORKFLOW_ARCHIVED` whatever the revision. A revision ahead of the draft is a `409 DRAFT_CONFLICT` like a stale one.
- **`id` and `version` of a stored draft are written in SQL** (`definition || jsonb_build_object('id', <workflow id>, 'version', 0)`), in `createWorkflow` and `saveDraft`, in addition to the route's `400` for a differing ID. The ID comparison in the route ignores case.
- **On create, `definition.id` must still be a UUID** (the schema is unchanged); its value is not used.
- **`updatedAt` of a workflow** is the last rename, archive, or restore. A draft save sets only the draft's `updatedAt`: touching the workflow row would need it exclusively and make concurrent saves wait on each other. Archiving an archived workflow keeps the first `archivedAt`.
- **`?archived=true` lists only the archived workflows**; without it, or with `archived=false`, only the others. The design sentence ("Archived workflows only with `?archived=true`") can also be read as "includes them"; that reading is one condition in `listWorkflows`.
- **Response fields beyond the design's list:** metadata also has `id`, `createdAt`, `updatedAt`; a list entry also has `id`, `createdAt`, `archivedAt`, and `lastRun` is `{ id, status, mode, createdAt }`; a save answers `{ revision, updatedAt }`. The run modes are named `published` and `test` (`RunModeSchema`), for steps 5 and 6 to reuse.
- **Query strings are strict**, like bodies: an unknown parameter, a parameter given twice, `limit` that is not digits or not 1 to 200, and `archived` other than `true` or `false` are a `400` with the message "Query string is not valid" (`parseQuery` in `http.ts`).
- **The cursor** (`pagination.ts`) is base64url of `[createdAt, id]`, with `createdAt` in one fixed UTC text format with six fraction digits, produced in SQL. Decoding accepts only that format with a real calendar date in the years 1000 to 9999, and a UUID. A cursor is a position, not a grant: used by another user it pages through that user's own list.
- **What cannot be stored is refused on the definition as sent** (`assertStorable` in `http.ts`, built on `findJsonProblem`): besides a NUL character and an unpaired surrogate, a `__proto__` key and nesting deeper than 64 levels are a `400`. The check reads the definition as it arrived, not the parsed copy, because the schema drops a `__proto__` key of a node's `config` silently and keeps one deeper inside. `details` holds one issue whose `path` is the body field (`["definition"]` or `["name"]`) and whose message starts with the place inside it (`$.nodes[1].config.text: …`).
- **Name length is counted in UTF-16 units**, so a name of 255 always fits the column; a name made of emoji may hold fewer than 255 characters.
- **`GET …/draft` returns the definition as stored**, without parsing it again.
- **On `PATCH` and `PUT`, the body is checked before the workflow is looked up**, so a bad body is a `400` whether or not the workflow exists. Missing and foreign workflows still get identical answers.
- **`createApp` takes `{ db, store, sessions, registry, secureCookies }`** from this step on. Test helpers added: `makeDatabaseTestApp` (two signed-in users on a real database) in `apps/api/src/__tests__/test-helpers.ts`, `seedUser` in `@tinyflow/database/testing`.
- **Not test-first in one place:** the schema tests in `packages/schemas/src/__tests__/api.test.ts` were written before the schemas but first run after them. The database, plumbing, and route tests were each run failing before their code existed.

### Step 4 — Validating the saved draft, publishing, versions

- `DatabaseClient`: `publishDraft`, `listVersions`, `getVersion`. `publishDraft` locks the workflow row, reads the draft, and calls a function passed in by the route to validate it, so the database package still does not depend on the engine.
- Routes: `POST /api/workflows/:id/draft/validate`, `POST /api/workflows/:id/publish`, `GET /api/workflows/:id/versions`, `GET /api/workflows/:id/versions/:version`.
- The stored version carries its own number in `definition.version`.
- Tests: an invalid draft is refused with `422` and the same error list the validate route returns; `revision` mismatch is a `409`; two publishes at the same moment produce versions `n` and `n + 1`, never a duplicate or an error; a published version does not change when the draft is saved again; archived workflow refuses.

**Done 2026-12-03.** 1,305 tests pass with a database (1,122 existing + 183 new: 28 schema, 39 database, 116 API); 1,039 pass and 266 are skipped without one. `pnpm typecheck` is clean. The eight points this step needed a decision on were approved on 2026-12-03 as suggested; they are listed in [PHASE_2_HANDOFF.md §5](PHASE_2_HANDOFF.md#step-4--validating-the-saved-draft-publishing-versions). Where the result differs from the list above, and the choices the approved decisions did not settle:

- **The lock of a publish is `FOR NO KEY UPDATE`**, not the `FOR UPDATE` the design names. It makes a publish and a save, an archive, or another publish wait for each other, and leaves inserts that reference the workflow (`draft_snapshots`, `runs`) alone, so starting a run in step 5 does not wait for a publish.
- **`publishedAt` is `clock_timestamp()` read under the lock**, not the column default (the start of the transaction). Version `n + 1` is therefore never dated before version `n`.
- **Validation runs inside the transaction, while the lock is held.** The validator is synchronous and gets the definition read in that transaction; the version is then copied from the draft row in SQL (`definition_json || jsonb_build_object('version', n)`), so what was validated is what is stored. If the validator throws, nothing is stored and the lock is released.
- **`publishDraft` reports a status**, like `saveDraft`: `published`, `not_found`, `archived`, `conflict` (with the current revision), `invalid` (with the validator's list). It is generic over the type of the validator's problems and knows nothing about them. A stale revision is answered without calling the validator.
- **A revision ahead of the draft is a `409 DRAFT_CONFLICT`** like a stale one, as on a save.
- **The version list has a cursor of its own form** (`pagination.ts`): base64url of `[version]`, the number of the last version of the page. A workflow-list cursor is refused by the version list and the other way round (`400`). `versionPageQuery` is the counterpart of `pageQuery`; the query string is strict, so `?archived=` is a `400` here.
- **One response shape, `{ version, publishedAt }`** (`VersionSummarySchema`), is both an entry of the version list and the answer of a publish. `GET …/versions/:version` adds `definition`, returned as stored, without parsing it again (as `GET …/draft` does).
- **`listVersions` answers in one statement** whether the workflow exists for this user (`null` if not) and what the page is. **`getVersion` returns `null`** for a missing version and for a missing workflow alike; the route then asks `getWorkflow` to choose between "Version not found" and "Workflow not found". That second query runs only on the way to a `404`.
- **A version without `published_at`** (the column is nullable) is dated from the creation of its workflow.
- **`:version` in the path** counts as a number only as digits without a leading zero, up to 2,147,483,647. `0`, `01`, `1.0`, `1e0`, `+1`, `latest`, and `2147483648` are a `404` "Version not found" for the owner and "Workflow not found" for anyone else.
- **The body is checked before the workflow is looked up**, as in step 3: a bad body or query string is a `400` whether or not the workflow exists. `EmptyRequestSchema` (`{}`, strict) is the body of the validate route.
- **`Location` repeats the workflow ID as it was written in the URL** (upper case stays upper case).
- **A stored draft that does not parse** is a `500 INTERNAL_ERROR`, logged once, on validate and on publish; a publish stores nothing in that case.
- **Error codes:** `WORKFLOW_INVALID` is the eleventh. `MAX_REVISION` in `packages/schemas/src/api.ts` is now `MAX_INTEGER`, because it bounds version numbers too (`VersionNumberSchema`).
- **Tests are in files of their own:** `apps/api/src/__tests__/versions.test.ts` and `packages/database/src/__tests__/versions.test.ts`. The `publish` helpers of the step 3 tests still insert a version row directly and were left as they are.
- **Test-first, with one remark:** every new test file was run before its code existed. 9 of the 116 new API tests passed in that run already, because the session check, the content-type check, and the `404` for an unknown path answer before a route is reached (session required and a non-UUID ID on the four routes, and the `415` of a publish).

### Step 5 — Starting runs

- `DatabaseClient`: `startRun` (published version), `createTestRun` (snapshot), `rerunRun`. Each is one transaction that checks ownership and archive state, optionally records the idempotency key, and inserts run, trigger step, and job. They share the insert with the existing `createRun`.
- Routes: `POST /api/workflows/:id/runs`, `POST /api/workflows/:id/draft/runs`, `POST /api/runs/:runId/rerun`.
- Payloads are checked with `findJsonProblem` at 256 KiB before anything is stored.
- Tests: `NOT_PUBLISHED`, `TRIGGER_NOT_MANUAL`, `WORKFLOW_ARCHIVED`; a named version; an invalid draft cannot be test-run; the snapshot is unaffected by a later draft save; the same idempotency key twice, in sequence and concurrently, creates one run; a rerun links to the original and leaves it untouched; an oversized payload and a payload with a `__proto__` key are refused. One test per start route runs a real worker to the end, so "the API created something a worker can execute" is proven here and not only in the proof step (now step 9).

**Done 2026-12-03.** 1,586 tests pass with a database (1,305 existing + 281 new: 44 schema, 6 engine, 87 database, 144 API); 1,151 pass and 435 are skipped without one. `pnpm typecheck` is clean. The twelve points this step needed a decision on were approved on 2026-12-03 as suggested; they are listed in [PHASE_2_HANDOFF.md §5](PHASE_2_HANDOFF.md#step-5--starting-runs), and the behavior is described in [system-design.md §11.4](system-design.md#114-runs). Where the result differs from the list above, and the choices the approved decisions did not settle:

- **All three starts lock the workflow row `FOR SHARE`** (decision 8). A start now waits for a publish in flight, which the step 4 note above and §11.3 said it would not; §11.3 is corrected. A start that waited runs the version that publish created, because the version is read after the lock is held.
- **The start methods report a status**, like `saveDraft` and `publishDraft`: `started` and `repeated` (both with the run's ID, status, and mode), `not_found`, `archived`, and per method `not_published`, `version_not_found`, `trigger_refused`, `conflict`, `invalid`, `not_finished`.
- **The database package gets the trigger node from a function the route passes in** (`findTrigger`), as it gets the validator. For a manual start the function returns `null` for a trigger that is not a `manualTrigger`, and the method answers `trigger_refused`. The functions run inside the transaction.
- **`findTriggerNodes` is new in `packages/engine`** and is what `GraphValidator` now uses in its trigger check and in `topologicalSort`, so the list of trigger kinds exists once instead of a third time in the API.
- **The idempotency key is inserted last**, after every check and before the snapshot and the run. A start that is refused therefore leaves no key. A second start with the same key at the same moment waits at that insert and then answers with the first one's run. A key row without a run is an error that is thrown, not a state that is handled.
- **A repeated key does not compare bodies.** The second request gets the first run back whatever its own payload, version, or route was (P5).
- **A rerun copies the payload in SQL** from the run it repeats, and the trigger step's input is copied in SQL from the new run; the payload does not pass through the API and is not checked again. `createRun` uses the same insert and keeps its signature.
- **A rerun reads its run after it holds the workflow lock** and does not lock the run. A run that finished while the rerun waited counts as finished.
- **A named version on a workflow that was never published** is `NOT_PUBLISHED`, not "Version not found".
- **Within the request checks the order is body, payload (`400` before `413`), key.** An ID that is not a UUID is a `404` before any of them, from the param handler, as on every existing route.
- **Messages and paths that were not decided:** the `413` says "Payload is larger than 262144 bytes"; a bad key is "Idempotency-Key header is not valid" with `details: [{ path: ["Idempotency-Key"], message }]`; the three starts share one `WORKFLOW_ARCHIVED` message ("Restore it to start a run"); `RUN_NOT_FINISHED` has no `details`.
- **The rerun route has a router of its own** (`apps/api/src/runs.ts`, where the routes of steps 6 and 7 go), with a param handler that answers a non-UUID `:runId` with "Run not found". What the three starts share is in `apps/api/src/runStarts.ts`.
- **Wiring for the tests with a real worker** (decision of 2026-12-03): `@tinyflow/worker` exports `./src/worker.ts` and is a dev dependency of `apps/api` (`pnpm-lock.yaml` gains three lines); `tsconfig.base.json` has a path for it and `apps/api/tsconfig.json` a reference to `../worker`, which needs `composite` in `apps/worker/tsconfig.json`.
- **`TRIGGER_NOT_MANUAL` is tested with a version changed directly in the database.** No other trigger kind is registered yet, so the API cannot publish such a version.
- **Error codes:** `NOT_PUBLISHED`, `TRIGGER_NOT_MANUAL`, and `RUN_NOT_FINISHED` make fourteen.
- **Test-first:** every new test file was run before its code existed. Already passing in that run: 1 of the 87 database tests (the existing `createRun` still works), 1 of the 6 engine tests, and 10 of the 144 API tests, which are answered before a route is reached (session required, an ID that is not a UUID, and the `415` on each of the three routes, and the `413` of a body over 1 MB).

### Step 6 — Run inspection

- `DatabaseClient`: `listRuns`, `getRun`, `listSteps`, `getStep`.
- Routes: `GET /api/runs`, `GET /api/runs/:runId`, `GET /api/runs/:runId/steps`, `GET /api/runs/:runId/steps/:stepId`.
- `mode` is computed from which reference the run has. The failed step of a run comes with its node, error code, and sanitized error.
- Tests: every filter and their combinations; pagination; a run of another user is a `404` on all four routes; a step ID from a different run is a `404`; attempts are listed in order with their error codes (using a run that was retried); skipped steps of an untaken branch are present.

**Done 2026-12-03.** 1,794 tests pass with a database (1,586 existing + 208 new: 6 schema, 101 database, 101 API); 1,207 pass and 587 are skipped without one. `pnpm typecheck` is clean. Which step is "the step that failed" and the nine further points this step needed a decision on were approved on 2026-12-03 as suggested; they are listed in [PHASE_2_HANDOFF.md §5](PHASE_2_HANDOFF.md#step-6--run-inspection), and the behavior is described in [system-design.md §11.4](system-design.md#114-runs). Where the result differs from the list above, and the choices the approved decisions did not settle:

- **The step list is not paged** (decision 6): `{ steps }` without `nextCursor`, the one exception to the collection rule of §11.2. Any query parameter on it is a `400`, checked before the run is looked up, with the schema of an empty body (`EmptyRequestSchema`).
- **`outputs` is a list, not one output** (P3, decision 3): one entry per End step that succeeded, in step order, also while the run is running and after it failed. Which kind is an End node is the text `"end"` in the database package (`END_NODE_KIND`), which does not depend on the engine.
- **Node names and kinds are read in SQL from the stored definition** (decision 4), not through `WorkflowDefinitionSchema`, so a run whose definition does not parse can still be read. A node that cannot be found gives `null` for both. `nodeKind` is therefore typed as text, not as one of the known kinds, and `nodeId` as text, not as a UUID. If a stored definition holds two nodes with one ID, the first one names the step.
- **Each of the four methods is one statement**; `listSteps` and `getStep` share theirs (`readSteps`). The owner check, the node lookup, and the rows come from the same snapshot of the database, so a run cannot be read half before and half after a step finished.
- **`getStep` answers `null` for a missing step and a missing run alike.** The route then asks `getRun` which of the two it was, so only the owner of the run is told "Step not found". That is a second query on the `404` path only.
- **An attempt carries `status`** (decision 5), one of `pending`, `running`, `succeeded`, `failed_retryable`, `failed_terminal`. `pending` is the column's default; the worker never writes it, and the schema allows it so that such a row can be read. `startedAt` of an attempt is never `null`: the column is nullable, the worker always sets it, and a row without it is dated from the creation of the attempt, the step, or the run.
- **The response schema of an attempt is `StepAttemptSummarySchema`.** `StepAttemptSchema` already exists in `packages/schemas/src/execution.ts` with the shape of the database row.
- **Times in the query string** are checked with Zod's `datetime({ offset: true })` and then read with `new Date`. That refuses a date without a time, a time without a zone, and a date that does not exist (`2026-02-30`), and accepts the years 0000 to 9999. A `+` that is not written `%2B` arrives as a space and is a `400`; the message says so ("in a URL, + is written %2B").
- **A `workflowId` the caller has no workflow for is an empty page**, not a `404` (decision 2). One that is not a UUID is a `400`, because it is a query parameter and not part of the path.
- **The run detail and the step detail do not look at the query string**, as `GET /api/workflows/:id` does not. Only the two lists refuse an unknown parameter.
- **A payload stored as SQL `NULL` and one stored as JSON `null` both read as `null`.** The API stores only the first.
- **`failedStep` is found in SQL** in the order the handoff describes: the step whose last attempt is `failed_terminal`, finished at the run's `finished_at`, and is not `ATTEMPT_ABANDONED`; then the fallbacks for rows the worker did not write. A run that failed while another step waited for a retry, and one that failed while another step's attempt was abandoned, are both tested with the two steps created in either order.
- **`finishedAt` of a step is its `updated_at`** once the status is final, and `startedAt` the start of its first attempt (decision 5). A skipped step has a `finishedAt` and no `startedAt`. Steps that were created in one statement have the same `createdAt`; among them the order is by ID, which is stable and not meaningful.
- **No index for the run list across workflows** (decision 8). Measured on 200,000 runs of two owners with 40 workflows each: the first page of an owner's runs took about 20 ms (the owner's runs are read and sorted), the first page of one workflow 0.2 ms (`idx_runs_workflow_created`). The limit is recorded in §11.4.
- **No `Location` header on a start** (decision 9). The stale remark in `apps/api/src/__tests__/runStarts.test.ts` that the run route does not exist yet was reworded; no test changed.
- **The definition a test run executed still cannot be read through a route.** Noted in §11.7 for Phase 5.
- **No new error code:** every refusal of the four routes is a `400`, `401`, or `404` that existed.
- **Tests run real workers** for a successful run, a run with a skipped branch, a run that failed, and a step that was retried, and read the result through the routes. The test of the unpaged step list adds 300 step rows to a run directly.
- **Test-first:** every new test file was run before its code existed. All 6 schema tests and all 101 database tests failed in that run. Of the 101 API tests, 4 passed already: the session check on each of the four routes, which answers before a route is reached.

### Step 7 — Cancellation

**Why last among the features:** it is the only step that changes the execution state machine from Phase 1, and the inspection routes from step 6 are what make its effect visible.

- `DatabaseClient.cancelRun`, and the changes to `beginAttempt`, `completeStep`, `failStep` described in [§11.4](system-design.md#114-runs) and in section 2.2 above. Lock order stays run, then job.
- Route: `POST /api/runs/:runId/cancel` (`200`, `202`, or `409 RUN_FINISHED`).
- Tests, at the database level and with real workers: cancel a queued run; cancel between two steps; cancel while a step executes (the step's result is kept, nothing downstream starts, the run ends `canceled`); cancel while a step waits for a retry; a step that fails after the cancel is not retried; cancel twice; cancel a finished run; and the Phase 1 durability tests unchanged and green.

**Done 2026-12-04.** 1,867 tests pass with a database (1,794 existing + 73 new: 2 schema, 39 database, 32 API); 1,216 pass and 651 are skipped without one. `pnpm typecheck` is clean. The three readings, the two points confirmed with the go-ahead, and the eight further points this step needed a decision on were approved on 2026-12-04 as suggested; they are listed in [PHASE_2_HANDOFF.md §5](PHASE_2_HANDOFF.md#step-7--cancellation), and the behavior is described in [system-design.md §11.4](system-design.md#114-runs) under "Canceling a run, in detail". Where the result differs from the list above, and the choices the approved decisions did not settle:

- **`lockRun` changed too, and there is one new private method.** `lockRun` returns `cancellation_requested_at` with the status. `stopCanceledRun` closes what nobody is working on (`settleUnfinishedSteps`, unchanged) and marks the run `canceled` if no job of it is left. It is called by `cancelRun` and by `beginAttempt`, `completeStep`, and `failStep` after they removed their job, for a run with a cancel requested (`isCanceling`: a request time and a status that is not final).
- **"No job is left" is how the run is found to be over.** One guarded `UPDATE` asks it, under the run lock. After the settling, every unfinished step has a job with a live lease, and a run with a cancel requested gets no new jobs.
- **`cancelRun` reports its outcome as a status,** like the other methods: `accepted` with the run as the list shows it, `not_found`, or `finished` with the status (`succeeded` or `failed`). The route turns `accepted` into `200` or `202` by looking at the run's status. The run is read back in the transaction that canceled it, with the columns of the list (`RUN_RECORD_COLUMNS`), so the body of a cancel equals the list entry and the head of the detail; a test compares the three.
- **The message of the `409`** is "Run has already succeeded and cannot be canceled" (or "failed"). `RUN_FINISHED` is the fifteenth error code.
- **The order of the checks.** An ID that is not a UUID is a `404` from the router's param handler before the body is looked at, as on a rerun. For a UUID, the body is checked before the run is looked up: a body with a key is a `400` also for a run that does not exist, belongs to someone else, or has succeeded.
- **A failed run with a branch still executing is refused** with `409 RUN_FINISHED`, like any failed run. The branch is settled by its worker, as before this step.
- **Every write of a worker on a run with a cancel requested settles again,** not only the cancel. A sibling branch whose lease ended in the meantime is closed by the worker that finishes next, and the run is `canceled` then, without a second request.
- **A stale job of a step that already finished** (the `stepFinished` case of `beginAttempt`) goes the same way when a cancel is requested: the job is removed and the run is checked for being over.
- **A run that is `canceled` without a request time on record** is a state no code produces. `cancelRun` accepts it (`200`), reports `cancellationRequestedAt: null`, and writes nothing: no time is invented.
- **`waiting` is treated like `running`.** No code sets it yet.
- **Times.** A cancel that takes effect at once has `finishedAt` equal to `cancellationRequestedAt` (one transaction, one clock reading). After a `202`, `finishedAt` is the time of the worker's write that removed the last job.
- **A queued run whose trigger job was claimed but not begun** stays `queued` after the `202` and goes to `canceled` without ever being `running`; `startedAt` stays `null`.
- **`getRun` names its columns itself** and needed `cancellation_requested_at` added in a second place. The first run of the tests after the implementation showed it (two failures: the detail lacked the field).
- **The worker's behavior is unchanged.** One comment in `apps/worker/src/worker.ts` was reworded (a `null` from `beginAttempt` can now also mean a cancel was requested). `apps/worker/src/__tests__/worker.test.ts`, `worker.integration.test.ts`, and `packages/database/src/__tests__/queries.test.ts` were not touched and pass.
- **Changed existing tests:** three whole-run comparisons of step 6 gained `cancellationRequestedAt: null` (one in `packages/database/src/__tests__/runs.test.ts`, two in `apps/api/src/__tests__/runs.test.ts`), and the run fixture of `packages/schemas/src/__tests__/api.test.ts` gained the field.
- **Tests** are in `packages/database/src/__tests__/cancel.test.ts` and `apps/api/src/__tests__/cancel.test.ts`. The database tests drive the worker's calls by hand (`claimJob`, `beginAttempt`, `completeStep`, `failStep`) to place a cancel at each point, use `expireLease` for a dead worker, and race a cancel against a worker's write in two loops of ten rounds. The API tests run real workers: a node's `execute` is held open while the cancel is sent (`hold`), and a cancel is placed between claim and begin by wrapping `beginAttempt` once.
- **Documents:** the state diagram of [system-design.md §7](system-design.md#run-state-machine) and the one in [spec.md §6](spec.md#run-and-step-state-machines) gained the arrow from `queued` to `canceled`; the success codes of §11.2 name the `202` of a cancel.
- **Test-first:** the tests were run before the code existed. Schema: 4 of 119 failed. Database: all 39 new tests failed, and 1 of the 101 run tests. API: 29 of the 32 new tests failed, and 2 of the 101 run tests; the 3 that passed are answered before the route is reached (no session, a content type that is not JSON, `GET` on the path).

### Step 8 — Access hardening

Added on 2026-12-04. The ten points it needed a decision on are in [PHASE_2_HANDOFF.md](PHASE_2_HANDOFF.md#step-8--access-hardening); all ten were approved as suggested on 2026-12-04.

**Why here:** the review in [system-design.md §12.1](system-design.md#121-database-access) found that the API, the worker, and the migrations share one database role, and that this role is a superuser. Placed before the proof, the walk-through of step 9 and the Phase 2 review cover the hardened setup. The roles are also what Phase 3 (row-level security) builds on: PostgreSQL applies no policy to a superuser or to the owner of a table.

- **Database roles.** The role that owns the tables runs the migrations and nothing else. The API and the worker each connect with a role of their own: rows in the tables it needs can be read and written, the schema cannot be changed, and it is no superuser. Expected to touch a migration `005` for the roles and their grants, the setup wizard, `docker-compose.yml`, `.env.example`, and the two `main.ts` entry points.
- **TLS** for a connection to a database that is not on the local or the compose network, for the API, the worker, and the CLI alike.
- **A limit on failed logins** at `POST /auth/login`, answered with `429` and a new error code.
- **`Secure` session cookies by default,** with an explicit opt-out for `http://localhost`.
- Tests: with the API's role and with the worker's, `CREATE TABLE`, `ALTER TABLE`, and `DROP TABLE` are refused, and the worker's role cannot read `users` or `sessions`; the existing API and worker suites pass when their pools connect with those roles, which shows the grants are enough; the login limit (reached, answered, lifted, and not reachable for someone else's benefit); the cookie flag with and without the opt-out.
- Documents: `README.md` (setup, environment), `.env.example`, and [system-design.md §12.1](system-design.md#121-database-access), which then describes what exists.

`docker-compose.yml` changes in this step. The stack that is running is still not touched; what the change means for an existing installation goes into the reviewer action of the handoff.

**Done 2026-12-04.** 2,006 tests pass with a database (1,867 existing + 139 new: 1 schema, 20 auth, 42 database, 22 CLI, 54 API); 1,308 pass and 698 are skipped without one. `pnpm typecheck` is clean. The behavior is described in [system-design.md §12.1](system-design.md#121-database-access), the startup in `README.md`. Where the result differs from the list above, and the choices the ten approved decisions did not settle:

- **The grants were found as decided, and then checked for being the least.** The existing API suite (733 tests) and worker suite (46) passed under the two roles with the first set of grants. Then each of the 46 table privileges was taken away in turn and both suites were run: every one of the 46 made tests fail. The table is in §12.1; `packages/database/src/__tests__/roles.test.ts` pins it privilege by privilege.
- **Migration `005` also revokes `CREATE` on the schema from `PUBLIC`.** PostgreSQL 15 and later no longer grant it on `public`; an older server or a schema someone opened up would let the two roles create tables. A role is created inside an exception handler, so two migrations running against one server at once (two test files) do not fail on each other.
- **Role names are fixed and belong to the server.** Two installations on one PostgreSQL server share `tinyflow_api` and `tinyflow_worker` and their passwords. Grants are per schema, so their data stays apart.
- **`checkRole` warns about more than a superuser:** also about a role that may create tables in its schema, which is what the owner looks like on a managed database where nobody is a superuser.
- **Under compose the fallback to `DATABASE_URL` does not exist in practice.** Compose gives each service only its own connection string and refuses to start anything while one of the two role passwords is missing from `.env`. An existing installation therefore does not "keep starting" by itself, as decision 4 put it: it needs the two passwords and one run of the setup step first. The fallback serves a process started by hand or by another orchestration.
- **The setup wizard** sets the role passwords after the migrations and before the admin, on every run, so a second run is how a password is changed and how an existing installation gets its logins. A role whose password is not given is skipped with a note and left as it is; that is not an error. Interactively the wizard asks for each password that the environment does not have, once and without a confirmation (a typo shows at the first connection and a second run fixes it); an empty answer skips the role.
- **A role password has at least 8 characters from `A–Z a–z 0–9 - . _ ~`.** Compose puts it into a connection string unchanged, where `@`, `/`, `:`, `%`, `#`, `?` and others would change the string's meaning. A password in the environment that breaks the rule stops the wizard before it connects, also in interactive mode; the message names the variable and never the password.
- **The wizard's offer to save `DATABASE_URL` to `.env` is unchanged** and does not save the two service connection strings. Nothing on the host reads `.env` (the services take their variables from the environment), and compose builds its own strings.
- **The password of a role travels in an `ALTER ROLE` statement.** PostgreSQL has no parameter form for it. A server that logs statements logs the password. The statement is built with `format('%I … %L')` in PostgreSQL, under an advisory lock.
- **`loginLimiter` is a required option of `createApp`,** so no app can be built without one; tests that are not about the limit pass `allowEveryLogin` from the test helpers.
- **How the limit counts.** An attempt is recorded before bcrypt runs and removed, with the address's other rows, when the login succeeds; this is what keeps logins that arrive together under the limit (a test sends eight at once against a limit of three). A refused login is not counted, so the block ends fifteen minutes after the tenth failure. A body that is not a username and a password is a `400` and is not counted. Rows older than the window are deleted on every attempt, for all addresses. One advisory lock serializes all attempts.
- **The `429`** has the message "Too many failed logins from this address. Try again later." and no `details`; the wait is in `Retry-After` only, in whole seconds, at least 1. `RATE_LIMITED` is the sixteenth error code.
- **`TRUST_PROXY`** takes a number of proxies or a comma-separated list of addresses, subnets, and Express's names. `true` is refused at startup, because it would let a client name any address as its own; so are numbers that are no count (`-1`, `1.5`). An address Express cannot read fails at startup in Express. A request without an address counts under `unknown`.
- **`COOKIE_SECURE`** accepts `true`, `false`, and empty; anything else stops the API at startup instead of being read as one or the other. `NODE_ENV` no longer plays a part. `secureCookies` defaults to on in `createApp` and `createAuthRouter` as well, and the API logs a warning at startup while it is off.
- **TLS needed no code.** The check of `pg` 8.23.1 showed that the connection string is enough: `sslmode=verify-full` (and today also `prefer`, `require`, `verify-ca`) gives a checked TLS connection, `no-verify` an unchecked one. `pg` announces that its next major version reads the first three as libpq does, so the documents name `verify-full`. A test pins the readings. No real TLS connection was made.
- **`createTestDatabase`** gives both roles one fixed password (`TEST_ROLE_PASSWORD`) on the test server, since all test databases of a server share the roles. A test that applies only migrations before `005` gets role pools it cannot use, and does not use them.
- **Changed existing tests:** `migration-004.test.ts` (it asserted that `004` is the only pending migration; now that `004` is the first and `005` follows), `schema.test.ts` (the table list gained `login_failures`), `packages/schemas/src/__tests__/api.test.ts` (the code list), the interactive test of `apps/cli/src/__tests__/setup.test.ts` (seven password prompts instead of five), and the suites that now connect as a role: `makeDatabaseTestApp` and `nodeTypes.test.ts` in `apps/api`, the workers in `cancel.test.ts`, `runs.test.ts`, `runStarts.test.ts`, and `apps/worker/src/__tests__/worker.integration.test.ts`. No assertion about behavior changed in them.
- **New tests** are in `packages/database/src/__tests__/roles.test.ts`, `packages/auth/src/__tests__/login-limiter.test.ts`, `apps/api/src/__tests__/config.test.ts` and `login.test.ts` (login, sessions, and the limit on a real database as the API's role), and in the existing `auth.test.ts` and `setup.test.ts`.
- **Checked by hand,** on a database of its own on the throwaway server, with the real processes: the wizard (first run, second run, a refused password), the API as `tinyflow_api` (no warning; login, `/auth/me`, a workflow created; ten `401` and then `429` with `Retry-After: 897`), the API and the worker with only the owner's `DATABASE_URL` (the superuser warning), the worker as `tinyflow_worker` (no warning), and `psql` as each role (`CREATE TABLE` refused; `users` refused for the worker). `curl` 8.21.0 sends a `Secure` cookie back to `http://localhost` and not to `http://127.0.0.1`, which matters for the walk-through of step 9. The compose file was rendered with placeholder values (`docker compose config`); the stack was not started or rebuilt.
- **Not changed, left for step 9:** the README's status table and warning still say that workflows cannot be created through the API.
- **Test-first:** the tests of each part were written and run before its code. For the wizard, 21 of the 30 tests failed in that run: 20 of the 22 new ones and the changed prompt count; the 2 new ones that passed assert that nothing happens without a password.

### Step 9 — Proof and documentation

Step 8 until 2026-12-04, when access hardening was put before it.

- The acceptance walk-through from the roadmap, run for real: API and worker processes started against the throwaway database, each with its own role from step 8, then `curl` only: log in, create, save, validate, publish, start, read the steps; then an invalid draft refused by publish and by test run; then a cancel (decided on 2026-12-04). The commands and their output go into the checkpoint.
- `docs/PHASE_2_CHECKPOINT.md` (what the code does, guarantees and non-guarantees, test counts), `docs/PHASE_2_HANDOFF.md` (what to review, every judgment call, starting points for Phase 3, which is row-level security since 2026-12-04).
- Updates to existing documents: the status note and decision table in `system-design.md` §11, the "no API" statements in `PHASE_1_CHECKPOINT.md` are left as history, `README.md` gains the API walk-through, `architecture-diagram.md` if a connection changed.
- Then the Phase 2 review.

**Done 2026-12-04.** No code and no test changed in this step. At `d4c037c`, the commit of step 8, 2,006 tests pass with a database; 1,308 pass and 698 are skipped without one; `tsc -b` is clean. The walk-through passed and is in [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md#the-walk-through) with its output. The choices made on the way:

- **Where it ran.** In a database of its own (`tinyflow_proof`) on the throwaway server the tests use, dropped afterwards. The wizard ran without prompts, with passwords that existed only there and are printed in the checkpoint. The Docker Compose stack was not used and not touched.
- **How the processes were started.** As `node --import tsx src/main.ts` in each app's folder, which is what the `dev` scripts run, without `pnpm` in between, so that the script could stop each process by its ID. `COOKIE_SECURE=false`, as in the quick start. The `pnpm … dev` commands of the README were not used for the proof.
- **The workflow** has six nodes and a branch (trigger, Set, If / Else, Log, two End nodes), so that the step list shows a skipped step and the run an output.
- **Requests beyond the roadmap's list:** `/health`, a request without a session (`401`), `/auth/me`, the empty draft of a new workflow, one step in detail, the version list after the refused publish, a cancel of the finished run (`409 RUN_FINISHED`), and the run list.
- **The invalid draft** has two errors (a node that is not reachable, a condition that does not parse). Saving it succeeds, as revision 3, because a save checks the shape only (A4); validation, publish, and test run each name both errors.
- **The cancel** is the short form: the worker was stopped, a run started, and the cancel of the `queued` run answered `200`. A `202` (a step executing while the cancel arrives) was not produced with `curl`, since no node runs long enough; `apps/api/src/__tests__/cancel.test.ts` covers it.
- **Which role each process used** was first asked of PostgreSQL after the processes had been stopped, which shows nothing. The two were started once more and the question repeated while they ran (`tinyflow_api` 1 connection, `tinyflow_worker` 2). The checkpoint says so.
- **What the transcript leaves out:** each `curl` also carried `-o`, `-D`, and `-w` to capture body, headers, and status, and the IDs were taken from the responses with Node.js. The bodies were re-indented; nothing else was changed.
- **`PHASE_2_HANDOFF.md` was reorganized** into an end-of-phase document: where the phase stands, what to review, how to run things and repeat the walk-through, starting points for Phase 3, then the findings and approved decisions per step, unchanged and under their old anchors. The judgment calls are not copied there: the Done notes in this section are the one full list, and the handoff has a shortlist that points at them. The reviewer action on the Docker stack moved from step 8 to its section 2.
- **`system-design.md` §11.8** is now called "Decisions" instead of "Open decisions", since none is open; its anchor changed to `#118-decisions`, and the two links to it were updated. The status note of §11 says "implemented, under review".
- **`database-diagram.md` was brought up to migration 005** (`login_failures`, its index, a note on the roles). That belonged to step 8 and was missed there.
- **`spec.md`:** three sentences that described the API as planned were corrected, and the Phase 2 entry of the roadmap gained a status line.
- **`architecture-diagram.md`** gained the three database roles, the limit on failed logins, the expressions package, and the connections from the API to the engine and the nodes. Two statements in it that were already wrong before this phase were corrected with it: the wizard does not create the sessions table itself (a migration does), and the web frontend will not read sessions from the database.
- **`README.md`:** the warning, the status table, and the roadmap say that the API exists. The row for the Docker Compose stack changed from "✅ Working before the worker rewrite" to "🚧 … not yet started again", and the paragraph under the table says that the quick start is untested with the current code. The new section "Using the API" uses the requests and the draft of the walk-through; the one addition is a shell here-document that writes `draft.json` with the workflow's ID, checked to produce the same JSON as the file of the walk-through.
- **Left as they are:** `PHASE_1_CHECKPOINT.md` (history, as planned) and the unchecked Phase 2 item in `PHASE_1_TODO.md`.
- **Not verified in this phase:** the Docker Compose stack with the current code (the reviewer action in [PHASE_2_HANDOFF.md §2](PHASE_2_HANDOFF.md#reviewer-action-on-the-docker-stack)), a real TLS connection to PostgreSQL, the API behind a reverse proxy, and a `202` cancel over `curl`. The list is in [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md#not-verified).

---

## 4. Not in this phase

As in [§11.7](system-design.md#117-endpoints-of-later-phases): the webhook receiver and tokens, `active`, run logs, retry step, version restore, Server-Sent Events, credentials, password change, `/ready`, `/metrics`. Also no change to node behavior, the retry policy, or lease handling.

Row-level security is not in this phase either. It is Phase 3 of the roadmap ([spec.md §14](spec.md#14-roadmap), [system-design.md §12.1](system-design.md#121-database-access)); step 8 only prepares it with the roles.

Rebuilding the Docker stack is not part of the steps. It is listed in the handoff as a reviewer action, together with the Phase 1 verification that is still open.
