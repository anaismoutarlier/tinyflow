import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import { Client, Pool } from "pg";
import { FencingError, RunNotVisibleError } from "../queries.js";
import { API_ROLE, WORKER_ROLE, checkRole, resolveConnectionString, roleConnectionString, setRoleLogin } from "../roles.js";
import { assertWorkerSeesEveryRow, createTestDatabase, seedRun, seedUser, seedWorkflowVersion, type TestDatabase } from "../testing.js";

// The database tests need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

describe("resolveConnectionString", () => {
	it("prefers the variable of the process", () => {
		const env = { API_DATABASE_URL: "postgresql://api", WORKER_DATABASE_URL: "postgresql://worker", DATABASE_URL: "postgresql://owner" };
		expect(resolveConnectionString(env, "API_DATABASE_URL")).toBe("postgresql://api");
		expect(resolveConnectionString(env, "WORKER_DATABASE_URL")).toBe("postgresql://worker");
	});

	it("falls back to DATABASE_URL, so an installation from before the roles keeps starting", () => {
		expect(resolveConnectionString({ DATABASE_URL: "postgresql://owner" }, "API_DATABASE_URL")).toBe("postgresql://owner");
		expect(resolveConnectionString({ DATABASE_URL: "postgresql://owner" }, "WORKER_DATABASE_URL")).toBe("postgresql://owner");
	});

	it("treats an empty variable as not set", () => {
		expect(resolveConnectionString({ API_DATABASE_URL: "", DATABASE_URL: "postgresql://owner" }, "API_DATABASE_URL")).toBe("postgresql://owner");
		expect(resolveConnectionString({ API_DATABASE_URL: "", DATABASE_URL: "" }, "API_DATABASE_URL")).toBeUndefined();
	});

	it("does not hand one process the variable of the other", () => {
		expect(resolveConnectionString({ WORKER_DATABASE_URL: "postgresql://worker" }, "API_DATABASE_URL")).toBeUndefined();
		expect(resolveConnectionString({ API_DATABASE_URL: "postgresql://api" }, "WORKER_DATABASE_URL")).toBeUndefined();
	});
});

describe("roleConnectionString", () => {
	it("replaces the user and the password and keeps the rest, the TLS setting included", () => {
		expect(roleConnectionString("postgresql://tinyflow:owner-secret@db.example.com:5433/flows?sslmode=verify-full", "tinyflow_api", "api-secret")).toBe(
			"postgresql://tinyflow_api:api-secret@db.example.com:5433/flows?sslmode=verify-full",
		);
	});

	it("encodes a password that would break the string, and pg reads it back unchanged", () => {
		const password = "p@ss/w:rd#1?%41";
		const connectionString = roleConnectionString("postgres://postgres:test@localhost:55432/postgres", "tinyflow_worker", password);

		expect(connectionString).not.toContain(password);
		const client = new Client({ connectionString });
		expect(client.user).toBe("tinyflow_worker");
		expect(client.password).toBe(password);
		expect(client.host).toBe("localhost");
		expect(client.port).toBe(55432);
		expect(client.database).toBe("postgres");
	});

	it("refuses a connection string it cannot put a user into", () => {
		expect(() => roleConnectionString("not a connection string", "tinyflow_api", "secret")).toThrow(/connection string/i);
		expect(() => roleConnectionString("postgresql:///tinyflow?host=/var/run/postgresql", "tinyflow_api", "secret")).toThrow(/connection string/i);
	});
});

// Decision 6 of step 8: TLS is asked for in the connection string, and no
// variable of our own exists for it. That holds only as long as the installed
// `pg` reads the string this way, so the reading is pinned here.
describe("what pg makes of sslmode", () => {
	const ssl = (query: string): unknown => (new Client({ connectionString: `postgresql://u:p@db.example.com:5432/d${query}` }) as unknown as { ssl: unknown }).ssl;

	it("uses no TLS when the string does not ask for it", () => {
		expect(ssl("")).toBe(false);
		expect(ssl("?sslmode=disable")).toBe(false);
	});

	it("uses TLS and checks the certificate for verify-full", () => {
		expect(ssl("?sslmode=verify-full")).toEqual({});
	});

	it("uses TLS without checking the certificate only when told so", () => {
		expect(ssl("?sslmode=no-verify")).toEqual({ rejectUnauthorized: false });
	});
});

