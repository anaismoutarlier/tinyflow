-- 005_access_hardening.sql
-- Two roles with the least rights their process needs, so that the API and
-- the worker no longer connect as the role that owns the tables. The owner
-- (the role these migrations run as) is from here on for setup only.
--
-- Roles belong to the whole PostgreSQL server; grants belong to the tables of
-- this schema. The roles are created without a login and without a password:
-- the setup wizard gives them both, from the environment, so that no password
-- is ever written into a migration.
--
-- A later migration that adds a table must write the grants on it, as this
-- one does. Nothing is granted by default, and a test fails for a table nobody
-- has decided about (packages/database/src/__tests__/roles.test.ts).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tinyflow_api') THEN
    BEGIN
      CREATE ROLE tinyflow_api NOLOGIN;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN
      NULL; -- another database of this server created it in the meantime
    END;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tinyflow_worker') THEN
    BEGIN
      CREATE ROLE tinyflow_worker NOLOGIN;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN
      NULL;
    END;
  END IF;

  -- Before PostgreSQL 15 every role may create tables in the schema "public".
  -- Taken away, so that neither role can add to the schema. (Answered with a
  -- warning, not an error, when the migrating role may not revoke it; the
  -- services then report at startup that their role can create tables.)
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', current_schema());
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO tinyflow_api, tinyflow_worker', current_schema());
END
$$;

-- Failed logins, one row each, counted per client address by the API. A row
-- is of no use once it is older than the window the API counts in, and the
-- API deletes it then. Not user data: no owner_id.
CREATE TABLE IF NOT EXISTS login_failures (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  address TEXT NOT NULL,
  failed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_login_failures_address_failed_at ON login_failures(address, failed_at);

-- The API: everything a route does, and no more. It reads users to check a
-- login and cannot change them; it can archive a workflow but delete none;
-- it never touches credentials or the record of migrations.
-- (A row lock, FOR UPDATE or FOR SHARE, needs UPDATE on the table.)
GRANT SELECT ON users TO tinyflow_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO tinyflow_api;
GRANT SELECT, INSERT, DELETE ON login_failures TO tinyflow_api;
GRANT SELECT, INSERT, UPDATE ON workflows TO tinyflow_api;
GRANT SELECT, INSERT, UPDATE ON workflow_drafts TO tinyflow_api;
GRANT SELECT, INSERT ON workflow_versions TO tinyflow_api;
GRANT SELECT, INSERT ON draft_snapshots TO tinyflow_api;
GRANT SELECT, INSERT, UPDATE ON runs TO tinyflow_api;
GRANT SELECT, INSERT, UPDATE ON step_executions TO tinyflow_api;
GRANT SELECT, UPDATE ON step_attempts TO tinyflow_api;
GRANT SELECT, INSERT, DELETE ON jobs TO tinyflow_api;
GRANT SELECT, INSERT, UPDATE ON trigger_deliveries TO tinyflow_api;

-- The worker: jobs, and the runs and steps they belong to. It reads the
-- definition it executes and knows nothing of users, sessions, or logins.
GRANT SELECT ON workflow_versions TO tinyflow_worker;
GRANT SELECT ON draft_snapshots TO tinyflow_worker;
GRANT SELECT, UPDATE ON runs TO tinyflow_worker;
GRANT SELECT, INSERT, UPDATE ON step_executions TO tinyflow_worker;
GRANT SELECT, INSERT, UPDATE ON step_attempts TO tinyflow_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON jobs TO tinyflow_worker;
