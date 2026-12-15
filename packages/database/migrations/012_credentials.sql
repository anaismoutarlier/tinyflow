-- 012_credentials.sql
-- Credentials: the table of migration 001 becomes the one Phase 4 needs, and
-- the API gets its privileges on it, column by column.
--
-- Until here credentials was a table nobody used: an owner, a provider, and
-- a sealed secret, with row-level security and the API's policy (008) and no
-- privilege for any service role. From here on a user keeps secrets in it
-- (system-design.md §12.2, decisions C1–C11, F26, F27): a name the workflows
-- refer to, the hosts the secret may be sent to, the secret itself sealed for
-- a public key, and which key that was.
--
-- The columns:
--   * kind is the old provider under the name the design gives it. There is
--     one kind, 'apiKey'. It has no list of allowed values here, as a status
--     has none (001): the registry of kinds in packages/credentials is the
--     list, and a kind is sealed in with the secret.
--   * name is how a workflow refers to the credential: credentials.<name>
--     (C9). A user has one credential of a name, which the unique constraint
--     says, and the name is told apart by its capitals. The name does not
--     change: the API has no privilege to change it.
--   * allowed_hosts is the list of exact hosts, with a port where it is not
--     443, in the spelling packages/credentials stores (C4, F13).
--   * key_id says which public key the secret is sealed for: the start of the
--     SHA-256 of that key (F26). The key itself is in no table.
--   * encrypted_secret holds the envelope of F26. Its bytes authenticate the
--     row's id, owner, name, kind, and hosts (C1): a row that is changed
--     behind the API's back does not open.
--   * updated_at is the last time the secret was replaced. created_at was
--     the one date column of 001 that allowed NULL; it no longer does.
--
-- The table has to be empty. No service role could write to it, and nothing
-- ever sealed a secret, so it is empty everywhere (F27); the new columns have
-- no value that could be made up for a row from before. A row that was put
-- there by hand stops the migration, with a message that says so.
--
-- The index on the owner goes: the unique constraint's index begins with the
-- owner and finds a user's credentials as well.
--
-- Who may do what:
--   * The API reads every column but encrypted_secret. It seals and cannot
--     open (C6), and it cannot read what it sealed either: a statement that
--     names the column, or the whole row, is refused. It adds rows, removes
--     rows, and replaces the secret together with what is sealed in beside
--     it: UPDATE of allowed_hosts, key_id, encrypted_secret, updated_at, and
--     of no other column. All of it within the policy of migration 008: the
--     rows of the user the transaction has stated.
--   * The worker gets nothing on the table. It will be handed one credential
--     at a time, for a run that exists, by a function of a later migration
--     (F30).
--   A privilege on single columns is enough for a row lock (F29): the API
--   may take a credential FOR SHARE or FOR UPDATE with its UPDATE on four
--   columns. That was tried on PostgreSQL 16 before this was written.
--
-- A check that looks at privileges table by table (checkRole in
-- packages/database/src/roles.ts) sees INSERT and DELETE here and not the
-- privileges on columns. It still finds the table if its policy goes
-- missing.

DO $$
DECLARE
  held BIGINT;
BEGIN
  SELECT count(*) INTO held FROM credentials;
  IF held > 0 THEN
    RAISE EXCEPTION 'credentials holds % row(s), and this migration needs it empty: no part of TinyFlow wrote them, and they have no name, no hosts, and no key. Remove them (DELETE FROM credentials) and run the migrations again.', held;
  END IF;
END
$$;

ALTER TABLE credentials RENAME COLUMN provider TO kind;

ALTER TABLE credentials
  ADD COLUMN name VARCHAR(64) NOT NULL,
  ADD COLUMN allowed_hosts TEXT[] NOT NULL,
  ADD COLUMN key_id VARCHAR(64) NOT NULL,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN created_at SET NOT NULL,
  ADD CONSTRAINT credentials_owner_name_key UNIQUE (owner_id, name);

DROP INDEX idx_credentials_owner;

GRANT SELECT (id, owner_id, kind, name, allowed_hosts, key_id, created_at, updated_at) ON credentials TO tinyflow_api;
GRANT INSERT, DELETE ON credentials TO tinyflow_api;
GRANT UPDATE (allowed_hosts, key_id, encrypted_secret, updated_at) ON credentials TO tinyflow_api;
