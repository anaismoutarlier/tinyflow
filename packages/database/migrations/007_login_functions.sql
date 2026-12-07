-- 007_login_functions.sql
-- Login and sessions through functions.
--
-- The API checks a login and a session before it knows which user it works
-- for, so no rule of the kind "only the rows of this user" can cover those
-- statements. Until here the API could read all of users and do anything to
-- all of sessions: one statement returned every password hash, another every
-- session. From here on it has no privilege on either table. It calls five
-- functions, each named after what calls it, and reaches one row when it
-- knows the username or the hash of the token.
--
-- The functions run with the rights of the role that owns them (SECURITY
-- DEFINER), which is the role these migrations run as, the owner of the
-- tables. Three things keep that narrow, and a later migration that adds a
-- function must do the same:
--   * EXECUTE is taken from PUBLIC, which has it on every new function, and
--     given to tinyflow_api alone.
--   * The search_path is pinned to this schema, with pg_temp last, so that a
--     caller cannot put a table of its own in front of users or sessions.
--   * A function is created with the rights of its caller and gets those of
--     its owner only after the two points above.

-- The user to check a login against: no row for a name nobody has.
CREATE OR REPLACE FUNCTION login_lookup(p_username TEXT)
RETURNS TABLE (id UUID, password_hash TEXT)
LANGUAGE sql STABLE
AS $$
  SELECT u.id, u.password_hash FROM users u WHERE u.username = p_username
$$;

-- A session of a user, who owns it.
CREATE OR REPLACE FUNCTION session_create(p_user_id UUID, p_token_hash TEXT, p_expires_at TIMESTAMP WITH TIME ZONE)
RETURNS void
LANGUAGE sql VOLATILE
AS $$
  INSERT INTO sessions (owner_id, user_id, token_hash, expires_at)
  VALUES (p_user_id, p_user_id, p_token_hash, p_expires_at)
$$;

-- The user of the session with this token hash, or NULL when there is none
-- or it has expired. A session that is found is marked as seen now.
-- (The hash is compared as the type of the column, CHAR(64). Compared as
-- TEXT, the unique index on the column would not be used.)
CREATE OR REPLACE FUNCTION session_validate(p_token_hash TEXT)
RETURNS UUID
LANGUAGE sql VOLATILE
AS $$
  UPDATE sessions
  SET last_seen_at = now()
  WHERE token_hash = p_token_hash::bpchar AND expires_at > now()
  RETURNING user_id
$$;

-- Ends the session with this token hash. Nothing happens when there is none.
CREATE OR REPLACE FUNCTION session_destroy(p_token_hash TEXT)
RETURNS void
LANGUAGE sql VOLATILE
AS $$
  DELETE FROM sessions WHERE token_hash = p_token_hash::bpchar
$$;

-- Removes the expired sessions of every user and returns how many there were.
CREATE OR REPLACE FUNCTION sessions_delete_expired()
RETURNS INTEGER
LANGUAGE sql VOLATILE
AS $$
  WITH deleted AS (
    DELETE FROM sessions WHERE expires_at <= now() RETURNING 1
  )
  SELECT count(*)::integer FROM deleted
$$;

REVOKE ALL ON FUNCTION
  login_lookup(TEXT),
  session_create(UUID, TEXT, TIMESTAMP WITH TIME ZONE),
  session_validate(TEXT),
  session_destroy(TEXT),
  sessions_delete_expired()
FROM PUBLIC;

-- ALTER FUNCTION takes the schema as a name, not as an expression, so the
-- statement is written here, as migration 005 does for the schema's grants.
DO $$
DECLARE
  fn TEXT;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'login_lookup(TEXT)',
    'session_create(UUID, TEXT, TIMESTAMP WITH TIME ZONE)',
    'session_validate(TEXT)',
    'session_destroy(TEXT)',
    'sessions_delete_expired()'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s SECURITY DEFINER SET search_path = %I, pg_temp', fn, current_schema());
  END LOOP;
END
$$;

GRANT EXECUTE ON FUNCTION
  login_lookup(TEXT),
  session_create(UUID, TEXT, TIMESTAMP WITH TIME ZONE),
  session_validate(TEXT),
  session_destroy(TEXT),
  sessions_delete_expired()
TO tinyflow_api;

-- What migration 005 granted the API on the two tables. The worker never had
-- a privilege on either.
REVOKE SELECT ON users FROM tinyflow_api;
REVOKE SELECT, INSERT, UPDATE, DELETE ON sessions FROM tinyflow_api;
