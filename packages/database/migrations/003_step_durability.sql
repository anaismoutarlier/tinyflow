-- 003_step_durability.sql
-- Constraints and columns the worker relies on to execute steps at-least-once
-- without ever duplicating a step, a job, or an attempt.

-- Stable identifier of a failure (NODE_CONFIG_INVALID, ATTEMPT_ABANDONED, ...),
-- so failures can be grouped without parsing the error text.
ALTER TABLE step_attempts ADD COLUMN IF NOT EXISTS error_code VARCHAR(100);

-- One step per node per run. Downstream steps are created with
-- ON CONFLICT DO NOTHING against this index, which is what makes a repeated
-- "schedule the next steps" harmless.
DROP INDEX IF EXISTS idx_step_executions_run_node;
CREATE UNIQUE INDEX IF NOT EXISTS uq_step_executions_run_node ON step_executions(run_id, node_id);

-- One job per step: a step is either waiting in the queue once or not at all.
CREATE UNIQUE INDEX IF NOT EXISTS uq_jobs_step_execution ON jobs(step_execution_id);

-- Attempt numbers are a per-step sequence.
CREATE UNIQUE INDEX IF NOT EXISTS uq_step_attempts_execution_attempt ON step_attempts(step_execution_id, attempt_no);
