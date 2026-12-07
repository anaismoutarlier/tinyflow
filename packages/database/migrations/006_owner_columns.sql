-- 006_owner_columns.sql
-- An owner on every table that holds a user's data. Until here only workflows
-- (and sessions and credentials) said whose they are; a draft, a version, a
-- run, a step were somebody's through the workflow they hang off. From here
-- on each row says it itself, so that row-level security (migration 008) can
-- decide about a row by looking at that row alone.
--
-- The owner of a row is the owner of the row it hangs off, and the database
-- holds it to that: beside each foreign key that names the parent there is
-- now one that names the parent and its owner. This is how migration 004 ties
-- a run to the workflow of its version.
--
-- A later migration that adds a table with a user's data gives it an owner_id
-- and a key of this kind.

ALTER TABLE workflow_drafts ADD COLUMN IF NOT EXISTS owner_id UUID;
ALTER TABLE workflow_versions ADD COLUMN IF NOT EXISTS owner_id UUID;
ALTER TABLE draft_snapshots ADD COLUMN IF NOT EXISTS owner_id UUID;
ALTER TABLE trigger_deliveries ADD COLUMN IF NOT EXISTS owner_id UUID;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS owner_id UUID;
ALTER TABLE step_executions ADD COLUMN IF NOT EXISTS owner_id UUID;
ALTER TABLE step_attempts ADD COLUMN IF NOT EXISTS owner_id UUID;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS owner_id UUID;

-- Existing rows get the owner of their workflow, from the top down: a step
-- takes it from its run, an attempt and a job from their step.
UPDATE workflow_drafts c SET owner_id = w.owner_id FROM workflows w WHERE w.id = c.workflow_id;
UPDATE workflow_versions c SET owner_id = w.owner_id FROM workflows w WHERE w.id = c.workflow_id;
UPDATE draft_snapshots c SET owner_id = w.owner_id FROM workflows w WHERE w.id = c.workflow_id;
UPDATE trigger_deliveries c SET owner_id = w.owner_id FROM workflows w WHERE w.id = c.workflow_id;
UPDATE runs c SET owner_id = w.owner_id FROM workflows w WHERE w.id = c.workflow_id;
UPDATE step_executions c SET owner_id = r.owner_id FROM runs r WHERE r.id = c.run_id;
UPDATE step_attempts c SET owner_id = s.owner_id FROM step_executions s WHERE s.id = c.step_execution_id;
UPDATE jobs c SET owner_id = s.owner_id FROM step_executions s WHERE s.id = c.step_execution_id;

-- What the new keys point at: a workflow, a run, and a step, each together
-- with its owner.
ALTER TABLE workflows ADD CONSTRAINT uq_workflows_id_owner UNIQUE (id, owner_id);
ALTER TABLE runs
  ALTER COLUMN owner_id SET NOT NULL,
  ADD CONSTRAINT uq_runs_id_owner UNIQUE (id, owner_id);
ALTER TABLE step_executions
  ALTER COLUMN owner_id SET NOT NULL,
  ADD CONSTRAINT uq_step_executions_id_owner UNIQUE (id, owner_id);

-- Each new key deletes as the key beside it does: what goes with its workflow,
-- run, or step still goes with it, and a run still stands in the way of
-- deleting its workflow. None of them follows a change of owner: a workflow
-- cannot be handed to another user while rows hang off it, and nothing in
-- TinyFlow does that.
ALTER TABLE workflow_drafts
  ALTER COLUMN owner_id SET NOT NULL,
  ADD CONSTRAINT workflow_drafts_same_owner FOREIGN KEY (workflow_id, owner_id) REFERENCES workflows(id, owner_id) ON DELETE CASCADE;
ALTER TABLE workflow_versions
  ALTER COLUMN owner_id SET NOT NULL,
  ADD CONSTRAINT workflow_versions_same_owner FOREIGN KEY (workflow_id, owner_id) REFERENCES workflows(id, owner_id) ON DELETE CASCADE;
ALTER TABLE draft_snapshots
  ALTER COLUMN owner_id SET NOT NULL,
  ADD CONSTRAINT draft_snapshots_same_owner FOREIGN KEY (workflow_id, owner_id) REFERENCES workflows(id, owner_id) ON DELETE CASCADE;
ALTER TABLE trigger_deliveries
  ALTER COLUMN owner_id SET NOT NULL,
  ADD CONSTRAINT trigger_deliveries_same_owner FOREIGN KEY (workflow_id, owner_id) REFERENCES workflows(id, owner_id) ON DELETE CASCADE;
ALTER TABLE runs
  ADD CONSTRAINT runs_same_owner FOREIGN KEY (workflow_id, owner_id) REFERENCES workflows(id, owner_id);
ALTER TABLE step_executions
  ADD CONSTRAINT step_executions_same_owner FOREIGN KEY (run_id, owner_id) REFERENCES runs(id, owner_id) ON DELETE CASCADE;
ALTER TABLE step_attempts
  ALTER COLUMN owner_id SET NOT NULL,
  ADD CONSTRAINT step_attempts_same_owner FOREIGN KEY (step_execution_id, owner_id) REFERENCES step_executions(id, owner_id) ON DELETE CASCADE;
ALTER TABLE jobs
  ALTER COLUMN owner_id SET NOT NULL,
  ADD CONSTRAINT jobs_same_owner FOREIGN KEY (step_execution_id, owner_id) REFERENCES step_executions(id, owner_id) ON DELETE CASCADE;

-- Newest first, with the id as tie-breaker: the order of a user's run list
-- across all their workflows, which until here was sorted for every page.
CREATE INDEX IF NOT EXISTS idx_runs_owner_created ON runs(owner_id, created_at DESC, id DESC);
