-- 008_row_level_security.sql
-- Row-level security: the database keeps the API to the rows of one user.
--
-- Until here it was the API's statements alone that kept the users apart.
-- Each one carries a filter on the owner, and a statement that forgot it read
-- or changed the rows of every user. From here on the database asks the same
-- question of every row the API's role reads or writes, whatever the
-- statement says: is this the row of the user this transaction works for?
--
-- A transaction says whom it works for in the setting tinyflow.user_id
-- (DatabaseClient states it at the start of every call that is made for a
-- user). A connection that has stated nobody reaches no row: the setting is
-- NULL where it was never set and empty after a transaction that set it, and
-- an owner_id equals neither.
--
-- Who is outside:
--   * The worker's role, by a policy of its own on the six tables it has
--     privileges on. It works on the jobs of every user.
--   * The role that owns the tables, which these migrations and the setup
--     wizard run as, and with it the functions of migration 007, which run
--     with its rights. No table is forced.
--
-- A policy decides which rows; which commands a role may send at all is still
-- decided by the privileges of migrations 005 and 007. A policy is written
-- for all commands, with the condition for rows read only: PostgreSQL then
-- asks the same of a row that is written, so a row cannot be added for
-- another user or handed to one.
--
-- A later migration that adds a table with a user's data turns row-level
-- security on for it and writes its policies, as this one does. A test fails
-- for a table nobody has decided about
-- (packages/database/src/__tests__/catalog.test.ts).

-- With row-level security on and no policy for a role, that role reaches no
-- row. This is all users gets: no service role has a privilege on it
-- (migration 007), and none has a policy.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE draft_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE trigger_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE step_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE step_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;

-- The API: the rows of the user the transaction has stated. The condition is
-- written out in each policy, so that a policy can be read where it stands.
-- sessions and credentials have theirs although the API has no privilege on
-- either: sessions are reached through the functions, and credentials get
-- their privileges with the phase that uses them. The policy is there first.
CREATE POLICY api_own_rows ON sessions TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);
CREATE POLICY api_own_rows ON credentials TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);
CREATE POLICY api_own_rows ON workflows TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);
CREATE POLICY api_own_rows ON workflow_drafts TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);
CREATE POLICY api_own_rows ON workflow_versions TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);
CREATE POLICY api_own_rows ON draft_snapshots TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);
CREATE POLICY api_own_rows ON runs TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);
CREATE POLICY api_own_rows ON trigger_deliveries TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);
CREATE POLICY api_own_rows ON step_executions TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);
CREATE POLICY api_own_rows ON step_attempts TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);
CREATE POLICY api_own_rows ON jobs TO tinyflow_api
  USING (owner_id = NULLIF(current_setting('tinyflow.user_id', true), '')::uuid);

-- The worker: every row of the six tables it has privileges on. It takes the
-- next job whoever it belongs to, and states no user.
CREATE POLICY worker_all_rows ON workflow_versions TO tinyflow_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_all_rows ON draft_snapshots TO tinyflow_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_all_rows ON runs TO tinyflow_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_all_rows ON step_executions TO tinyflow_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_all_rows ON step_attempts TO tinyflow_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_all_rows ON jobs TO tinyflow_worker USING (true) WITH CHECK (true);
