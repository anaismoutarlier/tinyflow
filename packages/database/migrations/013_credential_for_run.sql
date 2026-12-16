-- 013_credential_for_run.sql
-- One credential for the worker, through a function.
--
-- The worker has no privilege on credentials (012). It needs one row at a
-- time: the credential of a name that a step of a run refers to, which is
-- the one of that name among the credentials of the owner of the run
-- (system-design.md §12.2, decision C5; PHASE_4_PLAN.md, decision F30). It
-- asks this function, with the run and the name, and is answered that row,
-- its sealed secret included, or nothing: for a run that does not exist, for
-- a name the owner has no credential of, and for a credential of that name
-- that belongs to someone else. The name is told apart by its capitals, as
-- the unique key of 012 tells it.
--
-- The function runs with the rights of the role that owns it (SECURITY
-- DEFINER), the owner of the tables, as the five functions of 007 do, and is
-- kept narrow the same way: EXECUTE is taken from PUBLIC and given to
-- tinyflow_worker alone, the search_path is pinned to this schema with
-- pg_temp last, and the function has the rights of its owner only after
-- both. The API's role cannot call it: the API seals and never opens (C6).
--
-- Only the worker opens what the function answers. The private key is in no
-- table and never reaches the database: the function hands over bytes that
-- are of no use without it.

-- The credential of this name among the credentials of the owner of this run, or no row.
CREATE OR REPLACE FUNCTION credential_for_run(p_run_id UUID, p_name TEXT)
RETURNS TABLE (id UUID, owner_id UUID, name TEXT, kind TEXT, allowed_hosts TEXT[], key_id TEXT, encrypted_secret BYTEA)
LANGUAGE sql STABLE
AS $$
  SELECT c.id, c.owner_id, c.name::text, c.kind::text, c.allowed_hosts, c.key_id::text, c.encrypted_secret
  FROM runs r
  JOIN credentials c ON c.owner_id = r.owner_id
  WHERE r.id = p_run_id AND c.name = p_name
$$;

REVOKE ALL ON FUNCTION credential_for_run(UUID, TEXT) FROM PUBLIC;

-- ALTER FUNCTION takes the schema as a name, not as an expression (as in 007).
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION credential_for_run(UUID, TEXT) SECURITY DEFINER SET search_path = %I, pg_temp', current_schema());
END
$$;

GRANT EXECUTE ON FUNCTION credential_for_run(UUID, TEXT) TO tinyflow_worker;
