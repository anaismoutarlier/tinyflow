# TinyFlow Phase 1 Completion Handoff

**Status:** 85% complete — setup, auth, Docker packaging, and unit tests done. Final engine work remains.

**Last Updated:** 2026-11-24 (after setup wizard + auth hardening + Docker verification)

---

## ✅ What's Complete This Round (Beyond Original Scope)

These were added to unblock Phase 1 engine work:

### Setup Wizard (`apps/cli`) — Production-Ready

- **Non-interactive mode:** Reads `DATABASE_URL` / `TINYFLOW_ADMIN_USERNAME` / `TINYFLOW_ADMIN_PASSWORD` from env, creates admin
- **Interactive mode:** Prompts for DB URL, username, masked password with confirmation and validation (min 8 chars)
- **Idempotent:** Re-runs print "already initialized" and exit 0 (closes the TOCTOU race the old `POST /bootstrap` had)
- **Runs migrations first:** `002_sessions.sql` migration included
- **Files:** `apps/cli/src/setup.ts`, `apps/cli/src/main.ts`, tests in `setup.test.ts` (8 tests, all passing)

### Auth Hardening

- **bcryptjs (cost 12)** in new `packages/auth`: `hashPassword()`, `verifyPassword()`, `DUMMY_PASSWORD_HASH`
- **DB-backed sessions** (`sessions` table, migration 002): httpOnly cookies, Secure flag configurable, SameSite=Lax
- **SessionStore class:** `create()`, `validate()`, `destroy()`, `deleteExpired()`
- **Login endpoints:** `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`
- **Central error handler:** No `String(error)` leaks; generic 500 "Internal server error"
- **Timing-safe login:** Dummy bcrypt compare on unknown user so usernames can't be enumerated
- **Files:** `packages/auth/src/password.ts`, `session-store.ts`, `apps/api/src/auth.ts`
- **Removed:** `apps/api/src/bootstrap.ts` (replaced by CLI wizard)
- **Tests:** 12 auth tests + 10 API tests, all passing

### Docker Compose Packaging

- **Dockerfile:** Multi-stage node:22-alpine, corepack pnpm, runs containers via `tsx` (TypeScript directly)
- **docker-compose.yml:**
    - `postgres` service with named volume `tinyflow-pgdata` and healthcheck
    - `setup` service (profile-gated, run via `docker compose run --rm setup`)
    - `api` and `worker` services with `depends_on: service_healthy`
    - Environment wiring from `.env`
- **.env.example:** `POSTGRES_USER/PASSWORD/DB`, `DATABASE_URL`, `COOKIE_SECURE`, admin credentials
- **Migration runner:** `packages/database/src/migrator.ts` with advisory locks, tracking table, Windows-safe paths
- **Files:** `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `.env.example`

### Verification (End-to-End Docker Tests)

✅ Setup wizard creates admin + migrations (1st run)  
✅ Setup wizard idempotent (2nd run, says "already initialized")  
✅ Login returns session cookie (httpOnly, SameSite=Lax)  
✅ Protected routes 200 with cookie, 401 without  
✅ Wrong password returns generic 401 (timing-safe)  
✅ POST /bootstrap returns 404 (removed)  
✅ Sessions survive API restart (DB-backed)  
✅ Logout destroys session  
✅ Full `docker compose down && up` preserves data via named volume

---

## 🚧 What Remains for Phase 1 (Critical Path)

The engine work to complete a multi-step workflow end-to-end. All 3 items in the worker loop:

### 1. Downstream Job Creation (Worker → Engine)

**File:** `apps/worker/src/main.ts:124`

**Current:** Empty array; runs never progress past first step.

**What to do:**

```typescript
// Use GraphPlanner to find downstream nodes
const workflow = wfResult.rows[0].definition_json as WorkflowDefinition;
const graph = new GraphPlanner().plan(workflow);
const stepNode = workflow.nodes.find(n => n.id === step.node_id);
const downstreamNodes = graph.downstream(stepNode?.id);

