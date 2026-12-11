-- 009_retry_policies.sql
-- Retry policies: an attempt records what kind of failure ended it, and when
-- its step is tried again.
--
-- Until here an attempt said whether it could be retried and nothing more: a
-- status, a code, and a message. Whether a step is tried again is now the
-- answer of its retry policy to the category of the error (a timeout, a
-- refused request, a server that was down), so the category is stored with
-- the attempt, where the trace of a run shows it.
--
-- The time of a retry is set by the database: the worker hands over a delay,
-- and the statement that closes the attempt adds it to its own NOW(). That
-- one time is written here and on the job (jobs.available_at), so a worker
-- whose clock is wrong schedules the same retry as any other.
--
-- Both columns are empty for an attempt that succeeded or is still running,
-- and retry_at for a failure that was not followed by a retry.
--
-- The privileges of the two roles are on the table (migration 005), and so
-- are the policies of row-level security (migration 008): both reach the new
-- columns as they are.

ALTER TABLE step_attempts ADD COLUMN IF NOT EXISTS error_category VARCHAR(50);
ALTER TABLE step_attempts ADD COLUMN IF NOT EXISTS retry_at TIMESTAMPTZ;

-- The attempts that failed before this migration. The category of an error
-- was never recorded, and a code does not say it, with one exception: an
-- attempt that was lost with its worker. Every other failure is 'unknown'.
-- No time of a retry is filled in: the job that held it is long gone.
UPDATE step_attempts
SET error_category = CASE WHEN error_code = 'ATTEMPT_ABANDONED' THEN 'abandoned' ELSE 'unknown' END
WHERE status IN ('failed_retryable', 'failed_terminal')
  AND error_category IS NULL;
