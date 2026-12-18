# TinyFlow Phase 4 Handoff

**Status (2026-12-17):** Phase 4 (actions and reliability, with credentials) is implemented and waits for its review. All twelve steps are done. Steps 1 to 11 are committed, the last one as `f3c1839`. Step 12 (the proof by hand and the documents) changed no code and no test; its documents were in the working tree when this was written. Nothing of Phase 5 has been started.

This document is for whoever reviews the phase, and for whoever plans the next one. It says where the phase stands, what to review, what an existing installation has to do, and what Phase 5 starts from. Section 3 is the proof: the walk-through with its output, and what it measured.

| Document | Use it for |
| --- | --- |
| [PHASE_4_PLAN.md](PHASE_4_PLAN.md) | The 56 decisions (F1–F56) with their alternatives, the twelve steps, and a "Done" note under each with every judgment call, the test counts, and the mutation checks |
| [system-design.md §6–§10](system-design.md#6-node-execution-contract) | The node contract as it is, the tables and the state machine, lease renewal, retries and the life of a run, [what is guaranteed about side effects](system-design.md#what-is-guaranteed-about-side-effects), the `credentials` scope |
| [system-design.md §11.7](system-design.md#117-endpoints-of-phase-4-and-later-phases) and [§11.4](system-design.md#114-runs) | The routes the phase added, route by route; "Retry step, in detail" |
| [system-design.md §12.2](system-design.md#122-credentials) | Credentials: the decisions, what was built, what it does not do |
| [database-diagram.md](database-diagram.md) | Every table with its columns after migration `015`, the seven [functions](database-diagram.md#functions), the [policies](database-diagram.md#row-level-security) |
| [spec.md §14](spec.md#14-roadmap) | The criterion of the phase |
| [README](../README.md) | What someone who installs or upgrades TinyFlow reads: the keys, the new variables, the upgrade, [replacing the keys](../README.md#replacing-the-credential-keys) |
| [PHASE_3_HANDOFF.md](PHASE_3_HANDOFF.md), [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md) | Row-level security and the routes of Phase 2, which this phase built on and did not change in what they answer. Also the items of those phases that are still open |

---

## 1. Where the phase stands

| Step | Content | State |
| --- | --- | --- |
| 1 | Retry policies, error categories, backoff on the database's clock, abandoned attempts, the life of a run (migration `009`) | Done 2026-12-11, committed as `c92b4e9` |
| 2 | Lease renewal, a cancel that reaches the node, concurrency, shutdown | Done 2026-12-11, committed as `93801e7` |
| 3 | The Delay node and waiting steps (migration `010`) | Done 2026-12-13, committed as `a7b5d38` |
| 4 | Step logs and `GET /api/runs/:runId/logs` (migration `011`) | Done 2026-12-14, committed as `76c2d67` |
| 5 | The HTTP Request node, the address rules, `HTTP_ALLOWED_PRIVATE_HOSTS` | Done 2026-12-14, committed as `c5225bf` |
| 6 | Credentials: storage, keys, the two wizard commands, the four endpoints (migration `012`) | Done 2026-12-15, committed as `0cf3e73` |
| 7 | Credentials in workflows: the reference, the checks at publish, the worker's side, scrubbing (migration `013`) | Done 2026-12-16, committed as `43354b2` and `a0516d8` |
| 8 | The webhook trigger, its receiver, token and secret, `active`, `trigger_source` (migration `014`) | Done 2026-12-16, committed as `9544ef5` and `a0516d8` |
| 9 | The Filter node | Done 2026-12-16, committed as `0c418e6` |
| 10 | "Retry step" (migration `015`) | Done 2026-12-16, committed as `b0c0029` |
| 11 | Fault injection | Done 2026-12-17, committed as `f3c1839` |
| 12 | Proof by hand, documents | Done 2026-12-17; documents only, in the working tree |

Test numbers, measured on 2026-12-17 at `f3c1839`, against PostgreSQL 16 in the throwaway container:

- `pnpm test` with `TEST_DATABASE_URL`: 4,520 of 4,520 pass (expressions 238, schemas 279, auth 35, engine 309, credentials 142, nodes 900, database 1,150, cli 56, worker 366, api 1,045). About 73 seconds on this machine; the database package 30 s, the API 21 s, the worker 19 s.
- `pnpm test` without it: 2,907 pass, 1,613 database tests are skipped (1,135 of the database package, 391 of the API, 71 of the worker, 16 of the CLI).
- `pnpm typecheck`: clean.

Phase 3 ended with 2,381. The 2,139 tests that were added are spread over every package; one package is new (`credentials`, 142). A handful of older tests changed what they expect, each for a reason the step's note gives: records gained fields (`errorCategory`, `retryAt`, `resumeAt`, `active`, `webhook`), the catalog and privilege counts grew with each table, and the tests that needed a kind without an implementation moved from `httpRequest` to `filter` to `scheduleTrigger` as each was built.

What exists now, in one paragraph. A failed attempt carries a category, and the node's retry policy (3 attempts with backoff for the HTTP Request node, 1 for every other kind unless the workflow says otherwise) decides whether and when it is tried again, on the database's clock; an attempt lost with its worker is tried again without counting, up to three times; a run lives 30 days. A worker holds five jobs, renews each lease every ten seconds while the node runs, stops a node when a cancel arrives or after five minutes, and lets its jobs go on shutdown. A Delay parks its step in the database and holds no worker. Every record a node logs, and what the worker decides about an attempt, is stored and read through the API. The HTTP Request node sends JSON over `http` and `https` to public addresses only, follows redirects with each hop checked, and sends `Idempotency-Key: <runId>:<nodeId>` on every write. A credential is an API key sealed by the API with a key it cannot open, bound to the hosts it may be sent to, named in a header as `{{ credentials.<name> }}`, and opened by the worker when the request is sent; the resolved value is scrubbed from everything that is stored. A workflow with a webhook trigger is started by `POST /api/hooks/<token>`, with an optional HMAC of the raw body, one run per delivery ID, and limits per workflow. A Filter stops a run cleanly. A failed run is reopened at the step that failed, with the same idempotency key and the branches the failure cut short. All of it was broken on purpose in the fault suite and by hand, with the processes killed, and held.

---

## 2. What to review

### The proof

[Section 3](#3-the-proof) holds the walk-through as it was run on 2026-12-17: the wizard with a key pair; a credential through the API and `psql` as each role; a webhook workflow (trigger with signature and delivery ID, Filter, HTTP Request with the credential, Delay, Log, End) called unsigned, signed, with a small and a large order, twice with one delivery ID, and with the target answering 500 then 200; the worker killed in the middle of a request and during a delay, and started again; the three refusals at validation; a run failed on a replaced secret and continued with "Retry step"; the logs; the keys replaced with `credentials-reseal`. After it, what the walk-through measured.

The criterion of [spec.md §14](spec.md#14-roadmap) is "simulated transient failures recover; duplicates are controlled/documented", and the acceptance criteria say it in four parts. A retry and a delay survive a restart of the processes: parts 3 and 4 (the worker killed mid-request and mid-delay). Every attempt appears in a sanitized trace: the step lists and logs throughout, with categories and retry times. A webhook delivery sent twice with a stable delivery ID creates one run: part 2. What TinyFlow guarantees about external side effects is written down as it is: [system-design.md §9](system-design.md#what-is-guaranteed-about-side-effects), and the target's record in parts 2 and 3 shows the limit in practice (two requests with one key; the target acted once because it honors the key).

What the proof does not show is under [Still open](#7-still-open): the Docker Compose stack, an upgrade of an installation that holds data (the migration tests cover it, the walk-through started empty), and a real service at the other end (the target is a server of the walk-through's own).

### The judgment calls

Every choice that the approved decisions did not settle is in the "Done" note of its step in [PHASE_4_PLAN.md §3](PHASE_4_PLAN.md#3-steps). Those notes are the one full list (about 150 calls over twelve steps); they are not copied here. The decisions that were approved before any code are in [section 6](#6-the-decisions-and-what-the-steps-found).

The calls below are the ones that most deserve a second look: each either goes beyond what a decision said, limits what can be built later, or changes what someone who runs TinyFlow sees.

| Step | Call | Why it is on this list |
| --- | --- | --- |
| [1](PHASE_4_PLAN.md#step-1--retry-policies-backoff-and-the-databases-clock) | A node that is cut off when its lease ends fails as `unknown` and is not retried by default | Step 2 made the attempt's own limit a `timeout`; a lost lease still records nothing, and the next worker's `abandoned` is what counts |
| 1 | A retry with a delay of 0 leaves the run `running` | F16 says "none of them is due"; a due retry is not a wait |
| [2](PHASE_4_PLAN.md#step-2--lease-renewal-cancel-that-reaches-the-node-concurrency) | `renewLease` goes by the token, not by the clock: a lease that ended in the database and that nobody claimed is renewed | As F20 words it; a worker that was paused for a minute carries on if no one took its job |
| 2 | `WORKER_CONCURRENCY` has no upper bound, and the pool keeps `pg`'s 10 connections | A value above 10 queues on the pool; nothing warns |
| 2 | `stop()` does not release a lease early: a job that is let go waits out its lease | Up to 30 s before another worker takes it, by design (the plan says so) |
| [3](PHASE_4_PLAN.md#step-3--the-delay-node-and-waiting-steps) | Waking up is not checked against the life of the run or the limit of lost attempts | A run whose workers were down past its life still finishes its delay; the step after it is then refused |
| 3 | A worker lost between the node's answer and `parkStep` starts the duration again | The one way a Delay repeats; it has no other effect |
| [4](PHASE_4_PLAN.md#step-4--step-logs) | Log writes are not fenced by the lease: a worker that lost its job still writes what its attempt collected | The records of a lost attempt can follow those of the next one in `id` order; nothing is lost, the order can surprise |
| 4 | The 100-record cap counts the node's records only; the worker's notes are not counted | The cap is a cap on a chatty node, not on the table |
| [5](PHASE_4_PLAN.md#step-5--the-http-request-node-without-credentials) | A TLS failure is `network` and is retried | A wrong certificate is retried three times before the step fails; it is also what a flaky connection looks like |
| 5 | The node sends `User-Agent: TinyFlow` unless the workflow states one | Visible to every service called |
| 5 | Connections are kept alive per origin for the life of the process; the address is checked when a connection is made | A name whose address changes to a private one keeps its open connection until it closes |
| [6](PHASE_4_PLAN.md#step-6--credentials-storage-keys-and-the-four-endpoints) | `PATCH` seals for the key the API has now, so a replaced secret moves to the new key on its own | A help during a change of keys, and a path that `credentials-reseal` then skips |
| 6 | Migration `012` refuses to run on a `credentials` table that has rows | No installation can have rows (no role could write); if one did by hand, the upgrade stops |
| 6 | The order of a change of keys: the new public key to the API first, then re-seal, then the worker | Between the first and the last, a run with a credential can fail; documented in `.env.example` and the README |
| [7](PHASE_4_PLAN.md#step-7--credentials-in-workflows) | A credential header stays across a redirect to another host if that host is one of the credential's, and the secret is asked for once per request | A written-out `Authorization` is dropped there, as the fetch standard says; the credential's host list is what decides |
| 7 | A publish holds the credentials it names `FOR SHARE` for the whole transaction, so a delete waits for it | Fine for the few credentials a user has; a long publish holds a delete |
| [8](PHASE_4_PLAN.md#step-8--the-webhook-trigger) | The receiver answers the signature check before the answer for a repeated delivery, and that before the state of the workflow | A repeat with a bad signature is `401`; a repeat of an archived workflow's delivery is `200` |
| 8 | No route removes a token; `active: false` is the switch, and a new token replaces the old one | A workflow with a webhook keeps one for good |
| 8 | Both limits count the runs with the source `webhook` only, and requests at the same moment can pass them by a few | Manual starts never count; the limit is a brake, not a wall |
| [9](PHASE_4_PLAN.md#step-9--the-filter-node) | The executor lets every node answer no port, not the Filter alone | A kind of a later phase may stop a run the same way |
| [10](PHASE_4_PLAN.md#step-10--retry-step) | `reopened_at` and `trigger_source` are stored and not shown by the API | The inspector of Phase 5 decides; until then a reopened run reads like one that ran once |
| 10 | A run that failed before migration `015` reopens its named step only | No marks exist for it; a branch the failure cut stays absent |
| [11](PHASE_4_PLAN.md#step-11--fault-injection) | "The worker stops" is modelled as its store losing the connection at the write; killing a process is the walk-through's | The suite is deterministic; the real kill is in section 3, once per case |
| [12](PHASE_4_PLAN.md#step-12--proof-and-documents) | The target of the walk-through is a server of the walk-through's own on `127.0.0.1:3443`, with the self-signed certificate of the worker's tests and `NODE_TLS_REJECT_UNAUTHORIZED=0` on the worker | A public service would have shown less (no script, no record of the keys); no real certificate has been verified by the node outside the tests |
| 12 | §11.7 of the system design kept its number and changed its heading | Links to it hold; the section now holds what exists and what is still to come |

Where the tests were not written first, or passed before their code existed, is stated in each "Done" note under "Test first": `httpAddress.ts` before its tests (step 5), the database code of step 7 before its suites could run (no database could be started that day), and single tests in steps 5, 7, and 9.

### What an existing installation has to do

Nothing new is required: no variable, no role, no password. Seven migrations reach an installation through the setup step, like every migration before them. Two keys are needed only once a workflow is to use a stored API key.

```bash
docker compose build
docker compose stop api worker        # see below
docker compose run --rm setup         # applies 009 to 015
# optional, once: the key pair for credentials, two lines for .env
docker compose run --rm --no-deps setup pnpm --silent --filter @tinyflow/cli run credentials-keygen
docker compose up -d api worker
```

- **The old services do not work against the migrated database, and the new ones do not work against the old one.** Migrate and restart together.

    | After | A service that runs the code from before | The new code without the migration |
    | --- | --- | --- |
    | `009` | The old worker still runs: the new columns are nullable. Its retries use its own clock and count lost attempts against the policy, as before. | Fails on the first failed attempt: `error_category` is named in the statement. |
    | `010`, `011` | Nothing changes for the old worker; it never parks a step and writes no log. | The worker fails on its first wait or its first log batch; the API's logs route fails. |
    | `012`, `013` | Nothing: the old code never touched `credentials`. | The credential routes fail (`name` does not exist); the worker's resolver fails for a step that names one. |
    | `014` | The old API cannot insert a run: `trigger_source` has a default, so inserts work; `active` has a default too. The old API answers `webhook: null` nowhere, since it does not know the field. Reading works. | The receiver and the webhook routes fail on the missing table; `getWorkflow` fails on `active`. |
    | `015` | The old worker still runs; the new columns have defaults or are nullable. | `retryStep` and `settleUnfinishedSteps` fail on the missing columns. |

- **Stopping the two services first** keeps requests from failing and steps from being attempted between the migration and the restart. Nothing is lost either way: a run that was under way keeps its job, and the new worker carries it on. A step that was waiting for a retry when the old worker stopped is retried by the new one; its attempts from before have the category `abandoned` or `unknown`, which migration `009` fills in, so a run that was mid-retry counts its losses.
- **Logins stay valid.** Sessions are not touched.
- **The migrations take no time on an empty database.** `009` fills a column of `step_attempts` and `014` one of `runs` for every row that exists; how long that takes on a large database was not measured.
- **Without the two keys** both services start and say so: the API answers `503 CREDENTIALS_NOT_CONFIGURED` on the four credential routes, and the worker fails a step that names a credential with the same code. Everything else works as before.
- **`HTTP_ALLOWED_PRIVATE_HOSTS`** is empty by default, and the HTTP Request node refuses every address that is not public. An installation whose workflows have to reach a service beside the worker names it there, for both services.
- **Afterwards,** in the logs of `api` and `worker`: no line that starts with "! Connected to PostgreSQL as", and one line each saying whether the credentials key is set.
- **An installation from before the database roles** (before step 8 of Phase 2) first needs the two role passwords in `.env`: the four steps of the [README](../README.md#upgrading-an-installation-from-before-the-database-roles). One from before Phase 3 needs nothing more than the commands above: migrations `006` to `015` apply in one go.

### Reviewer action on the Docker stack

Not done; the stack was not touched in Phases 1 to 4. The containers `tinyflow-api-1`, `tinyflow-worker-1`, and `tinyflow-postgres-1` hold old images and a database without migrations `003` to `015`. It is an installation from before the database roles, so it needs, in this order:

1. `TINYFLOW_API_DB_PASSWORD` and `TINYFLOW_WORKER_DB_PASSWORD` in `.env`: at least 8 characters, letters, digits, and `- . _ ~` only.
2. `COOKIE_SECURE=false` in `.env` if it is not there and the API is reached over plain HTTP.
3. The commands above, `credentials-keygen` included: the image has to contain the new `credentials` package and `undici`, which `docker compose build` takes care of, and the Node.js in the image has to be 22.19 or newer (`node:22-alpine` floats; a cached image older than that needs `--pull`).
4. In the logs of `api` and `worker`: no warning that starts with "Connected to PostgreSQL as", and "Credentials are sealed for the key …" in the API's.

After them, the `curl` commands of [PHASE_2_CHECKPOINT.md](PHASE_2_CHECKPOINT.md#the-walk-through) and of [section 3](#the-walk-through) below can be repeated against the stack, with the stack's own passwords and port 3000. The target of the walk-through runs on the host; from inside the worker's container it is reached as `host.docker.internal:3443`, which then has to be the host the credential names and the entry of `HTTP_ALLOWED_PRIVATE_HOSTS`. That is also the Phase 1 Docker verification, which is still open ([PHASE_1_HANDOFF.md](PHASE_1_HANDOFF.md#1-verify-the-docker-stack-the-one-open-success-criterion)).

---

## 3. The proof

### The walk-through

Run on 2026-12-17 at `f3c1839`, on Windows 11 with Node.js 26.7.0, `curl` 8.21.0, and PostgreSQL 16 in the throwaway container the tests use (`tinyflow-test-pg`, port 55432), in a database of its own (`tinyflow_proof`) that was dropped afterwards. The passwords and keys below existed only there.

What is shown is what was sent and what came back. Some things were changed for reading:

- The `curl` commands were sent by five small shell scripts that print each command, the status line, and the body; the bodies were re-indented, and the steps of a run are printed as `name: status [attempts]` from the JSON of `GET /api/runs/:id/steps`. An ID that had been seen before is printed as the name of a shell variable: `$WF` is the workflow, `$CRED` the credential, `$TOKEN` the webhook token, `$RUN1` to `$RUN7` the runs in the order they were started.
- The API ran on port 3100 and the target on `127.0.0.1:3443`, so that nothing on the machine was in the way.
- **The target** is an https server written for the walk-through (`target.mjs`, not in the repository) with the self-signed certificate of the worker's tests, which is why the worker ran with `NODE_TLS_REJECT_UNAUTHORIZED=0` and both services with `HTTP_ALLOWED_PRIVATE_HOSTS=127.0.0.1:3443`. It answers `POST /secure/orders` with `200 { orderId, acted }` when the `Authorization` header is `Bearer sk_live_walkthrough_key_1` and `401` otherwise; `POST /script { "answers": [500, "hang", 200] }` sets what the next requests get (`hang` never answers); `GET /requests` lists every request it saw with its headers. It honors `Idempotency-Key`: a key it answered before is answered the same way again and counts as no action.
- `psql` ran inside the container with `-a` and read its statements from a file. Its errors arrive on another stream and came one line late in the capture; each is shown here under the statement it belongs to.

#### 1. Setup: the database, the keys, the API and the worker as their roles

```text
$ docker exec tinyflow-test-pg psql -U postgres -c "CREATE DATABASE tinyflow_proof"

$ DATABASE_URL=postgres://postgres:test@localhost:55432/tinyflow_proof \
  TINYFLOW_API_DB_PASSWORD=proof-api-pw TINYFLOW_WORKER_DB_PASSWORD=proof-worker-pw \
  TINYFLOW_ADMIN_USERNAME=admin TINYFLOW_ADMIN_PASSWORD=proof-admin-pw \
  pnpm --silent --filter @tinyflow/cli run setup
✓ Applied migrations: 001_initial.sql, 002_sessions.sql, 003_step_durability.sql, 004_http_api.sql, 005_access_hardening.sql, 006_owner_columns.sql, 007_login_functions.sql, 008_row_level_security.sql, 009_retry_policies.sql, 010_waiting_steps.sql, 011_step_logs.sql, 012_credentials.sql, 013_credential_for_run.sql, 014_webhooks.sql, 015_retry_step.sql
✓ Database role tinyflow_api can log in with its password. The API connects as it through API_DATABASE_URL.
✓ Database role tinyflow_worker can log in with its password. The worker connects as it through WORKER_DATABASE_URL.
✓ Superadmin 'admin' created.
Setup complete. Start the stack with: docker compose up -d api worker

$ pnpm --silent --filter @tinyflow/cli run credentials-keygen > proof-keys.env
A new pair of keys for credentials, as two lines for .env. They were written nowhere else.
  CREDENTIALS_PUBLIC_KEY is for the API: it seals a secret with it and cannot open one.
  CREDENTIALS_PRIVATE_KEY is for the worker: it opens a secret when a step needs it. Give it to no other service.
Keep a copy of the private key in a safe place: without it, no stored secret can be opened again.
If credentials are stored already, they are sealed for the pair before this one: see credentials-reseal in .env.example.

$ cat proof-keys.env
CREDENTIALS_PUBLIC_KEY=MIIBojANBgkq…
CREDENTIALS_PRIVATE_KEY=MIIG/QIBADAN…
```

The notes of `credentials-keygen` go to standard error and the two lines to standard output, so the redirection catches the lines alone. The API got the first line, the worker the second:

```text
$ cd apps/api
$ CREDENTIALS_PUBLIC_KEY=… API_DATABASE_URL=postgresql://tinyflow_api:proof-api-pw@localhost:55432/tinyflow_proof \
  COOKIE_SECURE=false PORT=3100 HTTP_ALLOWED_PRIVATE_HOSTS=127.0.0.1:3443 node --import tsx src/main.ts
✓ API server listening on http://localhost:3100
! COOKIE_SECURE=false: the session cookie is sent over plain HTTP. For localhost only.
! HTTP_ALLOWED_PRIVATE_HOSTS is set: a workflow that calls 127.0.0.1:3443 can be published.
✓ Credentials are sealed for the key 8d00ebda7f74da04

$ cd apps/worker
$ CREDENTIALS_PRIVATE_KEY=… WORKER_DATABASE_URL=postgresql://tinyflow_worker:proof-worker-pw@localhost:55432/tinyflow_proof \
  HTTP_ALLOWED_PRIVATE_HOSTS=127.0.0.1:3443 NODE_TLS_REJECT_UNAUTHORIZED=0 node --import tsx src/main.ts
{"time":"2026-12-17T17:22:16.078Z","source":"worker","level":"warn","message":"HTTP_ALLOWED_PRIVATE_HOSTS is set: the HTTP Request node may call 127.0.0.1:3443, whatever address that is. Every workflow can.","workerId":"worker-303ac47d-2720-498c-8c00-0f39c97ae1ad"}
{"time":"2026-12-17T17:22:16.086Z","source":"worker","level":"info","message":"Worker started","workerId":"worker-303ac47d-2720-498c-8c00-0f39c97ae1ad"}
(node:48872) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification.

$ TARGET_KEY_FILE=key.pem TARGET_CERT_FILE=cert.pem node target.mjs
target listening on https://127.0.0.1:3443
```

Neither service logged a warning about its role. Each said that the exception list is set, which is the point of the warning: every workflow of every user can now call `127.0.0.1:3443`.

#### 2. A credential, and the secret column refused to the API's role

```text
$ curl -c cookies.txt -X POST http://localhost:3100/auth/login -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"proof-admin-pw"}'
{"userId":"6e7ddc0a-9ee0-4d1f-8ba2-44388a09e564"}

$ curl -b cookies.txt -X POST http://localhost:3100/api/credentials -H 'Content-Type: application/json' \
  -d '{"name":"shop_api","allowedHosts":["127.0.0.1:3443"],"secret":"sk_live_walkthrough_key_1"}'
201
{"id":"604ede25-a799-4634-bd5d-4e511079c76c","name":"shop_api","kind":"apiKey","allowedHosts":["127.0.0.1:3443"],
 "createdAt":"2026-12-17T17:24:27.936Z","updatedAt":"2026-12-17T17:24:27.936Z"}

$ curl -b cookies.txt http://localhost:3100/api/credentials
{"credentials":[{"id":"$CRED","name":"shop_api","kind":"apiKey","allowedHosts":["127.0.0.1:3443"],"createdAt":"2026-12-17T17:24:27.936Z","updatedAt":"2026-12-17T17:24:27.936Z"}]}
```

The same `POST` sent a second time (the script of part 1 was run twice) answered `409 {"error":"A credential named shop_api already exists","code":"CREDENTIAL_NAME_TAKEN"}`. No answer carries the secret or the key ID.

`psql` as the API's role, through the container's address so that the role's password is what lets it in:

```text
$ docker exec -i tinyflow-test-pg psql -a "postgresql://tinyflow_api:proof-api-pw@172.17.0.2:5432/tinyflow_proof" < api.sql
SELECT encrypted_secret FROM credentials
ERROR:  permission denied for table credentials
SELECT * FROM credentials
ERROR:  permission denied for table credentials
SELECT id, name, allowed_hosts, key_id FROM credentials
 id | name | allowed_hosts | key_id
----+------+---------------+--------
(0 rows)

SELECT token_hash FROM webhooks
ERROR:  permission denied for table webhooks
SELECT signing_secret FROM webhooks
ERROR:  permission denied for table webhooks
SELECT * FROM credential_for_run('00000000-0000-4000-8000-000000000900', 'shop_api')
ERROR:  permission denied for function credential_for_run
```

The columns the API's role may read answer zero rows because no user is stated in this transaction (row-level security, Phase 3); the two secret columns and the worker's function are refused whatever is stated. The worker's role is in part 6.

#### 3. The webhook workflow, published and called

The workflow is the webhook triage of [spec.md §3](spec.md#3-core-use-cases): a webhook trigger that requires a signature in `X-Signature` (prefix `sha256=`, hex) and reads the delivery ID from `X-Delivery-Id`; a Filter `large` on `{{ trigger.body.amount > 100 }}`; an HTTP Request `call` that `POST`s `{ orderId, amount }` from the body to `https://127.0.0.1:3443/secure/orders` with the header `Authorization: Bearer {{ credentials.shop_api }}` and a timeout of 5 s; a Delay of 2 seconds; a Log node (`order {{ trigger.body.orderId }} placed as {{ nodes.call.output.body.orderId }}`); an End node with `{ placed: "{{ nodes.call.output.body }}" }`. `definition.json` holds it with the node and edge IDs `…0001` to `…0006` and `…0501` to `…0505`.

```text
$ curl -b cookies.txt -X POST http://localhost:3100/api/workflows -H 'Content-Type: application/json' \
  -d "{\"name\":\"Order intake\",\"definition\":$(cat definition.json)}"
{"id":"ffde3aa1-c68c-424e-8094-c0bea307cc24","name":"Order intake","createdAt":"2026-12-17T17:25:14.995Z","updatedAt":"2026-12-17T17:25:14.995Z",
 "archivedAt":null,"latestVersion":null,"draftRevision":1,"active":true,"webhook":null}

$ curl -b cookies.txt -X POST http://localhost:3100/api/workflows/$WF/draft/validate
{"valid":true,"errors":[]}

$ curl -b cookies.txt -X POST http://localhost:3100/api/workflows/$WF/publish
{"version":1,"publishedAt":"2026-12-17T17:25:15.273Z"}

$ curl -b cookies.txt -X POST http://localhost:3100/api/workflows/$WF/webhook-token
{"token":"O1kFGLmr6trJ_AzX6picBriilQekvDEbE5GGpbks8Vg","createdAt":"2026-12-17T17:25:15.320Z","rotatedAt":"2026-12-17T17:25:15.320Z"}

$ curl -b cookies.txt -X PUT http://localhost:3100/api/workflows/$WF/webhook-secret -H 'Content-Type: application/json' -d '{}'
{"secretSetAt":"2026-12-17T17:25:15.512Z","secret":"SznHYTbKK1EBjZLE_nEVJlXQnLw_9StImRsWQSNhWFA"}

$ curl -b cookies.txt http://localhost:3100/api/workflows/$WF
{"id":"$WF","name":"Order intake","createdAt":"2026-12-17T17:25:14.995Z","updatedAt":"2026-12-17T17:25:14.995Z","archivedAt":null,
 "latestVersion":1,"draftRevision":1,"active":true,"webhook":{"createdAt":"2026-12-17T17:25:15.320Z","rotatedAt":"2026-12-17T17:25:15.320Z","hasSecret":true}}
```

The validation passed with the credential in a header: the API read the owner's credentials, found `shop_api`, and held `127.0.0.1:3443` against its hosts. The token and the secret were shown once each; the workflow's record says that both exist and holds neither.

A signed request is `curl -X POST http://localhost:3100/api/hooks/$TOKEN -H 'Content-Type: application/json' -H "X-Delivery-Id: <id>" -H "X-Signature: sha256=$(sign <secret> <body>)" -d <body>`, where `sign` is a two-line Node script that prints the hex HMAC-SHA256 of the body. The requests below are abbreviated to what differs.

```text
$ hook '{"orderId":"A-1","amount":250}' D-0            # unsigned
HTTP/1.1 401 Unauthorized
{"error":"The request is not signed as the workflow requires","code":"INVALID_SIGNATURE"}

$ hook '{"orderId":"A-1","amount":250}' D-0 --signed-with not-the-secret
HTTP/1.1 401 Unauthorized
{"error":"The request is not signed as the workflow requires","code":"INVALID_SIGNATURE"}

$ curl -X POST http://localhost:3100/api/hooks/<the token with its letters rotated> -H 'Content-Type: application/json' -d '{}'
HTTP/1.1 404 Not Found
{"error":"Not found","code":"NOT_FOUND"}

$ hook '{"orderId":"S-1","amount":20}' D-small          # a small order: the Filter stops the run
HTTP/1.1 202 Accepted
{"runId":"2c9bab9c-85ce-413f-b22b-270275bcb3d3","status":"queued","mode":"published"}
run $RUN_S is succeeded
hook: succeeded, large: succeeded, log: skipped, call: skipped, end: skipped, delay: skipped

$ hook '{"orderId":"L-1","amount":250}' D-1              # a large order
HTTP/1.1 202 Accepted
{"runId":"31651761-c0df-4024-8d47-1b956008730c","status":"queued","mode":"published"}
run $RUN1 is succeeded

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN1
{"id":"$RUN1","workflowId":"$WF","workflowName":"Order intake","version":1,"mode":"published","status":"succeeded","rerunOfRunId":null,
 "createdAt":"2026-12-17T17:26:41.005Z","startedAt":"2026-12-17T17:26:41.053Z","finishedAt":"2026-12-17T17:26:43.416Z","cancellationRequestedAt":null,
 "payload":{"body":{"amount":250,"orderId":"L-1"},"query":{},
            "headers":{"host":"localhost:3100","accept":"*/*","user-agent":"curl/8.21.0","content-type":"application/json","x-delivery-id":"D-1","content-length":"30"}},
 "outputs":[{"nodeId":"00000000-0000-4000-8000-000000000006","output":{"placed":{"acted":1,"orderId":"ord_1"}},"nodeName":null}],
 "failedStep":null}

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN1/steps
hook: succeeded [succeeded]
large: succeeded [succeeded]
call: succeeded [succeeded]
delay: succeeded [succeeded] resumeAt=2026-12-17T17:26:43.227Z
log: succeeded [succeeded]
end: succeeded [succeeded]

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN1/logs
node/info   HTTP request {"host":"127.0.0.1:3443","method":"POST","status":200,"durationMs":52}
worker/info Step waits; it continues when its time has come {"resumeAt":"2026-12-17T17:26:43.227Z"}
worker/info Step continues; its wait is over
node/info   order L-1 placed as ord_1 {"body":{"acted":1,"orderId":"ord_1"},"status":200,"headers":{"date":"Thu, 17 Dec 2026 17:26:41 GMT",…}}
```

The run took 2.4 s, of which 2 were the delay. The signature header is not in the payload; the other headers of the sender are. What the target received, and what the run stored, side by side:

```text
$ curl -k https://127.0.0.1:3443/requests
POST /secure/orders idempotency-key=31651761-c0df-4024-8d47-1b956008730c:00000000-0000-4000-8000-000000000003
     authorization=Bearer sk_live_walkthrough_key_1 body={"amount":250,"orderId":"L-1"}
acted: 1

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN1/steps/<the call step>
{"input":{"body":{"amount":250,"orderId":"L-1"},"query":{},"headers":{…}},
 "output":{"body":{"acted":1,"orderId":"ord_1"},"status":200,"headers":{"date":"Thu, 17 Dec 2026 17:26:41 GMT","connection":"keep-alive",…}}}

$ curl -b cookies.txt http://localhost:3100/api/workflows/$WF/versions/1   # the call node's headers, as stored
{"Authorization":"Bearer {{ credentials.shop_api }}"}
```

The target saw the key; the step's input, its output, its logs, and the published version hold the reference and nothing of the key. The idempotency key is `<runId>:<nodeId>`.

```text
$ hook '{"orderId":"L-1","amount":250}' D-1              # the same delivery again
HTTP/1.1 200 OK
{"runId":"$RUN1","status":"succeeded","mode":"published"}

$ curl -b cookies.txt "http://localhost:3100/api/runs?workflowId=$WF"
$RUN1 succeeded
$RUN_S succeeded
```

A repeated delivery is the first run, and no second run exists. Then the target answering 500 once:

```text
$ curl -k -X POST https://127.0.0.1:3443/script -d '{"answers":[500,200]}'
$ hook '{"orderId":"L-2","amount":300}' D-2
HTTP/1.1 202 Accepted
{"runId":"18eca18d-603b-41a9-8625-d2adea378bb9","status":"queued","mode":"published"}
run $RUN2 is succeeded

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN2/steps          # the call step's attempts
[{"attemptNo":1,"status":"failed_retryable","errorCode":"HTTP_ERROR_STATUS","errorCategory":"server_error","retryAt":"2026-12-17T17:26:45.414Z"},
 {"attemptNo":2,"status":"succeeded","errorCode":null,"errorCategory":null,"retryAt":null}]

$ curl -k https://127.0.0.1:3443/requests                                  # the requests for L-2
18eca18d-…:…0003 | 18eca18d-…:…0003
```

In the worker's stdout, between the two requests: `{"level":"warn","message":"Step failed; it will be retried",…,"errorCode":"HTTP_ERROR_STATUS","errorCategory":"server_error","error":"POST 127.0.0.1:3443 answered 500","retryAt":"2026-12-17T17:26:45.414Z"}`. The first attempt failed at 17:26:44.940, the retry was due 0.47 s later (a first delay of 1 s with full jitter), and the second request reached the target at 17:26:45.546 with the same key.

#### 4. The worker killed in the middle of a request, and during a delay

The target is told not to answer the next request. The delivery starts a run, the worker sends the request, and while the target holds it the worker process is killed (`taskkill /F`, no shutdown):

```text
$ curl -k -X POST https://127.0.0.1:3443/script -d '{"answers":["hang",200]}'
$ hook '{"orderId":"L-3","amount":400}' D-3
HTTP/1.1 202 Accepted
{"runId":"24a61277-f451-416e-9766-c0f0c070a4b2","status":"queued","mode":"published"}
target has seen 1 request(s) for L-3; the run is running

$ taskkill //F //PID 48872                                               # the worker, mid-request
SUCCESS: The process with PID 48872 has been terminated.

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN3/steps
hook: succeeded [succeeded]
large: succeeded [succeeded]
call: running [running]
```

Nothing has recorded the loss yet: the attempt is `running` and its job is leased for 30 seconds from the claim. A new worker is started with the same command; it finds nothing to do until the lease runs out, then claims the job, closes the lost attempt, and sends the request again:

```text
$ cd apps/worker && CREDENTIALS_PRIVATE_KEY=… WORKER_DATABASE_URL=… HTTP_ALLOWED_PRIVATE_HOSTS=127.0.0.1:3443 \
  NODE_TLS_REJECT_UNAUTHORIZED=0 node --import tsx src/main.ts
{"time":"2026-12-17T17:30:32.246Z","source":"worker","level":"info","message":"Worker started","workerId":"worker-a495cc3c-…"}

run $RUN3 is succeeded after 22s

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN3/steps
hook: succeeded [succeeded]
large: succeeded [succeeded]
call: succeeded [failed_retryable:ATTEMPT_ABANDONED, succeeded]
delay: succeeded [succeeded]
log: succeeded [succeeded]
end: succeeded [succeeded]

$ curl -k https://127.0.0.1:3443/requests                                  # the requests for L-3
24a61277-…:…0003 | 24a61277-…:…0003

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN3/logs
attempt 2 node/info   HTTP request {"host":"127.0.0.1:3443","method":"POST","status":200,"durationMs":63}
attempt 1 worker/info Step waits; it continues when its time has come {"resumeAt":"2026-12-17T17:31:00.332Z"}
attempt 1 worker/info Step continues; its wait is over
attempt 1 node/info   order L-3 placed as ord_3 {"body":{"acted":3,"orderId":"ord_3"},"status":200,…}
```

The first request reached the target at 17:30:28.166 and was never answered; the second at 17:30:58.273, 30.1 s later, when the lease had run out. The lost attempt is in the trace as `ATTEMPT_ABANDONED` (category `abandoned`) and did not count against the node's three attempts. Both requests carried the same key; the target acted once (`acted: 3`, the third order of the walk-through). A target that ignores the key would have acted twice here: that is the documented limit, and the fault suite asserts both behaviours. The first attempt wrote no log record, since the request was never answered; the logs of the step start at attempt 2.

For the delay, version 2 of the workflow makes it 20 seconds, so that there is time to kill the worker while the step waits:

```text
$ curl -b cookies.txt -X PUT http://localhost:3100/api/workflows/$WF/draft -H 'Content-Type: application/json' \
  -d "{\"revision\":1,\"definition\":<the definition with the delay at 20 seconds>}"
{"revision":2,"updatedAt":"2026-12-17T17:31:01.949Z"}
$ curl -b cookies.txt -X POST http://localhost:3100/api/workflows/$WF/publish
{"version":2,"publishedAt":"2026-12-17T17:31:02.009Z"}

$ curl -k -X POST https://127.0.0.1:3443/script -d '{"answers":[200]}'
$ hook '{"orderId":"L-4","amount":500}' D-4
HTTP/1.1 202 Accepted
{"runId":"4154ef67-494b-42f9-b961-0cdb59f9fb33","status":"queued","mode":"published"}
run is waiting after 1s

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN4/steps
hook: succeeded [succeeded]
large: succeeded [succeeded]
call: succeeded [succeeded]
delay: waiting [succeeded]                      resumeAt=2026-12-17T17:31:22.334Z

$ taskkill //F //PID 51936                                               # the worker, during the delay
SUCCESS: The process with PID 51936 has been terminated.
with no worker, the run is waiting at 2026-12-17T17:31:06Z

$ cd apps/worker && … node --import tsx src/main.ts                     # started again
run $RUN4 is succeeded after 11s

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN4/steps
hook: succeeded [succeeded]
large: succeeded [succeeded]
call: succeeded [succeeded]
delay: succeeded [succeeded]
log: succeeded [succeeded]
end: succeeded [succeeded]
delay resumeAt=2026-12-17T17:31:22.334Z; the log step started at 2026-12-17T17:31:22.405Z
requests for L-4 at the target: 1
```

The waiting step has one attempt, which succeeded when the node answered `wait`; the time is in the database, and no worker held anything during the 16 seconds the run waited. The new worker took the job when it came due and created the next step 71 ms after `resume_at`. The request was sent once: a delay that survives a restart repeats nothing.

#### 5. Refused at validation; a replaced secret, and "Retry step"

Three drafts that the validation refuses (`PUT …/draft` with the draft's revision, then `POST …/draft/validate`; the draft was put back to version 2 afterwards):

```text
$ # the HTTP Request's url set to http://169.254.169.254/latest/meta-data, no credential
{"valid":false,"errors":[{"code":"INVALID_NODE_CONFIG","nodeId":"…0003",
  "message":"Invalid config for httpRequest node: url: This URL is not called: 169.254.169.254 is a link-local address"}]}

$ # the url set to https://api.example.com/orders, with the credential header
{"valid":false,"errors":[{"code":"CREDENTIAL_HOST_NOT_ALLOWED","nodeId":"…0003",
  "message":"credentials.shop_api is not sent to api.example.com, which is not one of its hosts (127.0.0.1:3443)"}]}

$ # the header set to Bearer {{ credentials.nope }}
{"valid":false,"errors":[{"code":"CREDENTIAL_NOT_FOUND","nodeId":"…0003",
  "message":"credentials.nope cannot be resolved: you have no credential named \"nope\""}]}

$ # the draft put back to what version 2 is
{"valid":true,"errors":[]}
```

A metadata address is refused by the node's own schema; a host the credential does not name, and a credential the user does not have, by the validator with the owner's credentials. None of the three could be published.

Then the secret is replaced with a wrong one. The hosts are sealed in with the secret, so a `PATCH` always carries the secret; here the hosts stay. The target answers 401, a client error, which no policy retries:

```text
$ curl -b cookies.txt -X PATCH http://localhost:3100/api/credentials/$CRED -H 'Content-Type: application/json' \
  -d '{"secret":"sk_live_not_the_key_anymore"}'
{"id":"$CRED","name":"shop_api","kind":"apiKey","allowedHosts":["127.0.0.1:3443"],"createdAt":"2026-12-17T17:24:27.936Z","updatedAt":"2026-12-17T17:40:35.875Z"}

$ hook '{"orderId":"L-5","amount":600}' D-5
HTTP/1.1 202 Accepted
{"runId":"15fc5a42-47d6-40c4-82c1-55fa32999daa","status":"queued","mode":"published"}
run is failed after 1s

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN5/steps
hook: succeeded [succeeded]
large: succeeded [succeeded]
call: failed_terminal [failed_terminal:HTTP_ERROR_STATUS]

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN5                 # abbreviated
{"status":"failed","failedStep":{"id":"58d2d026-…","nodeId":"…0003","nodeName":"call","nodeKind":"httpRequest",
  "errorCode":"HTTP_ERROR_STATUS","error":"POST 127.0.0.1:3443 answered 401"},"outputs":[]}
```

Nothing below the failed step was created: a failed run has no `delay`, `log`, or `end` row. The refusals of the retry route, on this run and on the next one (part 6 repeats the failure after the re-seal, so that the route could be shown on a step that exists):

```text
$ curl -b cookies.txt -X POST http://localhost:3100/api/runs/$RUN7/steps/<the large step>/retry   # a step that succeeded
HTTP/1.1 409 Conflict
{"error":"Step is succeeded. Only a step that failed for good can be retried","code":"STEP_NOT_FAILED"}

$ curl -b cookies.txt -X POST http://localhost:3100/api/runs/$RUN7/steps/not-a-step/retry
HTTP/1.1 404 Not Found
{"error":"Step not found","code":"NOT_FOUND"}
```

The right key is put back and the failed step retried. The credential is read when the step runs, so the new secret is what the retried attempt sends:

```text
$ curl -b cookies.txt -X PATCH http://localhost:3100/api/credentials/$CRED -H 'Content-Type: application/json' \
  -d '{"secret":"sk_live_walkthrough_key_1"}'
{"id":"$CRED",…,"updatedAt":"2026-12-17T17:40:36.782Z"}

$ curl -b cookies.txt -X POST http://localhost:3100/api/runs/$RUN5/steps/58d2d026-9dcc-416d-8b2d-5096149376e9/retry
HTTP/1.1 202 Accepted
{"id":"$RUN5","workflowId":"$WF","workflowName":"Order intake","version":2,"mode":"published","status":"running","rerunOfRunId":null,
 "createdAt":"2026-12-17T17:40:36.019Z","startedAt":"2026-12-17T17:40:36.090Z","finishedAt":null,"cancellationRequestedAt":null}
run is succeeded after 19s

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN5/steps
hook: succeeded [succeeded]
large: succeeded [succeeded]
call: succeeded [failed_terminal:HTTP_ERROR_STATUS, succeeded]
delay: succeeded [succeeded]
log: succeeded [succeeded]
end: succeeded [succeeded]

$ curl -b cookies.txt http://localhost:3100/api/runs/$RUN5/logs
attempt 1 node/warn    HTTP request {"host":"127.0.0.1:3443","method":"POST","status":401,"durationMs":55,"responseBody":"{\"error\":\"bad key\"}"}
attempt 1 worker/error Step failed {"error":"POST 127.0.0.1:3443 answered 401","errorCode":"HTTP_ERROR_STATUS","errorCategory":"client_error"}
attempt 2 node/info    HTTP request {"host":"127.0.0.1:3443","method":"POST","status":200,"durationMs":12}
attempt 1 worker/info  Step waits; it continues when its time has come {"resumeAt":"2026-12-17T17:40:56.964Z"}
attempt 1 worker/info  Step continues; its wait is over
attempt 1 node/info    order L-5 placed as ord_5 {"body":{"acted":5,"orderId":"ord_5"},"status":200,…}

$ curl -k https://127.0.0.1:3443/requests                                  # the requests for L-5
15fc5a42-…:…0003 auth=a wrong key | 15fc5a42-…:…0003 auth=the right key

$ curl -b cookies.txt -X POST http://localhost:3100/api/runs/$RUN5/steps/58d2d026-…/retry   # the run has succeeded by now
HTTP/1.1 409 Conflict
{"error":"Run is succeeded. Only a run that failed can be reopened at a step","code":"RUN_NOT_FAILED"}
```

The failed attempt stays in the trace with its 401 and the first 1,000 characters of the target's answer in its log record; attempt 2 is the retried one, with the same idempotency key and the right key; the steps below were created by it and ran. `finishedAt` was cleared when the run was reopened and set again 19 s later.

#### 6. The keys replaced

The order of `.env.example`: a new pair; the API restarted with the new public key; `credentials-reseal` with the old private key and the new public key, as the owner of the tables; the worker restarted with the new private key.

```text
$ pnpm --silent --filter @tinyflow/cli run credentials-keygen > proof-keys-2.env
$ cat proof-keys-2.env
CREDENTIALS_PUBLIC_KEY=MIIBojANBgkqhkiG…
CREDENTIALS_PRIVATE_KEY=MIIG/AIBADANBgkq…

$ taskkill //F //PID 9984                                                # the API
$ cd apps/api && CREDENTIALS_PUBLIC_KEY=<the new public key> API_DATABASE_URL=… COOKIE_SECURE=false PORT=3100 \
  HTTP_ALLOWED_PRIVATE_HOSTS=127.0.0.1:3443 node --import tsx src/main.ts
✓ API server listening on http://localhost:3100
! COOKIE_SECURE=false: the session cookie is sent over plain HTTP. For localhost only.
! HTTP_ALLOWED_PRIVATE_HOSTS is set: a workflow that calls 127.0.0.1:3443 can be published.
✓ Credentials are sealed for the key 6bba83f5289053ff

$ DATABASE_URL=postgres://postgres:test@localhost:55432/tinyflow_proof \
  CREDENTIALS_OLD_PRIVATE_KEY=<the old private key> CREDENTIALS_NEW_PUBLIC_KEY=<the new public key> \
  pnpm --silent --filter @tinyflow/cli run credentials-reseal
✓ Sealed 1 credential for the key 6bba83f5289053ff.
Give the API the new CREDENTIALS_PUBLIC_KEY and the worker the new CREDENTIALS_PRIVATE_KEY, and restart both. The old private key opens nothing any more.

$ … pnpm --silent --filter @tinyflow/cli run credentials-reseal          # once more: it can be run again
✓ Sealed 0 credentials for the key 6bba83f5289053ff. 1 was already sealed for it.
Give the API the new CREDENTIALS_PUBLIC_KEY and the worker the new CREDENTIALS_PRIVATE_KEY, and restart both. The old private key opens nothing any more.

$ docker exec tinyflow-test-pg psql -At "postgresql://postgres:test@localhost:5432/tinyflow_proof" -c "SELECT name, key_id FROM credentials"
shop_api|6bba83f5289053ff

$ taskkill //F //PID 48312                                               # the worker
$ cd apps/worker && CREDENTIALS_PRIVATE_KEY=<the new private key> … node --import tsx src/main.ts
{"time":"2026-12-17T17:41:03.792Z","source":"worker","level":"info","message":"Worker started","workerId":"worker-8015a17b-…"}

$ hook '{"orderId":"L-6","amount":700}' D-6
HTTP/1.1 202 Accepted
{"runId":"d7cf4aa2-64dc-4fc3-93e4-7519b21d0efa","status":"queued","mode":"published"}
run is succeeded after 18s
hook: succeeded [succeeded]
large: succeeded [succeeded]
call: succeeded [succeeded]
delay: succeeded [succeeded]
log: succeeded [succeeded]
end: succeeded [succeeded]
requests for L-6 at the target: auth=the right key

$ curl -b cookies.txt http://localhost:3100/api/credentials               # the key is not part of what a credential shows
{"credentials":[{"id":"$CRED","name":"shop_api","kind":"apiKey","allowedHosts":["127.0.0.1:3443"],"createdAt":"2026-12-17T17:24:27.936Z","updatedAt":"2026-12-17T17:40:36.782Z"}]}
```

The one credential moved from the key `8d00ebda7f74da04` to `6bba83f5289053ff`; `updatedAt` did not move, since the secret itself did not change. The session cookie survived the API's restart (sessions are in the database). After the re-seal the failure and the retry of part 5 were repeated once with the new pair (delivery D-7, `$RUN7`: `failed` on the wrong key in 1 s, `STEP_NOT_FAILED` on the Filter step, `succeeded` 19 s after the retry), which is where the two refusals shown in part 5 come from.

`psql` as the worker's role, and the table as the owner sees it:

```text
$ docker exec -i tinyflow-test-pg psql -a "postgresql://tinyflow_worker:proof-worker-pw@172.17.0.2:5432/tinyflow_proof" < worker.sql
SELECT count(*) FROM credentials;
ERROR:  permission denied for table credentials
SELECT token_hash FROM webhooks;
ERROR:  permission denied for table webhooks
SELECT name, kind, key_id, allowed_hosts, length(encrypted_secret) AS sealed_bytes FROM credential_for_run('$RUN6', 'shop_api');
   name   |  kind  |      key_id      |  allowed_hosts   | sealed_bytes
----------+--------+------------------+------------------+--------------
 shop_api | apiKey | 6bba83f5289053ff | {127.0.0.1:3443} |          453
(1 row)

SELECT name FROM credential_for_run('$RUN6', 'nope');
 name
------
(0 rows)

SELECT count(*) AS log_records FROM step_logs;
ERROR:  permission denied for table step_logs

$ docker exec -i tinyflow-test-pg psql -a "postgresql://postgres:test@localhost:5432/tinyflow_proof" < owner.sql
SELECT name, kind, key_id, allowed_hosts, left(encode(encrypted_secret, 'base64'), 24) || '…' AS envelope FROM credentials;
   name   |  kind  |      key_id      |  allowed_hosts   |         envelope
----------+--------+------------------+------------------+---------------------------
 shop_api | apiKey | 6bba83f5289053ff | {127.0.0.1:3443} | AQGABf+mQS/NCkT7siN2LjH8…
SELECT position('sk_live' IN encode(encrypted_secret, 'escape')) AS secret_in_clear FROM credentials;
 0
SELECT trigger_source, count(*) FROM runs GROUP BY 1;
 webhook | 8
```

The worker's role reaches `credentials` and `webhooks` not at all and `step_logs` only to write (it may `INSERT`, as F22 says); the function hands it one sealed credential for a run's owner, 453 bytes it can open only with the private key, and nothing for a name the owner does not have. The owner of the tables sees the envelope and no part of the secret in the clear. Eight runs, all started by webhook, all `succeeded` at the end:

```text
$ curl -b cookies.txt "http://localhost:3100/api/runs?workflowId=$WF"
$RUN7 v2 succeeded      $RUN6 v2 succeeded      $RUN5 v2 succeeded      $RUN4 v2 succeeded
$RUN3 v1 succeeded      $RUN2 v1 succeeded      $RUN1 v1 succeeded      $RUN_S v1 succeeded
```

Afterwards the three processes were stopped, `tinyflow_proof` was dropped, and the container stopped.

### What the walk-through measured

No benchmark was run for this phase: the plan asked for none, and the costs that matter are the waits the design chose. The times below are read from the captured output, on one machine with everything on `localhost`.

| What | Measured | Set by |
| --- | --- | --- |
| A run of six steps with a 2 s delay, start to `succeeded` | 2.41 s | the delay; the rest is 0.4 s |
| A 500 to the retry's request | 0.72 s (due after 0.47 s) | a first delay of 1 s with full jitter |
| A request lost with its worker to the request sent again | 30.1 s | the lease of 30 s, not renewed by a dead worker |
| `resume_at` of a delay to the next step created, after a worker restart | 71 ms | the worker's poll |
| `202` of "Retry step" to the retried request at the target | about 0.15 s | the worker's poll |
| The whole suite with a database (4,520 tests) | 73 s | the database package 30 s, the API 21 s, the worker 19 s |
| The fault suite alone (10 tests) | about 10 s | its waits are real: a lease of 3 s, a `Retry-After` of 1 s |

- **The lease is the price of a crash.** A step whose worker dies mid-request waits the whole lease before another worker takes it; a shorter lease would make that faster and renewals more frequent. 30 s was kept.
- **Everything else is sub-second**, including the round trip through the API, the database, the worker, the target, and back.

---
## 4. Rules, and how to run things

### Rules the work was done under

Unchanged from [PHASE_3_HANDOFF.md §4](PHASE_3_HANDOFF.md#4-rules-and-how-to-run-things), and the working agreement for what follows until Anaïs changes them:

- **Decisions before code.** F1–F16 were answered with the plan on 2026-12-10; F17–F36 were recommended in it and approved in groups as the steps reached them (the last three on 2026-12-16); F37–F56 were raised before or after a step, each with a recommendation, and approved before the code that rests on them. **Phase 5 needs a plan of its own, approved before any code.**
- **Test first.** Features are built completely; no stubs. Where a test could not fail first, the step's note says so.
- **One step at a time, with a check-in after each,** and a "Done" note under the step's heading in the plan, with every judgment call, the test counts, and a mutation check (each mechanism broken, noticed, and taken back).
- **Commits are made by Anaïs.** Nothing is staged, unstaged, or committed on their behalf. Run `git status` and `git log` before saying anything about commit state. Re-read a file before editing it.
- **All documentation goes in `docs/`.** [database-diagram.md](database-diagram.md) is updated in the same change as a migration; that was kept for `009` to `015`.
- **Tests live in `src/__tests__/` of each package,** test-only helpers too (`faults.ts`, `https-test-server.ts`). `packages/database/src/testing.ts` is the one exception.
- **The Docker stack is not touched,** and `TEST_DATABASE_URL` must never point at its database. Tests use a throwaway container that is stopped after each step.
- **No maximum number of nodes** (decided on 2026-12-02).
- **Security rules of the credentials design,** checked by tests: no response and no log line contains a secret; `apps/api` never imports the opening entry of `@tinyflow/credentials` or names the private key; the API's role cannot read `encrypted_secret`; the worker's role has no privilege on `credentials` and reads through `credential_for_run`; the keys never enter the database or the image.

### How to run things

As in Phase 3, from the repository root:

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

- **A node needs `credentials` in its context.** `NodeExecutionContext.credentials` is required; a test that calls `execute` by hand gives it a resolver (the worker's tests have one that answers a fixed secret, and one that refuses).
- **A node's failure needs a category.** `TinyFlowError` takes `category` where it took `retryable`; `classifyError` gives `unknown` to an error without one, and the default policy does not retry `unknown`. A test that expects a retry names a transient category.
- **Times come from the database.** `retry_at`, `resume_at`, and `available_at` are `NOW()` plus a delay; a test that checks them reads the database's clock (`SELECT NOW()`), not `Date.now()`. `worker.test.ts` pins the worker's own timing (renewals, the attempt's limit) with fake timers.
- **A worker in a test is one with a lease of a few seconds.** The integration tests pass `leaseSeconds: 3` where a lease has to run out; the fault suite waits for real, about ten seconds in all.
- **The seams of the fault suite** are in `apps/worker/src/__tests__/faults.ts`: `cuttablePool(pool)` (every statement rejects while it is cut), `storeFailingAt(store, method, when)` (one method of the worker's store fails at a named point). The https server of the worker's tests (`https-test-server.ts`) takes a handler and a script of answers (`hang`, `200`, `429`, `500`) and records every `Idempotency-Key`.
- **A test that sends a credential over the network** uses that https server with its self-signed certificate for `localhost` and `127.0.0.1`, and the test file sets `NODE_TLS_REJECT_UNAUTHORIZED=0` for its own process; it reaches the server through an exception of `HTTP_ALLOWED_PRIVATE_HOSTS` handed to `createHttpRequestNode`.
- **A new table follows the Phase 3 list** ([PHASE_3_HANDOFF.md §5](PHASE_3_HANDOFF.md#5-starting-points-for-phase-4)), and two new rules from this phase: a privilege per column is granted as such and tested in `roles.test.ts` by column; a function for one role is created in the order of migration `007`. `catalog.test.ts` now lists fourteen tables and seven functions.
- **The full suite takes about 73 seconds** on this machine; the database package alone 30 seconds. `roles.test.ts` ("a second database on the same server") ran into its 5-second timeout once under the load of the whole database suite (step 10) and has passed in every full run since.

### Repeating the walk-through

With the throwaway container running, from the repository root. The passwords are examples; a role password needs 8 or more characters from `A–Z a–z 0–9 - . _ ~`. The scripts named below are not in the repository; what each did is in [the walk-through](#the-walk-through) closely enough to write them again.

```bash
docker exec tinyflow-test-pg psql -U postgres -c "CREATE DATABASE tinyflow_proof"

DATABASE_URL=postgres://postgres:test@localhost:55432/tinyflow_proof \
TINYFLOW_API_DB_PASSWORD=proof-api-pw TINYFLOW_WORKER_DB_PASSWORD=proof-worker-pw \
TINYFLOW_ADMIN_USERNAME=admin TINYFLOW_ADMIN_PASSWORD=proof-admin-pw \
	pnpm --silent --filter @tinyflow/cli run setup

pnpm --silent --filter @tinyflow/cli run credentials-keygen > proof-keys.env

# the target: an https server on 127.0.0.1:3443 (target.mjs), with the certificate and key of
# apps/worker/src/__tests__/https-test-server.ts written to two files
TARGET_KEY_FILE=key.pem TARGET_CERT_FILE=cert.pem node target.mjs

# shell 1
cd apps/api
set -a; . ../../proof-keys.env; set +a; unset CREDENTIALS_PRIVATE_KEY
API_DATABASE_URL=postgresql://tinyflow_api:proof-api-pw@localhost:55432/tinyflow_proof COOKIE_SECURE=false \
PORT=3100 HTTP_ALLOWED_PRIVATE_HOSTS=127.0.0.1:3443 node --import tsx src/main.ts

# shell 2
cd apps/worker
set -a; . ../../proof-keys.env; set +a; unset CREDENTIALS_PUBLIC_KEY
WORKER_DATABASE_URL=postgresql://tinyflow_worker:proof-worker-pw@localhost:55432/tinyflow_proof \
HTTP_ALLOWED_PRIVATE_HOSTS=127.0.0.1:3443 NODE_TLS_REJECT_UNAUTHORIZED=0 node --import tsx src/main.ts

# shell 3: parts 2 to 6 (part1.sh … part5.sh), then psql as each role
docker inspect -f "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}" tinyflow-test-pg
docker exec -i tinyflow-test-pg psql -a "postgresql://tinyflow_api:proof-api-pw@<that address>:5432/tinyflow_proof" < api.sql

# part 6: a second pair, the API restarted with its public key, then
DATABASE_URL=postgres://postgres:test@localhost:55432/tinyflow_proof \
CREDENTIALS_OLD_PRIVATE_KEY=<old private> CREDENTIALS_NEW_PUBLIC_KEY=<new public> \
	pnpm --silent --filter @tinyflow/cli run credentials-reseal
# then the worker restarted with the new private key

# afterwards, with the three processes stopped
docker exec tinyflow-test-pg psql -U postgres -c "DROP DATABASE tinyflow_proof"
```

- **Killing the worker** is `taskkill //F //PID <pid>` on Windows (`kill -9` elsewhere); the PID of the worker is the `node --import tsx src/main.ts` process that is not listening on the API's port. For the request case, set the target's script to `["hang", 200]` first and kill within the 5-second timeout of the node; for the delay case, publish a version whose delay is long enough to kill during it (20 seconds in the walk-through).
- **A signed request** needs the HMAC-SHA256 of the exact body with the secret, as hex, in `X-Signature: sha256=<hex>`; `node -e 'console.log(require("crypto").createHmac("sha256", process.argv[1]).update(process.argv[2]).digest("hex"))' <secret> '<body>'` is enough.
- **`psql` has to reach the server through the container's address,** not through `localhost` or `-U`: from inside the container those connect without a password, and `-U tinyflow_api` would prove less.
- **The two roles belong to the server, not to the database.** The wizard sets their passwords for the whole throwaway server, and a run of the database tests sets them to the tests' password again. Run one or the other.
- **The cookie, the limit of ten failed logins, and the port** are as in [PHASE_2_HANDOFF.md](PHASE_2_HANDOFF.md#repeating-the-walk-through); the API ran on 3100 here.

---
## 5. Starting points for Phase 5

Phase 5 is the visual product ([spec.md §14](spec.md#14-roadmap)): a React Flow editor, a node palette, a configuration inspector, validation feedback, run history and step traces, as a client of the API and adding no workflow logic of its own. Nothing of it is planned in detail, decided, or built. `apps/web` is a placeholder, and `pnpm build` still ends with an error there.

**What the API already carries for the editor.** Each was put there in Phase 4 so that the editor needs no new route for it:

1. **The node catalog** (`GET /api/node-types`): nine kinds, each with `category` (`trigger`, `transform`, `control`, `utility`, `action`), `ports`, a JSON Schema of its config, `defaultRetry`, and `secretFields` (where a credential may be chosen). The rules the JSON Schema cannot express are listed in [system-design.md §11.5](system-design.md#115-node-catalog).
2. **Validation errors with a place.** Every error names a `nodeId` or an `edgeId`; the four new codes (`INVALID_RETRY_POLICY`, `CREDENTIAL_NOT_ALLOWED`, `CREDENTIAL_NOT_FOUND`, `CREDENTIAL_HOST_NOT_ALLOWED`) attach to a node like the rest. `POST /api/workflows/validate` validates an unsaved definition with the user's credentials.
3. **The trace of a run.** Steps with `status` (`waiting` included) and `resumeAt`; attempts with `errorCategory` and `retryAt`; `GET /api/runs/:runId/logs` with `stepId` and `level` filters, paged; `failedStep` on the run. An abandoned attempt (`ATTEMPT_ABANDONED`) and a retried step (attempt numbers that continue) are told apart by the records alone.
4. **Actions on a run:** cancel, rerun, and "Retry step" on a `failed_terminal` step of a `failed` run, each answering the run's summary.
5. **Webhooks:** the workflow's record says whether a token and a secret exist (`webhook: { createdAt, rotatedAt, hasSecret }`) and whether the workflow is `active`; the token and the secret are shown once, by the routes that make them.
6. **Credentials:** `GET /api/credentials` (name, kind, hosts, dates) is what a picker lists; the form of [system-design.md §12.2](system-design.md#122-credentials) ("C4: why hosts, and what the user sees") describes what the create and edit forms ask for, and that the name cannot change.

**To decide in the plan of that phase, because of what Phase 4 built:**

1. **Same-origin.** The API sends no CORS headers (decided in Phase 2); the web app reaches it through a same-origin proxy. The webhook receiver is under `/api/hooks` and must stay reachable without a session through whatever proxy is chosen.
2. **What the inspector shows of a reopened run.** `reopened_at` and `trigger_source` are stored and not in any record ([system-design.md §11.7](system-design.md#117-endpoints-of-phase-4-and-later-phases), "Later phases"). Adding them is a schema change in `packages/schemas` and one line in two queries.
3. **The order of steps in a trace.** Steps created together have the same `createdAt` and come in no graph order (found in the walk-through); the editor has the definition and can sort by it.
4. **A warning on writes without idempotency.** The HTTP Request node sends `Idempotency-Key` by default; a node that switches it off, or a service known not to honor it, could carry a warning in the inspector (left to the editor in F14 and in [system-design.md §9](system-design.md#what-is-guaranteed-about-side-effects)).
5. **The definition a test run executed** is not reachable through any route (a Phase 2 point, still open in §11.7).
6. **Secrets in the editor.** A credential is chosen by name into a header's text (`Bearer {{ credentials.<name> }}`); the editor never sees a secret and has nothing to hide. A form field for a credential is a text field with a picker, and `secretFields` says which fields get one.

**What Phase 4 leaves in place:**

- **The price of a crash is the lease** (30 s) and nothing else: an attempt lost with its worker is tried again without counting, up to three times.
- **Every refusal of the node has a code and a category**, and the category decides the retry. A new node of a later phase states a category on its errors or gets `unknown`, which is not retried.
- **A new kind of node** declares `category`, `ports`, `configSchema`, and as needed `references`, `secretFields`, `credentialProblems`, and `defaultRetry`; `registerBuiltinNodes` is the one list. A kind that selects no port on purpose (as the Filter does) is supported by the executor and the planner.
- **A new kind of credential** is an entry in the registry of `packages/credentials` with its own fields and its own way of being attached to a request; the table, the envelope, and the existing rows do not change (C7).
- **The worker's methods state no user** and take none; the API's take `ownerId` first and run in `asUser`. `statedUser.test.ts` lists them.
- **Settings are read once at startup** (`apps/api/src/config.ts`, `apps/worker/src/config.ts`); a value that cannot be read stops the service. Both say at startup what is set of `HTTP_ALLOWED_PRIVATE_HOSTS` and the credentials key.

**The files Phase 5 builds on,** beyond those of [PHASE_3_HANDOFF.md §5](PHASE_3_HANDOFF.md#5-starting-points-for-phase-4):

| File | What it provides |
| --- | --- |
| `packages/schemas/src/api.ts` | Every request and response shape of the API, including the credential, webhook, log, and retry routes, and `ApiErrorCodeSchema` with all 26 codes. The web app parses the same shapes. |
| `packages/schemas/src/workflow.ts` | `NodeDefinition`, `NodeExecutionContext`, `NodeResult`, `RetryPolicySchema` and its bounds, `ErrorCategorySchema`, `StepStatusSchema` (with `waiting`), `KnownCredential`, `CredentialResolver`. |
| `packages/engine/src/graph.ts` | `validateWorkflow(definition, registry, { credentials? })`; the error codes; `findCredentialNames`. |
| `packages/engine/src/retry.ts` | `resolveRetryPolicy`, `retryDelayMs`, `shouldRetry`: pure, with the random source passed in. |
| `packages/nodes/src/index.ts` | `builtinNodes`, `registerBuiltinNodes(registry, options?)`, the shared condition of If / Else and Filter. |
| `packages/nodes/src/httpRequest.ts`, `httpAddress.ts`, `httpClient.ts` | The HTTP Request node, the address rules, the `undici` agent with the checked lookup. `createHttpRequestNode({ allowedPrivateHosts, resolveName })`. |
| `packages/credentials/src/` | `seal`, `open`, `readSealingKey`, `readOpeningKey`, `generateKeyPair`, `normalizeAllowedHosts`, `isAllowedDestination`, the kind `apiKey`. Two entries: the API imports only the sealing one. |
| `packages/database/migrations/009_…` to `015_…` | The seven migrations of the phase; `011` and `014` are the pattern for a table with policies and column privileges, `013` and `014` for a function of one role. |
| `packages/database/src/queries.ts` | The worker's nine methods; the owner-scoped methods for logs, webhooks, credentials, and `retryStep`; `settleUnfinishedSteps` and the marks of F55. |
| `apps/worker/src/worker.ts`, `stepLog.ts`, `credentials.ts`, `config.ts` | The loop with concurrency, renewal, the attempt's limit, and shutdown; the log of an attempt; the credential resolver and the scrubbing; the five settings. |
| `apps/api/src/hooks.ts`, `webhooks.ts`, `credentials.ts`, `runs.ts` | The receiver; the token and secret routes; the credential routes; the logs and retry routes. |
| `apps/worker/src/__tests__/faults.ts`, `faults.integration.test.ts`, `https-test-server.ts` | The fault seams, the ten whole-run fault tests, the https server with a script of answers and a record of keys. |

After Phase 5, the roadmap continues with Phase 6 (scheduling, the page for managing credentials, a test of a credential's connection, metrics and readiness, deployment).

---
## 6. The decisions and what the steps found

The scope of each step and its "Done" note are in [PHASE_4_PLAN.md §3](PHASE_4_PLAN.md#3-steps) and are not copied here. All 56 decisions were approved as recommended; the alternatives are in [PHASE_4_PLAN.md §2](PHASE_4_PLAN.md#2-decisions-needed-before-coding). Grouped by when they were answered:

| # | Question | Decision |
| --- | --- | --- |
| F1–F16 (2026-12-10, with the plan) | The shape of the phase and the open points of §12.2 and the Phase 3 handoff | One plan, twelve steps; the Filter and "Retry step" in this phase; a webhook authenticated by a token in the URL and an optional HMAC; a retry policy per kind with a node override; a non-2xx fails the step unless switched off; exceptions to the address rules as exact `host:port` pairs; no connection test of a credential; the wizard prints the key pair and re-seals; limits per workflow on webhook runs; five jobs per worker; no `env.*`; the port is part of a credential's host; `Idempotency-Key` by default on writes; step logs hold the node's records and the worker's decisions; a run is `waiting` for a timer or a backoff. |
| F17–F19 (2026-12-10) | Retries | Error categories beside codes, defaults (`httpRequest` 3 attempts, every other kind 1; replaces D9 of Phase 1) and bounds; an attempt lost with its worker does not count, up to 3; the database's clock for retry times, `Retry-After` honored, a run lives 30 days. |
| F37–F43 (2026-12-10, before step 1) | The details of retries | The categories of the errors that exist, plus `abandoned` and `expired`; `category` replaces `retryable`; `retryOn` may name any category but three; a storage error while loading is not a failure of the step; bounds checked by the validator (`INVALID_RETRY_POLICY`); `defaultRetry` in the catalog; `RUN_LIFETIME_EXCEEDED` keeps the original message, and `009` fills the category of old attempts. |
| F20, F21 (2026-12-11) | Leases and waiting | Renewal every third of the lease, a cancel that reaches the node, an attempt's limit of 5 minutes, `RUN_NOT_VISIBLE`; a Delay parks its step as `waiting` with `resume_at`, and the node is not called again. |
| F22 (2026-12-13) | Step logs | `step_logs`, written in batches, 100 records of the node per attempt, a write that fails never fails the step; `GET /api/runs/:runId/logs`. |
| F23–F25 (2026-12-14) | The HTTP Request node | `undici` with the checked lookup; config, output, limits, the category `action`; `http` and `https` to globally reachable addresses only, every redirect checked. |
| F44 (2026-12-14, after step 4) | A slow sanitizer | `sanitizeLogMessage` cuts to 4,000 characters before the patterns run. |
| F45–F53 (2026-12-14, before step 5) | The details of the node | `undici` 8 and Node ≥ 22.19; `retryAfterMs` on the error; the API reads the exceptions too, for publish; every non-public range refused and IPv6 forms read through; seven error codes with their categories; a failed status logs the body and stores none of it; the redirect rules of the fetch standard; URLs with credentials refused, certificates always verified; `idempotencyKey: { enabled, header }`. |
| F26–F30 (2026-12-14) | Credentials | RSA-OAEP wrapping an AES-256-GCM key, two variables, two commands, `503` without a key; `packages/credentials`, `kind`, column privileges; `secretFields`; row locks for delete against publish; `credential_for_run` and scrubbing by value. |
| F31–F33 (2026-12-15) | Webhooks | The `webhooks` table and `webhook_lookup`; the signature read as the trigger's config says; the receiver's answers in order, `active`, `trigger_source`, limits of 60 a minute and 100 unfinished. |
| F34–F36 (2026-12-16) | Retry step, faults, Filter | `POST …/steps/:stepId/retry` reopens the run and revives what the failure closed; faults injected at seams in the suite, processes killed in the walk-through; a Filter that stops succeeds with no port. |
| F54–F56 (2026-12-16, before step 10) | The hard cases of a retry | A step that completed after its run failed records its plan as rows born closed; `closed_from`, `reopened_at`, `attempts_before_retry`; a second failed step fails the run again. |

What the steps found, beyond what the decisions foresaw (each in the "Found, not changed" of its note, with the exception of the first three, which were changed):

- **`sanitizeLogMessage` took time that grew with the square of the length** (step 4): 35 s for 200,000 word characters, which held the worker's event loop and with it every renewal. Fixed by F44 in step 5; `sanitizeErrorMessage` and `cleanMessage` still cut before they redact, which can leave a quoted value open at the cut.
- **`runs.trigger_source` needed its default** (step 8): dropping it broke every raw insert of a run in the tests and the seeding helpers. The application states the source with every insert; a row written without one is a manual start.
- **The `in_use` answer of a delete carries the credential's name** (step 7), so that the `409` can name it; found when the database suites ran.
- **A storage error while a step's data is loaded was a failure of the step** under the categories of F17 (step 1), which would have failed a Set node for good because one query failed; F40 made it a lost attempt instead.
- **`renewLease` by the token renews a lease that has ended** (step 2), as F20 is worded; the worker's own clock is what stops a node, so its idea of the lease ends no later than the database's.
- **A worker lost between a node's `wait` and `parkStep` starts the duration again** (step 3): the one way a Delay repeats.
- **Log writes are not fenced** (step 4): a worker that lost its job still writes the records its attempt collected, and they can follow the next attempt's in `id` order.
- **`checkRole` does not see a privilege granted per column** (step 6); `roles.test.ts` tests the columns instead.
- **A row lock works with privileges per column** on PostgreSQL 16 (step 6, checked before the code): `FOR SHARE` to `FOR UPDATE` all work for the API's role on `credentials`, while `SELECT *` and `RETURNING *` are refused.
- **A publish holds the credentials it names for its whole transaction** (step 7), so a delete waits for it.
- **`requireJsonBody` lets a `POST` without a body through** (step 8), which the receiver and the empty-body `PUT` of the secret rely on.
- **With two triggers the validator does not say which nodes are unreachable** (step 9): the reachability check needs one trigger.
- **`roles.test.ts` ran into its timeout once** under the load of the whole database suite (step 10) and has passed in every full run since; the database grows a migration per step.
- **`runOnce()` rejects on a storage failure** where the loop logs it (step 11): as documented, and right for a test harness. Full jitter makes a retry's wait anything from zero to the delay, so the backoff test pins the random source.
- **Four of the eleven fault tests failed at their first run for a wrong expectation of mine** (step 11), none for a fault of the system; the mutation check then found one assertion too weak (a renewal that fails once) and it was strengthened.
- **In the walk-through** (step 12): skipped rows created together come out of the step list in no graph order; the payload of a webhook run keeps the sender's `host`, `user-agent`, and `content-length`; an End node without a name has `nodeName: null`; the worker's record of a terminal failure says "Step failed" without saying that it will not be retried; `psql -a` interleaves its errors as in Phase 3; a dead worker's step waits the whole lease. Nothing was found wrong.

---

## 7. Still open

From this phase:

- **The Phase 4 review,** with the calls of [section 2](#the-judgment-calls).
- **The Docker stack** was not rebuilt or run with any of this ([Reviewer action](#reviewer-action-on-the-docker-stack)). The upgrade notes in the README and above, the image's Node.js version among them, were written and not run.
- **No upgrade of a database with data was made by hand.** The migration tests (`migration-009` to `migration-015`) build a database from the migrations before and migrate it with rows; the walk-through started from an empty database. How long `009` and `014` take on a large database was not measured.
- **No real service was called.** The target of the walk-through and the server of the tests are TinyFlow's own, with a self-signed certificate under `NODE_TLS_REJECT_UNAUTHORIZED=0`. The node verifies certificates by default, and no public certificate has been verified by it yet. A first call to a real API, with its real idempotency behaviour, is a thing to do once.
- **`sanitizeErrorMessage` and `cleanMessage` cut before they redact** (step 5): a quoted value or the password of a URL that the cut leaves open is not redacted there, in a case that takes earlier redactions to shorten the head enough. The log path was fixed (F44); these two were not.
- **`node:22-alpine` floats** in the `Dockerfile`; a cached image older than 22.19 needs `--pull`.
- **No cap on credentials per user,** and the list has no pages.
- **`WORKER_CONCURRENCY` above the pool's 10 connections** queues on the pool without a warning.
- **Not shown by the API:** `reopened_at`, `trigger_source`, and the definition a test run executed ([system-design.md §11.7](system-design.md#117-endpoints-of-phase-4-and-later-phases), "Later phases").
- **What Phase 4 does not do** is not open, and is repeated here so that it is not mistaken for something left out: it does not make an external action happen exactly once; a destination that ignores the idempotency key may act twice after a crash ([system-design.md §9](system-design.md#what-is-guaranteed-about-side-effects)). It does not test a credential against its service, store any kind but an API key, or do OAuth (F8, C7, C10). It does not sign webhooks over a timestamp or accept bodies that are not JSON (F32, F33). It does not restrict the HTTP Request node to an allowlist of hosts for the whole installation (Phase 6).

From before, unchanged and not blocking:

- The Phase 3 review ([PHASE_3_HANDOFF.md §2](PHASE_3_HANDOFF.md#2-what-to-review)) and the Phase 2 review ([PHASE_2_HANDOFF.md §2](PHASE_2_HANDOFF.md#2-what-to-review)), and what their walk-throughs do not show: a cancel that answers `202`, and a real TLS connection to PostgreSQL.
- The review of the Phase 1 judgment calls ([PHASE_1_NODE_HARDENING.md §4](PHASE_1_NODE_HARDENING.md#4-implementation-notes)).
- The Docker verification of Phase 1 ([PHASE_1_HANDOFF.md](PHASE_1_HANDOFF.md#1-verify-the-docker-stack-the-one-open-success-criterion)), which the reviewer action above would also settle.
