import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import { Client, Pool } from "pg";
import { API_ROLE, WORKER_ROLE, checkRole, resolveConnectionString, roleConnectionString, setRoleLogin } from "../roles.js";
import { createTestDatabase, seedUser, type TestDatabase } from "../testing.js";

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
			credentials: { api: [], worker: [] },
			draft_snapshots: { api: ["INSERT", "SELECT"], worker: ["SELECT"] },
			jobs: { api: ["DELETE", "INSERT", "SELECT"], worker: ["DELETE", "INSERT", "SELECT", "UPDATE"] },
			login_failures: { api: ["DELETE", "INSERT", "SELECT"], worker: [] },
			runs: { api: ["INSERT", "SELECT", "UPDATE"], worker: ["SELECT", "UPDATE"] },
			schema_migrations: { api: [], worker: [] },
			sessions: { api: [], worker: [] },
			step_attempts: { api: ["SELECT", "UPDATE"], worker: ["INSERT", "SELECT", "UPDATE"] },
			step_executions: { api: ["INSERT", "SELECT", "UPDATE"], worker: ["INSERT", "SELECT", "UPDATE"] },
			trigger_deliveries: { api: ["INSERT", "SELECT", "UPDATE"], worker: [] },
			users: { api: [], worker: [] },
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

		it("grants nothing on single columns that the table does not grant", async () => {
			const result = await t.pool.query("SELECT table_name, column_name, grantee FROM information_schema.column_privileges WHERE table_schema = $1 AND grantee = ANY($2)", [
				t.schema,
				[API_ROLE, WORKER_ROLE],
			]);
			const beyondTheTable = result.rows.filter((row) => {
				const table = EXPECTED[row.table_name as string];
				return !table || (row.grantee === API_ROLE ? table.api : table.worker).length === 0;
			});
			expect(beyondTheTable).toEqual([]);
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

		it.each([
			"SELECT * FROM login_lookup('admin')",
			"SELECT session_create(gen_random_uuid(), 'intruder', now() + interval '1 day')",
			"SELECT session_validate('intruder')",
			"SELECT session_destroy('intruder')",
			"SELECT sessions_delete_expired()",
		])("refuses the worker's role the function: %s", async (sql) => {
			await refused(t.worker.pool, sql);
		});

		it("keeps both roles out of credentials and of the migration record", async () => {
			for (const { pool } of roles()) {
				await refused(pool, "SELECT * FROM credentials");
				await refused(pool, "SELECT * FROM schema_migrations");
				await refused(pool, "INSERT INTO schema_migrations (filename) VALUES ('999_intruder.sql')");
			}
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

		it("warns about a superuser, by name", async () => {
			const { current_user: owner } = (await t.pool.query("SELECT current_user")).rows[0];
			const warnings = await checkRole(t.pool);

			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(`"${owner}"`);
			expect(warnings[0]).toMatch(/superuser/);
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
			} finally {
				await pool.end();
			}
		});
	});
});
