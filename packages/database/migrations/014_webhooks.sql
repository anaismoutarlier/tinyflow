-- 014_webhooks.sql
-- The webhook trigger: a token per workflow, a signing secret beside it, a
-- switch on the workflow, and how a run began.
--
-- A webhook request arrives with a token and without a user, like a login
-- (PHASE_3_HANDOFF.md, point 1; PHASE_4_PLAN.md, decisions F31 to F33). The
-- API finds the workflow and its owner through a function, as it finds a user
-- through login_lookup, and starts the run as that owner.
--
--   * webhooks holds one row per workflow: the SHA-256 of the token, never
--     the token; the signing secret for the signature of F32, when one was
--     set, and when it was set, so that the API can tell that a secret exists
--     without reading it; when the token was made and last made anew. The
--     row has the owner of its workflow, with the key of migration 006, and
--     row-level security with the API's policy. The API may add, change, and
--     remove the row, and read every column but the two secrets: a token is
--     shown once, a secret is compared and never shown.
--   * webhook_lookup(token_hash) answers the workflow, its owner, and the
--     signing secret for one token, for the API's role alone, in the manner
--     of login_lookup: SECURITY DEFINER, search_path pinned, EXECUTE taken
--     from PUBLIC. The worker's role cannot call it.
--   * workflows.active (F33), true by default: false switches the webhook
--     off and nothing else.
--   * runs.trigger_source (F33) records how a run began: manual, test,
--     rerun, or webhook. The limits on webhook starts count on it. Runs from
--     before are filled from what they executed: test for a snapshot, rerun
--     for one that repeats another, manual otherwise. The default stays:
--     the application states the source with every run it inserts, and a
--     row written without one is a manual start.

ALTER TABLE workflows ADD COLUMN active BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE runs
  ADD COLUMN trigger_source VARCHAR(50) NOT NULL DEFAULT 'manual'
    CONSTRAINT runs_trigger_source_check CHECK (trigger_source IN ('manual', 'test', 'rerun', 'webhook'));

UPDATE runs
SET trigger_source = CASE
  WHEN rerun_of_run_id IS NOT NULL THEN 'rerun'
  WHEN draft_snapshot_id IS NOT NULL THEN 'test'
  ELSE 'manual'
END;

CREATE TABLE webhooks (
  workflow_id UUID PRIMARY KEY REFERENCES workflows(id) ON DELETE CASCADE,
  owner_id UUID NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  signing_secret TEXT,
  secret_set_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  rotated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT webhooks_secret_dated CHECK ((signing_secret IS NULL) = (secret_set_at IS NULL)),
  CONSTRAINT webhooks_same_owner FOREIGN KEY (workflow_id, owner_id) REFERENCES workflows(id, owner_id) ON DELETE CASCADE
);

ALTER TABLE webhooks ENABLE ROW LEVEL SECURITY;

CREATE POLICY api_own_rows ON webhooks TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);

GRANT SELECT (workflow_id, owner_id, secret_set_at, created_at, rotated_at) ON webhooks TO tinyflow_api;
GRANT INSERT, UPDATE, DELETE ON webhooks TO tinyflow_api;

-- The workflow of a token, its owner, and its signing secret: no row for a token nobody has.
-- (The hash is compared as the type of the column, CHAR(64), so that the unique index is used; as in 007.)
CREATE OR REPLACE FUNCTION webhook_lookup(p_token_hash TEXT)
RETURNS TABLE (workflow_id UUID, owner_id UUID, signing_secret TEXT)
LANGUAGE sql STABLE
AS $$
  SELECT h.workflow_id, h.owner_id, h.signing_secret FROM webhooks h WHERE h.token_hash = p_token_hash::bpchar
$$;

REVOKE ALL ON FUNCTION webhook_lookup(TEXT) FROM PUBLIC;

DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION webhook_lookup(TEXT) SECURITY DEFINER SET search_path = %I, pg_temp', current_schema());
END
$$;

GRANT EXECUTE ON FUNCTION webhook_lookup(TEXT) TO tinyflow_api;