describe.skipIf(!url)("database roles", () => {
	let t: TestDatabase;

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
	});

	afterAll(async () => {
		await t?.destroy();
	});

	const INSUFFICIENT_PRIVILEGE = "42501";
	const refused = (pool: Pool, sql: string) => expect(pool.query(sql)).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
	const roles = () => [
		{ name: API_ROLE, pool: t.api.pool },
		{ name: WORKER_ROLE, pool: t.worker.pool },
	];

	describe("who is connected", () => {
		it("gives the API and the worker a connection of their own role", async () => {
			expect((await t.pool.query("SELECT current_user")).rows[0].current_user).not.toBe(API_ROLE);
			expect((await t.api.pool.query("SELECT current_user")).rows[0].current_user).toBe(API_ROLE);
			expect((await t.worker.pool.query("SELECT current_user")).rows[0].current_user).toBe(WORKER_ROLE);
		});

		it("resolves table names in the schema of the test for every role", async () => {
			for (const pool of [t.pool, t.api.pool, t.worker.pool]) {
				expect((await pool.query("SELECT current_schema()")).rows[0].current_schema).toBe(t.schema);
			}
		});

		it("creates roles with no power beyond their grants", async () => {
			const result = await t.pool.query(
				"SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname",
				[[API_ROLE, WORKER_ROLE]],
			);
			expect(result.rows).toEqual([
				{ rolname: API_ROLE, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: false },
				{ rolname: WORKER_ROLE, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: false },
			]);
		});

		it("owns no table with either role", async () => {
			const result = await t.pool.query("SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tableowner = ANY($2)", [t.schema, [API_ROLE, WORKER_ROLE]]);
			expect(result.rows).toEqual([]);
		});
	});

	describe("what each role may do", () => {
		// Every table of the schema has a line here. A migration that adds a
		// table makes this test fail until someone has decided who may do what
		// with it, and has written the grants.
		const EXPECTED: Record<string, { api: string[]; worker: string[] }> = {
			credentials: { api: ["DELETE", "INSERT"], worker: [] },
			draft_snapshots: { api: ["INSERT", "SELECT"], worker: ["SELECT"] },
			jobs: { api: ["DELETE", "INSERT", "SELECT"], worker: ["DELETE", "INSERT", "SELECT", "UPDATE"] },
			login_failures: { api: ["DELETE", "INSERT", "SELECT"], worker: [] },
			runs: { api: ["INSERT", "SELECT", "UPDATE"], worker: ["SELECT", "UPDATE"] },
			schema_migrations: { api: [], worker: [] },
			sessions: { api: [], worker: [] },
			step_attempts: { api: ["SELECT", "UPDATE"], worker: ["INSERT", "SELECT", "UPDATE"] },
			step_executions: { api: ["INSERT", "SELECT", "UPDATE"], worker: ["INSERT", "SELECT", "UPDATE"] },
			step_logs: { api: ["SELECT"], worker: ["INSERT"] },
			trigger_deliveries: { api: ["INSERT", "SELECT", "UPDATE"], worker: [] },
			users: { api: [], worker: [] },
			webhooks: { api: ["DELETE", "INSERT", "UPDATE"], worker: [] },
			workflow_drafts: { api: ["INSERT", "SELECT", "UPDATE"], worker: [] },
			workflow_versions: { api: ["INSERT", "SELECT"], worker: ["SELECT"] },
			workflows: { api: ["INSERT", "SELECT", "UPDATE"], worker: [] },
		};

		it("grants exactly what is listed, table by table", async () => {
			const result = await t.pool.query<{ table: string; role: string; privilege: string }>(
				`
				SELECT c.relname AS table, r.role, p.privilege
				FROM pg_class c
				CROSS JOIN unnest($2::text[]) AS r(role)
				CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(privilege)
				WHERE c.relnamespace = $1::regnamespace
					AND c.relkind = 'r'
					AND has_table_privilege(r.role, c.oid, p.privilege)
				ORDER BY c.relname, r.role, p.privilege
				`,
				[t.schema, [API_ROLE, WORKER_ROLE]],
			);
			const tables = await t.pool.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename", [t.schema]);

			const granted: Record<string, { api: string[]; worker: string[] }> = {};
			for (const { tablename } of tables.rows) granted[tablename] = { api: [], worker: [] };
			for (const row of result.rows) granted[row.table][row.role === API_ROLE ? "api" : "worker"].push(row.privilege);

			expect(granted).toEqual(EXPECTED);
		});

		// A privilege on a single column does not show in the list above: has_table_privilege
		// asks about the table as a whole. Migrations 012 and 014 grant the only ones there are: the API's
		// role reads every column of a credential but the sealed secret, and changes four; it reads
		// every column of a webhook but the hash of the token and the signing secret.
		it("grants on single columns what the table does not grant only on credentials and webhooks, to the API's role", async () => {
			const result = await t.pool.query<{ table_name: string; column_name: string; grantee: string; privilege_type: string }>(
				"SELECT table_name, column_name, grantee, privilege_type FROM information_schema.column_privileges WHERE table_schema = $1 AND grantee = ANY($2) ORDER BY table_name, grantee, privilege_type, column_name",
				[t.schema, [API_ROLE, WORKER_ROLE]],
			);
			const beyondTheTable: Record<string, string[]> = {};
			for (const row of result.rows) {
				const table = EXPECTED[row.table_name];
				if (table && (row.grantee === API_ROLE ? table.api : table.worker).includes(row.privilege_type)) continue;
				(beyondTheTable[`${row.grantee} ${row.privilege_type} on ${row.table_name}`] ??= []).push(row.column_name);
			}

			expect(beyondTheTable).toEqual({
				[`${API_ROLE} SELECT on credentials`]: ["allowed_hosts", "created_at", "id", "key_id", "kind", "name", "owner_id", "updated_at"],
				[`${API_ROLE} UPDATE on credentials`]: ["allowed_hosts", "encrypted_secret", "key_id", "updated_at"],
				[`${API_ROLE} SELECT on webhooks`]: ["created_at", "owner_id", "rotated_at", "secret_set_at", "workflow_id"],
			});
		});

		it("keeps both roles out of users and sessions: no statement of theirs reads, adds, changes, or removes a row", async () => {
			await seedUser(t.pool);

			for (const { pool } of roles()) {
				await refused(pool, "SELECT * FROM users");
				await refused(pool, "INSERT INTO users (username, password_hash) VALUES ('intruder', 'x')");
				await refused(pool, "UPDATE users SET password_hash = 'x'");
				await refused(pool, "DELETE FROM users");

				await refused(pool, "SELECT * FROM sessions");
				await refused(pool, "INSERT INTO sessions (owner_id, user_id, token_hash, expires_at) SELECT id, id, 'intruder', now() + interval '1 day' FROM users");
				await refused(pool, "UPDATE sessions SET expires_at = now() + interval '1 day'");
				await refused(pool, "DELETE FROM sessions");
			}
		});

		it("keeps the worker's role out of login failures and workflows", async () => {
			await refused(t.worker.pool, "SELECT * FROM login_failures");
			await refused(t.worker.pool, "SELECT * FROM workflows");
		});

		// Migration 007: the API reaches users and sessions through five functions,
		// one row at a time, and only when it knows the username or the token.
		it("lets the API's role look up a login and create, check, and end a session through the functions", async () => {
			const userId = await seedUser(t.pool);
			const { username } = (await t.pool.query("SELECT username FROM users WHERE id = $1", [userId])).rows[0];

			expect((await t.api.pool.query("SELECT id FROM login_lookup($1)", [username])).rows).toEqual([{ id: userId }]);
			await t.api.pool.query("SELECT session_create($1, 'token-hash-of-roles-test', now() + interval '1 hour')", [userId]);
			expect((await t.api.pool.query("SELECT session_validate('token-hash-of-roles-test') AS user_id")).rows).toEqual([{ user_id: userId }]);
			await t.api.pool.query("SELECT session_destroy('token-hash-of-roles-test')");
			expect((await t.api.pool.query("SELECT session_validate('token-hash-of-roles-test') AS user_id")).rows).toEqual([{ user_id: null }]);
			expect((await t.api.pool.query("SELECT sessions_delete_expired() AS deleted")).rows).toEqual([{ deleted: 0 }]);
		});

		it("lets the API's role, and not the worker's, find the workflow of a webhook token through the function (migration 014)", async () => {
			expect((await t.api.pool.query("SELECT * FROM webhook_lookup('0000000000000000000000000000000000000000000000000000000000000000')")).rows).toEqual([]);
			await refused(t.worker.pool, "SELECT * FROM webhook_lookup('0000000000000000000000000000000000000000000000000000000000000000')");
			await refused(t.worker.pool, "SELECT workflow_id FROM webhooks");
		});

		it.each([
			"SELECT * FROM login_lookup('admin')",
			"SELECT session_create(gen_random_uuid(), 'intruder', now() + interval '1 day')",
			"SELECT session_validate('intruder')",
			"SELECT session_destroy('intruder')",
			"SELECT sessions_delete_expired()",
		])("refuses the worker's role the function: %s", async (sql) => {
			await refused(t.worker.pool, sql);
		});

		it("keeps both roles from reading a credential with its sealed secret, and out of the migration record", async () => {
			for (const { pool } of roles()) {
				await refused(pool, "SELECT * FROM credentials");
				await refused(pool, "SELECT encrypted_secret FROM credentials");
				await refused(pool, "SELECT * FROM schema_migrations");
				await refused(pool, "INSERT INTO schema_migrations (filename) VALUES ('999_intruder.sql')");
			}
		});

		// Migration 012: the worker has no privilege on the table. It gets one credential at a time, through a function (decision F30).
		it("keeps the worker's role out of credentials altogether", async () => {
			await refused(t.worker.pool, "SELECT id FROM credentials");
			await refused(t.worker.pool, "SELECT count(*) FROM credentials");
			await refused(t.worker.pool, "UPDATE credentials SET updated_at = now()");
			await refused(t.worker.pool, "DELETE FROM credentials");
		});

		// Migration 013: the function that hands the worker one credential, for a run that exists.
		it("lets the worker's role, and not the API's, take one credential of the owner of a run through the function", async () => {
			const versionId = await seedWorkflowVersion(t.pool, { schemaVersion: 1, nodes: [], edges: [] });
			const { runId } = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: "trigger", triggerPayload: null });
			await t.pool.query(
				"INSERT INTO credentials (owner_id, kind, name, allowed_hosts, key_id, encrypted_secret) SELECT owner_id, 'apiKey', 'of_roles_test', ARRAY['api.example.com'], 'k', '\\x0102' FROM runs WHERE id = $1",
				[runId],
			);

			const rows = (await t.worker.pool.query("SELECT name, encrypted_secret FROM credential_for_run($1, 'of_roles_test')", [runId])).rows;
			expect(rows).toEqual([{ name: "of_roles_test", encrypted_secret: Buffer.from([1, 2]) }]);
			expect((await t.worker.pool.query("SELECT name FROM credential_for_run($1, 'another')", [runId])).rows).toEqual([]);

			await refused(t.api.pool, `SELECT name FROM credential_for_run('${runId}', 'of_roles_test')`);
		});

		it("lets no role delete a workflow, a version, or a run", async () => {
			for (const { pool } of roles()) {
				await refused(pool, "DELETE FROM workflows");
				await refused(pool, "DELETE FROM workflow_versions");
				await refused(pool, "DELETE FROM runs");
			}
		});
	});

	describe("the schema", () => {
		it.each([
			["CREATE TABLE", "CREATE TABLE intruder (id int)"],
			["ALTER TABLE", "ALTER TABLE workflows ADD COLUMN intruder int"],
			["DROP TABLE", "DROP TABLE workflows"],
			["DROP TABLE ... CASCADE", "DROP TABLE runs CASCADE"],
			["TRUNCATE", "TRUNCATE runs CASCADE"],
			["CREATE INDEX", "CREATE INDEX intruder ON runs (status)"],
			["DROP INDEX", "DROP INDEX idx_sessions_user_id"],
			["CREATE SCHEMA", "CREATE SCHEMA intruder"],
			["CREATE ROLE", "CREATE ROLE intruder"],
		])("cannot be changed by either role: %s", async (_name, sql) => {
			for (const { pool } of roles()) {
				await refused(pool, sql);
			}
		});

		it("is as it was after the refusals", async () => {
			const columns = await t.pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'intruder'", [t.schema]);
			expect(columns.rows).toEqual([]);
			const tables = await t.pool.query("SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename IN ('workflows', 'runs', 'intruder') ORDER BY tablename", [
				t.schema,
			]);
			expect(tables.rows.map((row) => row.tablename)).toEqual(["runs", "workflows"]);
		});

		it("cannot be given away by a role: a grant of its own rights to the other role does nothing", async () => {
			// PostgreSQL answers this with a warning, not an error.
			await t.api.pool.query(`GRANT SELECT ON workflows TO ${WORKER_ROLE}`);
			await refused(t.worker.pool, "SELECT * FROM workflows");

			await t.api.pool.query(`GRANT EXECUTE ON FUNCTION login_lookup(text) TO ${WORKER_ROLE}`);
			await refused(t.worker.pool, "SELECT * FROM login_lookup('admin')");
		});

		it("cannot be widened by a role: a grant on a table it has no right on is refused", async () => {
			await refused(t.api.pool, `GRANT SELECT ON users TO ${WORKER_ROLE}`);
			await refused(t.api.pool, `GRANT SELECT ON sessions TO ${API_ROLE}`);
		});
	});

	describe("a second database on the same server", () => {
		it("is migrated although the roles exist already, and gets grants of its own", async () => {
			const second = await createTestDatabase(url as string);
			try {
				expect(second.schema).not.toBe(t.schema);
				const userId = await seedUser(second.pool);
				const { username } = (await second.pool.query("SELECT username FROM users WHERE id = $1", [userId])).rows[0];

				// The functions of a database read the users of that database.
				expect((await second.api.pool.query("SELECT id FROM login_lookup($1)", [username])).rows).toEqual([{ id: userId }]);
				expect((await t.api.pool.query("SELECT id FROM login_lookup($1)", [username])).rows).toEqual([]);

				await refused(second.api.pool, "SELECT * FROM users");
				await refused(second.worker.pool, "SELECT * FROM users");
				await refused(second.worker.pool, "SELECT * FROM login_lookup('admin')");
				expect((await second.worker.pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n).toBe(0);
			} finally {
				await second.destroy();
			}
		});
	});

	describe("checkRole", () => {
		it("has nothing to say about the API's and the worker's role", async () => {
			expect(await checkRole(t.api.pool)).toEqual([]);
			expect(await checkRole(t.worker.pool)).toEqual([]);
		});

		it("warns about a superuser, by name, and says that row-level security does not apply to it", async () => {
			const { current_user: owner } = (await t.pool.query("SELECT current_user")).rows[0];
			const warnings = await checkRole(t.pool);

			expect(warnings).toHaveLength(2);
			expect(warnings[0]).toContain(`"${owner}"`);
			expect(warnings[0]).toMatch(/superuser/);
			expect(warnings[0]).not.toMatch(/row-level security/);
			expect(warnings[1]).toContain(`"${owner}"`);
			expect(warnings[1]).toMatch(/a superuser: row-level security does not apply/);
		});
	});

	// Decision R11 of Phase 3: a service whose role is outside the policies is
	// told so at startup. (The owner of a whole database, who is no superuser,
	// is in rls.test.ts.)
	describe("checkRole and row-level security", () => {
		const role = `tinyflow_test_rls_${randomBytes(4).toString("hex")}`;
		const group = `${role}_group`;
		const probe = `probe_${randomBytes(4).toString("hex")}`;
		let pool: Pool;

		beforeAll(async () => {
			await t.pool.query(`CREATE ROLE ${role} NOLOGIN`);
			await t.pool.query(`CREATE ROLE ${group} NOLOGIN`);
			await t.pool.query(`GRANT ${group} TO ${role}`);
			await setRoleLogin(t.pool, role, "rls-password");
			await t.pool.query(`GRANT USAGE ON SCHEMA ${t.schema} TO ${role}`);
			pool = new Pool({ connectionString: roleConnectionString(url as string, role, "rls-password"), max: 1, options: `-c search_path=${t.schema}` });
		});

		afterAll(async () => {
			await pool?.end();
			await t?.pool.query(`DROP TABLE IF EXISTS ${probe}`);
			await t?.pool.query(`DROP OWNED BY ${role}`);
			await t?.pool.query(`DROP ROLE IF EXISTS ${role}`);
			await t?.pool.query(`DROP ROLE IF EXISTS ${group}`);
		});

		const rowsSeen = async (db: Pool): Promise<number> => (await db.query(`SELECT count(*)::int AS n FROM ${probe}`)).rows[0].n;

		/** Runs `fn` with a table that has row-level security, one row, no policy, and `privileges` for the role. */
		async function withProbe(privileges: string, fn: () => Promise<void>): Promise<void> {
			await t.pool.query(`CREATE TABLE ${probe} (id uuid, owner_id uuid)`);
			try {
				await t.pool.query(`ALTER TABLE ${probe} ENABLE ROW LEVEL SECURITY`);
				await t.pool.query(`INSERT INTO ${probe} VALUES (gen_random_uuid(), gen_random_uuid())`);
				await t.pool.query(`GRANT ${privileges} ON ${probe} TO ${role}`);
				await fn();
			} finally {
				await t.pool.query(`DROP TABLE ${probe}`);
			}
		}

		it("has nothing to say about a role that owns nothing and has no attribute", async () => {
			expect(await checkRole(pool)).toEqual([]);
		});

		it("warns about a role with BYPASSRLS, and no longer when the attribute is taken away", async () => {
			await t.pool.query(`ALTER ROLE ${role} BYPASSRLS`);
			try {
				const warnings = await checkRole(pool);
				expect(warnings).toHaveLength(1);
				expect(warnings[0]).toContain(`"${role}"`);
				expect(warnings[0]).toMatch(/BYPASSRLS: row-level security does not apply/);
			} finally {
				await t.pool.query(`ALTER ROLE ${role} NOBYPASSRLS`);
			}
			expect(await checkRole(pool)).toEqual([]);
		});

		it("warns about a role that owns a table with row-level security, unless the table is forced", async () => {
			await t.pool.query(`CREATE TABLE ${probe} (id uuid, owner_id uuid)`);
			try {
				await t.pool.query(`ALTER TABLE ${probe} OWNER TO ${role}`);
				// Nothing to be outside of: the table has no row-level security.
				expect(await checkRole(pool)).toEqual([]);

				await t.pool.query(`ALTER TABLE ${probe} ENABLE ROW LEVEL SECURITY`);
				const warnings = await checkRole(pool);
				expect(warnings).toHaveLength(1);
				expect(warnings[0]).toContain(`"${role}"`);
				expect(warnings[0]).toMatch(/owns the tables: row-level security does not apply/);

				// Forced, the policies apply to the owner as to any role, and the table has none.
				await t.pool.query(`ALTER TABLE ${probe} FORCE ROW LEVEL SECURITY`);
				const forced = await checkRole(pool);
				expect(forced).toHaveLength(1);
				expect(forced[0]).toMatch(new RegExp(`privileges on ${probe} without a policy of row-level security`));
				expect(forced[0]).not.toMatch(/does not apply/);

				await t.pool.query(`CREATE POLICY probe_rows ON ${probe} TO ${role} USING (true)`);
				expect(await checkRole(pool)).toEqual([]);
			} finally {
				await t.pool.query(`DROP TABLE ${probe}`);
			}
		});

		it("warns about a role that is a member of the role that owns the tables", async () => {
			const { current_user: owner } = (await t.pool.query("SELECT current_user")).rows[0];
			await t.pool.query(`GRANT ${owner} TO ${role}`);
			try {
				const warnings = await checkRole(pool);
				expect(warnings.some((warning) => /owns the tables: row-level security does not apply/.test(warning))).toBe(true);
				expect(warnings.join(" ")).not.toMatch(/superuser/);
				// The warning is true: users has row-level security and no policy, and this role reads it.
				await seedUser(t.pool);
				expect((await pool.query("SELECT count(*)::int AS n FROM users")).rows[0].n).toBeGreaterThan(0);
				// And nothing is said of users having no policy: the role is not kept from its rows.
				expect(warnings.join(" ")).not.toMatch(/without a policy/);
			} finally {
				await t.pool.query(`REVOKE ${owner} FROM ${role}`);
			}
		});

		// The opposite case: row-level security applies to the role and no policy
		// lets it through. PostgreSQL shows such a role no row and reports no
		// error, so a service that has lost a policy looks idle, not broken.
		it("warns about a role with a privilege on a table that has row-level security and no policy for it, and names the table", async () => {
			await withProbe("SELECT", async () => {
				const warnings = await checkRole(pool);
				expect(warnings).toHaveLength(1);
				expect(warnings[0]).toContain(`"${role}"`);
				expect(warnings[0]).toMatch(new RegExp(`privileges on ${probe} without a policy of row-level security`));
				expect(warnings[0]).not.toMatch(/does not apply/);
				// A role that is not one of the two is sent to the setup wizard, like every other role that is warned.
				expect(warnings[0]).toMatch(/Run the setup wizard/);

				// The warning is true: the row is there, and the role is shown none, without an error.
				expect(await rowsSeen(t.pool)).toBe(1);
				expect(await rowsSeen(pool)).toBe(0);

				await t.pool.query(`CREATE POLICY probe_rows ON ${probe} TO ${role} USING (true)`);
				expect(await checkRole(pool)).toEqual([]);
				expect(await rowsSeen(pool)).toBe(1);
			});
		});

		it("has nothing to say about a privilege on a table without row-level security, or about row-level security on a table the role has no privilege on", async () => {
			await withProbe("SELECT", async () => {
				await t.pool.query(`ALTER TABLE ${probe} DISABLE ROW LEVEL SECURITY`);
				expect(await checkRole(pool)).toEqual([]);
				expect(await rowsSeen(pool)).toBe(1);

				await t.pool.query(`ALTER TABLE ${probe} ENABLE ROW LEVEL SECURITY`);
				await t.pool.query(`REVOKE SELECT ON ${probe} FROM ${role}`);
				expect(await checkRole(pool)).toEqual([]);
				// Nothing silent about this one: the role is refused.
				await refused(pool, `SELECT * FROM ${probe}`);
			});
		});

		it.each([
			{ policy: "for the role", clause: `TO ${role} USING (true)`, privileges: "SELECT", reaches: true },
			{ policy: "for every role", clause: "TO PUBLIC USING (true)", privileges: "SELECT", reaches: true },
			{ policy: "for a role it is a member of", clause: `TO ${group} USING (true)`, privileges: "SELECT", reaches: true },
			{ policy: "for the one command it may send", clause: `FOR SELECT TO ${role} USING (true)`, privileges: "SELECT", reaches: true },
			{ policy: "for another role", clause: `TO ${API_ROLE} USING (true)`, privileges: "SELECT", reaches: false },
			{ policy: "that only narrows what other policies allow", clause: `AS RESTRICTIVE TO ${role} USING (true)`, privileges: "SELECT", reaches: false },
			{ policy: "for a command it may not send", clause: `FOR INSERT TO ${role} WITH CHECK (true)`, privileges: "SELECT", reaches: false },
		])("takes a policy $policy to reach the rows: $reaches", async ({ clause, privileges, reaches }) => {
			await withProbe(privileges, async () => {
				await t.pool.query(`CREATE POLICY probe_rows ON ${probe} ${clause}`);

				const warnings = await checkRole(pool);
				expect(warnings.some((warning) => /without a policy/.test(warning))).toBe(!reaches);
				// What the check says is what the role gets.
				expect(await rowsSeen(pool)).toBe(reaches ? 1 : 0);
			});
		});

		it("warns when one of the commands the role may send has no policy: it reads the rows and changes none", async () => {
			await withProbe("SELECT, UPDATE", async () => {
				await t.pool.query(`CREATE POLICY probe_rows ON ${probe} FOR SELECT TO ${role} USING (true)`);

				const warnings = await checkRole(pool);
				expect(warnings).toHaveLength(1);
				expect(warnings[0]).toMatch(new RegExp(`privileges on ${probe} without a policy`));
				expect(await rowsSeen(pool)).toBe(1);
				expect((await pool.query(`UPDATE ${probe} SET owner_id = owner_id`)).rowCount).toBe(0);

				await t.pool.query(`CREATE POLICY probe_changes ON ${probe} FOR UPDATE TO ${role} USING (true)`);
				expect(await checkRole(pool)).toEqual([]);
				expect((await pool.query(`UPDATE ${probe} SET owner_id = owner_id`)).rowCount).toBe(1);
			});
		});

		it("says nothing of a missing policy to a role with BYPASSRLS, which reads the rows without one", async () => {
			await withProbe("SELECT", async () => {
				await t.pool.query(`ALTER ROLE ${role} BYPASSRLS`);
				try {
					const warnings = await checkRole(pool);
					expect(warnings).toHaveLength(1);
					expect(warnings[0]).toMatch(/BYPASSRLS: row-level security does not apply/);
					expect(await rowsSeen(pool)).toBe(1);
				} finally {
					await t.pool.query(`ALTER ROLE ${role} NOBYPASSRLS`);
				}
			});
		});
	});

	// A service whose role has lost a policy of migration 008 is told which
	// table is closed to it. Each change is made by the owner of the tables in
	// a transaction that is rolled back, and the check is run in it as the role.
	describe("checkRole and the policies of migration 008", () => {
		const WORKER_TABLES = ["workflow_versions", "draft_snapshots", "runs", "step_executions", "step_attempts", "step_logs", "jobs"];
		const API_TABLES = ["workflows", "workflow_drafts", "workflow_versions", "draft_snapshots", "runs", "trigger_deliveries", "step_executions", "step_attempts", "step_logs", "jobs", "credentials"];

		/** What `checkRole` tells `role` after `change`, which is taken back. */
		async function toldAfter(role: string, ...changes: string[]): Promise<string[]> {
			const client = await t.pool.connect();
			try {
				await client.query("BEGIN");
				for (const change of changes) await client.query(change);
				await client.query(`SET LOCAL ROLE ${role}`);
				return await checkRole(client);
			} finally {
				await client.query("ROLLBACK").catch(() => undefined);
				client.release();
			}
		}

		it("says the same to a role that was taken on in a transaction as to one that logged in", async () => {
			expect(await toldAfter(API_ROLE, "SELECT 1")).toEqual([]);
			expect(await toldAfter(WORKER_ROLE, "SELECT 1")).toEqual([]);
		});

		it.each(WORKER_TABLES)("tells the worker's role that %s is closed to it when its policy there is gone", async (table) => {
			const warnings = await toldAfter(WORKER_ROLE, `DROP POLICY worker_all_rows ON ${table}`);

			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(`"${WORKER_ROLE}"`);
			expect(warnings[0]).toMatch(new RegExp(`privileges on ${table} without a policy of row-level security`));
			// The wizard cannot help a role that is the right one already.
			expect(warnings[0]).toMatch(/not the ones the migrations create/);
			expect(warnings[0]).not.toMatch(/setup wizard/);
			// The API's role has its own policy there.
			expect(await toldAfter(API_ROLE, `DROP POLICY worker_all_rows ON ${table}`)).toEqual([]);
		});

		it.each(API_TABLES)("tells the API's role that %s is closed to it when its policy there is gone", async (table) => {
			const warnings = await toldAfter(API_ROLE, `DROP POLICY api_own_rows ON ${table}`);

			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(`"${API_ROLE}"`);
			expect(warnings[0]).toMatch(new RegExp(`privileges on ${table} without a policy of row-level security`));
			expect(warnings[0]).toMatch(/not the ones the migrations create/);
			expect(await toldAfter(WORKER_ROLE, `DROP POLICY api_own_rows ON ${table}`)).toEqual([]);
		});

		it.each(["sessions"])("has nothing to tell the API's role when the policy of %s is gone: it has no privilege there, and a statement is refused", async (table) => {
			expect(await toldAfter(API_ROLE, `DROP POLICY api_own_rows ON ${table}`)).toEqual([]);
			await refused(t.api.pool, `SELECT * FROM ${table}`);
		});

		it("names every closed table in one warning, in the order of their names", async () => {
			const warnings = await toldAfter(WORKER_ROLE, "DROP POLICY worker_all_rows ON runs", "DROP POLICY worker_all_rows ON jobs", "DROP POLICY worker_all_rows ON step_executions");

			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toMatch(/privileges on jobs, runs, step_executions without a policy/);
		});

		it("tells a role about a table that gets row-level security and no policy, which is what a later migration could forget", async () => {
			const change = "ALTER TABLE login_failures ENABLE ROW LEVEL SECURITY";

			const warnings = await toldAfter(API_ROLE, change);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toMatch(/privileges on login_failures without a policy/);
			// The worker has no privilege on that table.
			expect(await toldAfter(WORKER_ROLE, change)).toEqual([]);
		});

		// What the check cannot see. A policy that is there counts, whatever it
		// says: the catalog test compares the text, this check does not.
		it("has nothing to say about a policy that is there and lets no row through", async () => {
			expect(await toldAfter(WORKER_ROLE, "ALTER POLICY worker_all_rows ON jobs USING (false)")).toEqual([]);
		});
	});

	// What the warning is for. Row-level security answers a role that has no
	// policy with no rows and no error, and the worker takes that for a job
	// that is no longer its own, or for an empty queue.
	describe("a worker whose role has lost a policy", () => {
		let broken: TestDatabase;

		beforeAll(async () => {
			broken = await createTestDatabase(url as string);
			const versionId = await seedWorkflowVersion(broken.pool, {});
			await seedRun(broken.pool, { workflowVersionId: versionId, triggerNodeId: "trigger", triggerPayload: {} });
		});

		afterAll(async () => {
			await broken?.destroy();
		});

		const dueJobs = async (): Promise<number> =>
			(await broken.pool.query("SELECT count(*)::int AS n FROM jobs WHERE available_at <= NOW() AND (lease_expires_at IS NULL OR lease_expires_at < NOW())")).rows[0].n;

		it("starts from a database where the worker's role is shown every row and has nothing to be told", async () => {
			expect(await dueJobs()).toBe(1);
			expect(await checkRole(broken.worker.pool)).toEqual([]);
			await expect(assertWorkerSeesEveryRow(broken)).resolves.toBeUndefined();
		});

		// A table without a row hides none. The worker is refused when it adds its first one, which is an
		// error and is logged, and a test that waits for the run still waits.
		it("on step_attempts, which is empty: no row is hidden, and the comparison fails for the policy that is not there", async () => {
			await broken.pool.query("DROP POLICY worker_all_rows ON step_attempts");
			expect((await broken.pool.query("SELECT count(*)::int AS n FROM step_attempts")).rows).toEqual([{ n: 0 }]);

			const failure = await assertWorkerSeesEveryRow(broken).then(
				() => null,
				(error: Error) => error.message,
			);
			expect(failure).toMatch(/privileges on step_attempts without a policy of row-level security/);
			expect(failure).not.toMatch(/not shown every row/);

			await broken.pool.query(`CREATE POLICY worker_all_rows ON step_attempts TO ${WORKER_ROLE} USING (true) WITH CHECK (true)`);
			await expect(assertWorkerSeesEveryRow(broken)).resolves.toBeUndefined();
		});

		it("on runs: claims the job, finds no run for it, and says that the run cannot be read (RUN_NOT_VISIBLE, decision F20)", async () => {
			await broken.pool.query("DROP POLICY worker_all_rows ON runs");

			const job = await broken.worker.db.claimJob("worker-a", 30);
			expect(job).not.toBeNull();
			const lease = { jobId: job!.id, workerId: "worker-a", leaseToken: job!.lease_token, stepExecutionId: job!.step_execution_id };

			// Not a lost lease: the job is there and is this worker's. The error names what to look at.
			const refusal = await broken.worker.db.beginAttempt(lease).then(
				() => null,
				(error: Error & { code?: string }) => error,
			);
			expect(refusal).toBeInstanceOf(RunNotVisibleError);
			expect(refusal).not.toBeInstanceOf(FencingError);
			expect(refusal?.code).toBe("RUN_NOT_VISIBLE");
			expect(refusal?.message).toContain(job!.id);
			expect(refusal?.message).toMatch(/worker_all_rows/);
			expect(refusal?.message).toMatch(/\bruns\b/);
			expect(refusal?.message).toMatch(/step_executions/);
			expect(refusal?.message).toMatch(/row-level security/);

			// The same answer to the two writes that end a step.
			await expect(broken.worker.db.completeStep({ ...lease, attemptNo: 1, output: null, next: [], skippedNodeIds: [] })).rejects.toMatchObject({ code: "RUN_NOT_VISIBLE" });
			await expect(broken.worker.db.failStep({ ...lease, attemptNo: 1, error: "boom", errorCode: "NODE_FAILED", errorCategory: "unknown" })).rejects.toMatchObject({ code: "RUN_NOT_VISIBLE" });

			// The lease is the job's, and the job can be read: it is renewed, and nothing is known of a cancel.
			expect(await broken.worker.db.renewLease(lease, 30)).toEqual({ cancelRequested: false });

			// The run is where it was, and nothing was recorded about it.
			expect((await broken.pool.query("SELECT status FROM runs")).rows).toEqual([{ status: "queued" }]);
			expect((await broken.pool.query("SELECT count(*)::int AS n FROM step_attempts")).rows).toEqual([{ n: 0 }]);
			expect((await broken.pool.query("SELECT claimed_by, lease_token FROM jobs")).rows).toEqual([{ claimed_by: "worker-a", lease_token: job!.lease_token }]);

			const warnings = await checkRole(broken.worker.pool);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toMatch(/privileges on runs without a policy of row-level security/);
			// What a test that waits for a worker asks first, so that it does not wait for this one.
			await expect(assertWorkerSeesEveryRow(broken)).rejects.toThrow(/not shown every row of runs \(0 of 1\)/);
		});

		// Goes on from the test above: the policy on runs is gone already.
		it("on jobs as well: finds nothing to claim although a job is due", async () => {
			await broken.pool.query("DROP POLICY worker_all_rows ON jobs");
			await broken.pool.query("UPDATE jobs SET lease_expires_at = NOW() - INTERVAL '1 second'");
			expect(await dueJobs()).toBe(1);

			expect(await broken.worker.db.claimJob("worker-a", 30)).toBeNull();
			expect(await dueJobs()).toBe(1);

			const warnings = await checkRole(broken.worker.pool);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toMatch(/privileges on jobs, runs without a policy of row-level security/);
			await expect(assertWorkerSeesEveryRow(broken)).rejects.toThrow(/not shown every row of runs \(0 of 1\), jobs \(0 of 1\)/);
		});

		it("leaves the connection of the owner of the tables as it was after the comparison", async () => {
			await assertWorkerSeesEveryRow(broken).catch(() => undefined);
			for (let n = 0; n < 12; n++) {
				expect((await broken.pool.query("SELECT current_user = session_user AS same")).rows).toEqual([{ same: true }]);
			}
		});
	});

	describe("setRoleLogin", () => {
		const role = `tinyflow_test_role_${randomBytes(4).toString("hex")}`;

		/** Connects as the role and reports who the server says it is. */
		async function connectAs(password: string, schema?: string): Promise<string> {
			const pool = new Pool({ connectionString: roleConnectionString(url as string, role, password), max: 1, ...(schema ? { options: `-c search_path=${schema}` } : {}) });
			try {
				return (await pool.query("SELECT current_user")).rows[0].current_user;
			} finally {
				await pool.end();
			}
		}

		beforeAll(async () => {
			await t.pool.query(`CREATE ROLE ${role} NOLOGIN`);
		});

		afterAll(async () => {
			await t?.pool.query(`DROP OWNED BY ${role}`);
			await t?.pool.query(`DROP ROLE IF EXISTS ${role}`);
		});

		it("starts from a role that cannot log in", async () => {
			await expect(connectAs("anything")).rejects.toThrow();
		});

		it("gives the role a login with the password", async () => {
			await setRoleLogin(t.pool, role, "first-password");

			expect(await connectAs("first-password")).toBe(role);
			await expect(connectAs("wrong-password")).rejects.toMatchObject({ code: "28P01" });
		});

		it("replaces the password when it is called again", async () => {
			await setRoleLogin(t.pool, role, "second-password");

			expect(await connectAs("second-password")).toBe(role);
			await expect(connectAs("first-password")).rejects.toMatchObject({ code: "28P01" });
		});

		it("takes a password with quotes, a backslash, and SQL in it as it is", async () => {
			const password = `it's "quoted" \\ $1; DROP ROLE ${role}; --`;
			await setRoleLogin(t.pool, role, password);

			expect(await connectAs(password)).toBe(role);
		});

		it("gives the role nothing but the login", async () => {
			const result = await t.pool.query("SELECT rolcanlogin, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = $1", [role]);
			expect(result.rows).toEqual([{ rolcanlogin: true, rolsuper: false, rolcreaterole: false, rolcreatedb: false }]);
		});

		it("can be called for one role by several setups at once", async () => {
			await Promise.all(Array.from({ length: 8 }, () => setRoleLogin(t.pool, role, "same-password")));
			expect(await connectAs("same-password")).toBe(role);
		});

		it("fails for a role that does not exist, and names it", async () => {
			await expect(setRoleLogin(t.pool, "tinyflow_no_such_role", "password")).rejects.toThrow(/tinyflow_no_such_role/);
		});

		it("lets checkRole warn about a role that is no superuser but may create tables", async () => {
			await setRoleLogin(t.pool, role, "schema-password");
			await t.pool.query(`GRANT USAGE, CREATE ON SCHEMA ${t.schema} TO ${role}`);

			const pool = new Pool({ connectionString: roleConnectionString(url as string, role, "schema-password"), max: 1, options: `-c search_path=${t.schema}` });
			try {
				const warnings = await checkRole(pool);
				expect(warnings).toHaveLength(1);
				expect(warnings[0]).toContain(`"${role}"`);
				expect(warnings[0]).toMatch(/create tables/);
				expect(warnings[0]).not.toMatch(/superuser/);
				// It owns no table, so row-level security applies to it.
				expect(warnings[0]).not.toMatch(/row-level security/);
			} finally {
				await pool.end();
			}
		});
	});
});
