# Phase 1 Completion — TODO Quick Reference

## The 3 Engine TODOs (In Execution Order)

### 1️⃣ Downstream Job Creation
```
Location: apps/worker/src/main.ts:124
Current:  const downstreamJobs: Array<{ step_execution_id: string }> = [];
          // TODO: Use graph planner to find downstream nodes and create jobs

What:     Query the workflow graph, find next nodes after current step, create jobs for them
Why:      Without this, runs never progress past the trigger; all workflows freeze after 1 step
Effort:   ~1–2h (logic + tests for single-step, linear, branching cases)
Test:     Multi-step workflow end-to-end: trigger → set → log → end (should complete all steps)
```

### 2️⃣ Actual Attempt Count
```
Location: apps/worker/src/main.ts:103
Current:  attempt: 1,  // TODO: get actual attempt count
          idempotencyKey: `${step.run_id}-${step.node_id}-1`,

What:     Query step_attempts table: SELECT COUNT(*) + 1 FROM step_attempts WHERE ...
Why:      First attempt vs retries need to be distinguishable (nodes might behave differently)
Effort:   ~30 min (simple DB query + increment)
Test:     After failStep + retry, next attempt is 2 (not 1)
```

### 3️⃣ Error Classification
```
Location: apps/worker/src/main.ts:140
Current:  const isRetryable = true;  // TODO: implement error classification
          const retryAt = isRetryable ? new Date(Date.now() + 5000) : undefined;

What:     Distinguish retryable errors (timeout, 5xx, DB conn) from terminal (validation, 4xx, missing node)
Why:      Some errors should retry; others are unrecoverable and should fail fast
Effort:   ~1h (type matching + unit tests for error types)
Test:     Retryable error (simulated timeout) → failStep called with retryAt
          Terminal error (missing node) → failStep called with retryAt=undefined
```

---

## The 1 Integration Test (Proves Durability)

### 🔄 Crash Recovery Test
```
Location: New file, e.g., apps/worker/src/crash-recovery.test.ts
What:     Simulate a worker crashing mid-step, verify lease expiry + re-claim works
Why:      Proves fencing + leases prevent duplicate execution (core TinyFlow guarantee)
Effort:   ~2h (DB setup, mock clock or real timing, assertions)
Test:     1. Claim job, start step, block at step completion (simulate crash)
          2. Wait for lease expiry (or mock timer advance)
          3. New worker claims same job, executes it
          4. Verify exactly 1 step execution, no duplicates
```

---

## Suggested Implementation Order

1. **Downstream jobs first** (unblocks workflow progression)
2. **Attempt count second** (small, enables retries to work)
3. **Error classification third** (doesn't block other work, makes retries smart)
4. **Crash recovery test last** (integrates all three; proves they work together)

---

## Files You'll Touch (Minimal)

```
apps/worker/src/main.ts              ← 3 TODOs here (lines 103, 124, 140)
packages/engine/src/planner.ts       ← Extend if adding helper function
apps/worker/src/crash-recovery.test.ts ← NEW file
PHASE_1_CHECKPOINT.md                ← Update when complete
```

---

## Success Criteria

✅ All 59 existing unit tests still pass  
✅ New multi-step workflow test passes (trigger → set → log → end completes)  
✅ New branching test passes (true/false condition, only selected branch executes)  
✅ Crash recovery test passes (no duplicate execution after lease expiry)  
✅ `pnpm test` exits 0 (CI-friendly)  
✅ Docker compose stack still boots and login still works  
