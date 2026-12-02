-- 004_http_api.sql
-- What the HTTP API (Phase 2) needs from the data model: draft revisions,
-- archiving, test runs that execute a snapshot of the draft, runs that know
-- their workflow, and the indexes the lists are paged with.

-- Incremented on every save. A save names the revision it was based on and is
-- refused if the draft has changed since.
ALTER TABLE workflow_drafts ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;

-- Set when a workflow is archived: still readable, no longer editable or startable.
ALTER TABLE workflows ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP WITH TIME ZONE;

-- Every workflow has a draft from here on. A workflow that has none gets a
-- copy of its latest published version, or an empty definition if it was
-- never published.
INSERT INTO workflow_drafts (workflow_id, definition_json)
SELECT
  w.id,
  COALESCE(
    (SELECT v.definition_json FROM workflow_versions v WHERE v.workflow_id = w.id ORDER BY v.version DESC LIMIT 1),
    jsonb_build_object('schemaVersion', 1, 'id', w.id, 'version', 0, 'nodes', '[]'::jsonb, 'edges', '[]'::jsonb)
  )
FROM workflows w
WHERE NOT EXISTS (SELECT 1 FROM workflow_drafts d WHERE d.workflow_id = w.id);

-- The definition a test run executes: a copy of the draft, taken when the run
-- is created and never changed afterwards. Editing the draft while a test run
-- is in progress therefore cannot change what that run does.
CREATE TABLE IF NOT EXISTS draft_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  definition_json JSONB NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- Target of the foreign key that keeps a run and its snapshot in the same workflow.
  CONSTRAINT uq_draft_snapshots_id_workflow UNIQUE (id, workflow_id)
);

CREATE INDEX IF NOT EXISTS idx_draft_snapshots_workflow_id ON draft_snapshots(workflow_id);

-- Same purpose, for runs on a published version.
ALTER TABLE workflow_versions ADD CONSTRAINT uq_workflow_versions_id_workflow UNIQUE (id, workflow_id);

-- A run executes either a published version or a draft snapshot. Its workflow
-- is stored on the run itself, so ownership checks and the run history of a
-- workflow do not have to go through the version or the snapshot.
ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS workflow_id UUID REFERENCES workflows(id),
  ADD COLUMN IF NOT EXISTS draft_snapshot_id UUID,
  ADD COLUMN IF NOT EXISTS rerun_of_run_id UUID REFERENCES runs(id) ON DELETE SET NULL;

UPDATE runs r
SET workflow_id = v.workflow_id
FROM workflow_versions v
WHERE v.id = r.workflow_version_id;

-- Lists are paged by (created_at, id). A row without a creation time would
-- never appear on any page.
UPDATE runs SET created_at = COALESCE(started_at, finished_at, CURRENT_TIMESTAMP) WHERE created_at IS NULL;
UPDATE workflows SET created_at = COALESCE(updated_at, CURRENT_TIMESTAMP) WHERE created_at IS NULL;
ALTER TABLE workflows ALTER COLUMN created_at SET NOT NULL;

-- Whether a run is a test run follows from which of the two references is
-- set; the check makes "both" and "neither" impossible. The two composite
-- foreign keys make it impossible for workflow_id to name a different workflow
-- than the version or snapshot belongs to.
ALTER TABLE runs
  ALTER COLUMN workflow_id SET NOT NULL,
  ALTER COLUMN created_at SET NOT NULL,
  ALTER COLUMN workflow_version_id DROP NOT NULL,
  ADD CONSTRAINT runs_version_xor_snapshot CHECK (num_nonnulls(workflow_version_id, draft_snapshot_id) = 1),
  ADD CONSTRAINT runs_version_same_workflow FOREIGN KEY (workflow_version_id, workflow_id) REFERENCES workflow_versions(id, workflow_id),
  ADD CONSTRAINT runs_snapshot_same_workflow FOREIGN KEY (draft_snapshot_id, workflow_id) REFERENCES draft_snapshots(id, workflow_id);

CREATE INDEX IF NOT EXISTS idx_runs_draft_snapshot_id ON runs(draft_snapshot_id);

-- Newest first, with the id as tie-breaker: the order of the run history of a
-- workflow and of the workflow list of an owner. The second index also covers
-- lookups by owner alone, so the old single-column index goes.
CREATE INDEX IF NOT EXISTS idx_runs_workflow_created ON runs(workflow_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_workflows_owner_created ON workflows(owner_id, created_at DESC, id DESC);
DROP INDEX IF EXISTS idx_workflows_owner_id;