// Create a step execution and job for each downstream node
// (atomic inside completeStep transaction)
const downstreamJobs = [];
for (const downstreamNodeId of downstreamNodes) {
  const stepExecId = /* new UUID */;
  downstreamJobs.push({ step_execution_id: stepExecId });
  // Also insert into step_executions table (or completeStep does this)
}
```

**Tests needed:**

- Single-step workflow (manual trigger → end) completes to succeeded
- Multi-step linear workflow (trigger → set → log → end) all steps executed
- Branching workflow (trigger → ifElse with true/false ports) only selected branch executes

---

### 2. Actual Attempt Count

**File:** `apps/worker/src/main.ts:103`

**Current:** Always `1`, idempotencyKey includes hardcoded `-1`

**What to do:**

1. Query `step_attempts` table: `SELECT COUNT(*) + 1 as next_attempt FROM step_attempts WHERE step_execution_id = $1`
2. Use that in `context.attempt` and `idempotencyKey`
3. Nodes can query `context.attempt` to know which retry they're on

**Tests needed:**

- First attempt: `attempt = 1`
- After retry: `attempt = 2`

---

### 3. Error Classification

**File:** `apps/worker/src/main.ts:140`

**Current:** Always retryable; retryAt = now + 5s for all errors.

**What to do:**

1. Create a function (e.g., `isRetryableError(error: unknown): boolean`):
    - Retryable: timeouts, 5xx from HTTP, DB connection errors
    - Terminal: validation errors, 4xx from HTTP, missing nodes, type errors
2. Use it to decide `retryAt`:
    ```typescript
    const isRetryable = isRetryableError(error);
    const retryAt = isRetryable ? new Date(Date.now() + 5000) : undefined;
    ```

**Tests needed:**

- Retryable error (TypeError from node timeout simulation) is retried
- Terminal error (validation failure) is not retried
- failStep is called with correct retryAt

---

### 4. Crash Recovery Test (High Value, Low LOC)

**File:** New test, e.g., `apps/worker/src/crash-recovery.test.ts`

**What to do:** Integration test (needs real DB; runs only if `TEST_DATABASE_URL` set, like schema test)

```typescript
// Pseudo-test outline:
1. Create a workflow: trigger → 2-step linear path
2. Start run, insert initial job
3. Claim job, execute first step successfully, DON'T complete it yet (block completeStep)
4. Simulate worker crash (don't release lease, don't commit transaction)
5. Wait for lease to expire (via clock mock or real timing)
6. Start a new worker, claim same job (should succeed because lease expired)
7. Verify the job executes once more (not duplicated)
8. Verify no duplicate step execution entries in DB
```

**Why it matters:** Proves durability. The lease token + fencing + SKIP LOCKED prevents two workers from stomping on the same job.

---

## 📋 Remaining API Stubs (Phase 1 → Phase 2 Handoff)

These are marked as TODO but are **not Phase 1 blockers**:

| Endpoint                          | Purpose                  | Phase   |
| --------------------------------- | ------------------------ | ------- |
| `POST /api/workflows`             | Create workflow draft    | Phase 2 |
| `PUT /api/workflows/:id/draft`    | Update draft             | Phase 2 |
| `POST /api/workflows/:id/publish` | Publish a version        | Phase 2 |
| `POST /api/workflows/:id/runs`    | Trigger a run            | Phase 2 |
| `GET /api/runs/:runId`            | Get run status + history | Phase 2 |

For Phase 1 completion, **the worker must execute an end-to-end workflow**, but you don't need REST endpoints — you can test via direct DB inserts (see crash recovery test above).

---

## 🧪 Testing Strategy for Remaining Work

### Unit Tests (No DB)

- **Downstream logic:** Mock GraphPlanner, verify downstream node IDs calculated
- **Attempt count:** Mock step_attempts query result, verify increments
- **Error classification:** Mock different error types, verify retryable flag

### Integration Tests (Real DB, TEST_DATABASE_URL set)

- **Full workflow run:** Insert workflow + run, start worker, verify all steps execute
- **Crash recovery:** Simulate lease expiry, verify job re-claimed and executed once
- **Branching:** True/false condition, verify only one branch executes

### Docker + Compose Tests

- **Existing verification suite already passes** (see ✅ above)
- No new compose tests needed; engine tests run in-container via `docker compose run`

---

## 🎯 Minimal Phase 1 Completion Checklist

After implementing the 3 TODOs + crash recovery test:

- [ ] `pnpm test` — All tests pass (including new multi-step + branching tests)
- [ ] `docker compose run --rm setup` — Migrations + admin created
- [ ] Manual workflow test:
    ```bash
    # Pseudo-commands (after REST endpoints added)
    curl -X POST http://localhost:3000/api/workflows -d '...' # Create trigger → log → end
    curl -X POST http://localhost:3000/api/workflows/{id}/runs # Trigger run
    sleep 5
    curl http://localhost:3000/api/runs/{runId} # Verify status=succeeded, all steps executed
    ```
- [ ] PHASE_1_CHECKPOINT.md updated (remove overclaims about 1.1–1.9, clarify what's actually done)

---

## 📂 File Map: What to Touch

| Phase 1 Work             | Files                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| **Downstream jobs**      | `apps/worker/src/main.ts` (line 124)                                                       |
| **Attempt count**        | `apps/worker/src/main.ts` (line 103) + `packages/engine/src/planner.ts` (if adding helper) |
| **Error classification** | `apps/worker/src/main.ts` (line 140) + possibly new `packages/engine/src/errors.ts`        |
| **Crash recovery test**  | New: `apps/worker/src/crash-recovery.test.ts`                                              |
| **Multi-step test**      | New test cases in `packages/engine/src/planner.test.ts` or `apps/worker/src/main.test.ts`  |

---

## 🔄 Existing Foundations to Reuse

✅ **GraphPlanner** (`packages/engine/src/planner.ts`) — Already has `plan()` method  
✅ **NodeExecutor** (`packages/engine/src/executor.ts`) — Already validates + calls nodes  
✅ **DatabaseClient** (`packages/database/src/queries.ts`) — `completeStep()` already atomic  
✅ **Migrations** — `001_initial.sql` + `002_sessions.sql` both idempotent  
✅ **Worker loop structure** — Job claiming, error handling, fencing all in place

**No major refactors needed.** The 3 TODOs are surgical fixes, not architectural changes.

---

## 💬 Suggested Commit Message

```
chore: complete Phase 1 engine work — multi-step runs and durability

