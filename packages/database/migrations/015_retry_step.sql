-- 015_retry_step.sql
-- "Retry step": a failed run is reopened at a step that failed for good
-- (PHASE_4_PLAN.md, decisions F3, F34, F54 to F56). Three columns and
-- nothing else: no table, no key, no index, no grant, no policy.
--
--   * runs.reopened_at is when the run was last reopened; the life of a run
--     (F19) counts from it when it is set. NULL for a run that never was.
--   * step_executions.closed_from is the status a step had when the end of
--     its run closed it: pending, running, waiting, or failed_retryable. It
--     is set when a run fails (settleUnfinishedSteps), on the rows a step
--     that completed after the failure leaves below itself (F54), and on a
--     step whose retry was dropped only because the run was over. A retry
--     sets such a step back to where it was and clears the mark. A step a
--     Filter or an If / Else skipped has no mark and stays skipped. NULL for
--     every step from before this migration: a run that failed before it
--     has only its named step reopened.
--   * step_executions.attempts_before_retry is the attempt number the latest
--     retry of the step started after. Attempt numbers continue across a
--     retry, and the retry policy and the cap on abandoned attempts (F18)
--     count the attempts after it. 0 for a step that was never retried.

ALTER TABLE runs ADD COLUMN reopened_at TIMESTAMPTZ;

ALTER TABLE step_executions
  ADD COLUMN closed_from VARCHAR(50)
    CONSTRAINT step_executions_closed_from_check CHECK (closed_from IN ('pending', 'running', 'waiting', 'failed_retryable')),
  ADD COLUMN attempts_before_retry INTEGER NOT NULL DEFAULT 0
    CONSTRAINT step_executions_attempts_before_retry_check CHECK (attempts_before_retry >= 0);