- Implement downstream job creation using GraphPlanner in worker loop
- Track actual attempt count per step execution (query DB on retry)
- Classify errors as retryable vs terminal, schedule retries accordingly
- Add crash recovery integration test (lease expiry + re-claim)
- Verify end-to-end multi-step workflows execute to completion
- Update PHASE_1_CHECKPOINT.md to reflect actual completion state

Closes Phase 1 scope: DAG workflows with durable execution, retries, and
crash recovery via PostgreSQL transactions and lease-based fencing.
```

---

## 🚀 Before Handing Off

**Do NOT commit yet.** This is a handoff; you decide whether to keep the current state unstaged or stash it.

**Current state:**

- Unit tests all pass (59 unit tests + 6 skipped DB-integration tests)
- Docker compose verified end-to-end
- Worker engine loop is **structurally complete** but misses 3 TODOs

**Next person should:**

1. Review this handoff document
2. tackle engine TODOs
3. review existing nodes for stub code (incomplete implementation or hardening e.g. sanitizing or parsing input) — reviewed 2026-11-28: findings, design proposal, and pending decisions in [PHASE_1_NODE_HARDENING.md](PHASE_1_NODE_HARDENING.md); checklist in [PHASE_1_TODO.md](PHASE_1_TODO.md) Part B. That review also found engine gaps this handoff does not list (TODO Part 0).
4. Run `docker compose up` locally to verify the full stack before committing

---

## 📊 Effort Estimate

| Item                 | Effort   | Notes                                     |
| -------------------- | -------- | ----------------------------------------- |
| Downstream jobs      | 1–2h     | Query logic + test                        |
| Attempt count        | 30 min   | DB query + increment                      |
| Error classification | 1h       | Type matching + tests                     |
| Crash recovery test  | 2h       | Integration test setup + assertions       |
| Update docs          | 30 min   | PHASE_1_CHECKPOINT.md, README             |
| **Total**            | **5–6h** | Mostly writing tests; core logic is small |

---

## 🎓 Key Concepts Demonstrated by Remaining Work

1. **Graph traversal:** Using planner to find downstream nodes (DAG breadth-first search)
2. **Atomic transactions:** Downstream jobs created inside completeStep transaction (all-or-nothing)
3. **Retry logic:** Differentiating retryable vs terminal errors (operational maturity)
4. **Durability:** Lease tokens + fencing preventing duplicate execution after crash (the whole point of TinyFlow)

After this, Phase 2 (HTTP node, webhooks, delays, retries on 5xx) is straightforward — it plugs into the same execution loop.
