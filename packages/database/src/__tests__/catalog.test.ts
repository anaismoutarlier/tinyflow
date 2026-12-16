import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Pool } from "pg";
import { USER_ID_SETTING } from "../queries.js";
import { API_ROLE, WORKER_ROLE } from "../roles.js";
import { createTestDatabase, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

type Queryable = Pick<Pool, "query">;

/** The condition of the owner policy (PHASE_3_PLAN.md, R6), as PostgreSQL writes it back. */
const OWNER_CONDITION = "(owner_id = (NULLIF(current_setting('tinyflow.user_id'::text, true), ''::text))::uuid)";

interface Policy {
	name: string;
	using: string | null;
	check: string | null;
}

/** The API's role: the rows of the user the transaction has stated, for what is read and for what is written. */
const OWN_ROWS: Policy = { name: "api_own_rows", using: OWNER_CONDITION, check: null };
/** The worker's role: every row. It works on the jobs of all users. */
const ALL_ROWS: Policy = { name: "worker_all_rows", using: "true", check: "true" };
/** No policy for the role: with row-level security on, no row. */
const NONE = null;
/** A table without row-level security, because no row of it belongs to a user. */
const NO_USER_DATA = "no user's data";

// Every table of the schema has a line here. A migration that adds a table
// makes this test fail until someone has decided whose rows it holds, and has
// written the policies (or has said here that it holds no user's data).
const TABLES: Record<string, typeof NO_USER_DATA | { api: Policy | null; worker: Policy | null }> = {
	credentials: { api: OWN_ROWS, worker: NONE },
	draft_snapshots: { api: OWN_ROWS, worker: ALL_ROWS },
	jobs: { api: OWN_ROWS, worker: ALL_ROWS },
	login_failures: NO_USER_DATA,
	runs: { api: OWN_ROWS, worker: ALL_ROWS },
	schema_migrations: NO_USER_DATA,
	sessions: { api: OWN_ROWS, worker: NONE },
	step_attempts: { api: OWN_ROWS, worker: ALL_ROWS },
	step_executions: { api: OWN_ROWS, worker: ALL_ROWS },
	step_logs: { api: OWN_ROWS, worker: ALL_ROWS },
	trigger_deliveries: { api: OWN_ROWS, worker: NONE },
	users: { api: NONE, worker: NONE },
	webhooks: { api: OWN_ROWS, worker: NONE },
	workflow_drafts: { api: OWN_ROWS, worker: NONE },
	workflow_versions: { api: OWN_ROWS, worker: ALL_ROWS },
	workflows: { api: OWN_ROWS, worker: NONE },
};

const OWNER = "the owner of the tables";

interface FunctionLine {
	owner: string;
	securityDefiner: boolean;
	settings: string[] | null;
	/** Who has been granted EXECUTE. "PUBLIC" is every role, and is what a new function starts with. */
	mayExecute: string[];
	api: boolean;
	worker: boolean;
}

/** Runs with the rights of the owner of the tables, on the tables of its own schema, for the API's role alone. */
const FOR_THE_API: FunctionLine = {
	owner: OWNER,
	securityDefiner: true,
	settings: ["search_path=<schema>, pg_temp"],
	mayExecute: [OWNER, API_ROLE],
	api: true,
	worker: false,
};

/** The same, for the worker's role alone (migration 013). */
const FOR_THE_WORKER: FunctionLine = {
	owner: OWNER,
	securityDefiner: true,
	settings: ["search_path=<schema>, pg_temp"],
	mayExecute: [OWNER, WORKER_ROLE],
	api: false,
	worker: true,
};

// Every function of the schema has a line here, under the name PostgreSQL
// gives it. A new function is executable by every role until a migration
// takes that away, so one that is added fails this test until it is listed.
const FUNCTIONS: Record<string, FunctionLine> = {
	"credential_for_run(uuid, text)": FOR_THE_WORKER,
	"login_lookup(text)": FOR_THE_API,
	"session_create(uuid, text, timestamp with time zone)": FOR_THE_API,
	"session_destroy(text)": FOR_THE_API,
	"session_validate(text)": FOR_THE_API,
	"sessions_delete_expired()": FOR_THE_API,
	"webhook_lookup(text)": FOR_THE_API,
};

interface TableState {
	rowSecurity: boolean;
	forced: boolean;
	policies: { name: string; roles: string[]; command: string; kind: string; using: string | null; check: string | null }[];
}

/** What the catalog says about the tables of the schema: row-level security, and every policy as PostgreSQL holds it. */
async function readTables(db: Queryable, schema: string): Promise<Record<string, TableState>> {
	const tables = await db.query<{ table: string; row_security: boolean; forced: boolean }>(
		`
		SELECT c.relname AS table, c.relrowsecurity AS row_security, c.relforcerowsecurity AS forced
		FROM pg_class c
		WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r', 'p')
		ORDER BY c.relname
		`,
		[schema],
	);
	const policies = await db.query<{ table: string; name: string; roles: string[]; command: string; kind: string; using: string | null; check: string | null }>(
		`
		SELECT tablename AS table, policyname AS name, roles::text[] AS roles, cmd AS command, permissive AS kind, qual AS using, with_check AS check
		FROM pg_policies
		WHERE schemaname = $1
		ORDER BY tablename, policyname
		`,
		[schema],
	);

	const state: Record<string, TableState> = {};
	for (const row of tables.rows) state[row.table] = { rowSecurity: row.row_security, forced: row.forced, policies: [] };
	for (const { table, ...policy } of policies.rows) state[table].policies.push(policy);
	return state;
}

/** What `TABLES` says the catalog holds. */
function expectedTables(): Record<string, TableState> {
	const state: Record<string, TableState> = {};
	for (const [table, line] of Object.entries(TABLES)) {
		if (line === NO_USER_DATA) {
			state[table] = { rowSecurity: false, forced: false, policies: [] };
			continue;
		}
		const policies: TableState["policies"] = [];
		// One policy per table and role, for all commands; a row is allowed by a policy or not at all.
		if (line.api) policies.push({ ...line.api, roles: [API_ROLE], command: "ALL", kind: "PERMISSIVE" });
		if (line.worker) policies.push({ ...line.worker, roles: [WORKER_ROLE], command: "ALL", kind: "PERMISSIVE" });
		state[table] = { rowSecurity: true, forced: false, policies: policies.sort((a, b) => a.name.localeCompare(b.name)) };
	}
	return state;
}

/** What the catalog says about the functions of the schema. */
async function readFunctions(db: Queryable, schema: string): Promise<Record<string, FunctionLine>> {
	// A function nobody has revoked anything on has no list of its own (NULL):
	// its owner and PUBLIC may then execute it.
	const result = await db.query<{
		signature: string;
		owner: string;
		table_owner: string;
		security_definer: boolean;
		settings: string[] | null;
		may_execute: string[] | null;
		api: boolean;
		worker: boolean;
	}>(
		`
		SELECT p.proname || '(' || oidvectortypes(p.proargtypes) || ')' AS signature,
			pg_get_userbyid(p.proowner) AS owner,
			(SELECT tableowner::text FROM pg_tables WHERE schemaname = $1 AND tablename = 'users') AS table_owner,
			p.prosecdef AS security_definer,
			p.proconfig AS settings,
			(
				SELECT array_agg((CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END)::text)
				FROM aclexplode(p.proacl) a
				WHERE a.privilege_type = 'EXECUTE'
			) AS may_execute,
			has_function_privilege($2, p.oid, 'EXECUTE') AS api,
			has_function_privilege($3, p.oid, 'EXECUTE') AS worker
		FROM pg_proc p
		WHERE p.pronamespace = $1::regnamespace
		ORDER BY 1
		`,
		[schema, API_ROLE, WORKER_ROLE],
	);

	const state: Record<string, FunctionLine> = {};
	for (const row of result.rows) {
		const named = (role: string): string => (role === row.table_owner ? OWNER : role);
		state[row.signature] = {
			owner: named(row.owner),
			securityDefiner: row.security_definer,
			settings: row.settings?.map((setting) => setting.split(schema).join("<schema>")) ?? null,
			mayExecute: (row.may_execute ?? [row.owner, "PUBLIC"]).map(named).sort(),
			api: row.api,
			worker: row.worker,
		};
	}
	return state;
}

describe.skipIf(!url)("the catalog", () => {
	let t: TestDatabase;

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
	});

	afterAll(async () => {
		await t?.destroy();
	});

	/** What the catalog says after `change`, which is taken back. */
	async function after<T>(change: string, read: (db: Queryable) => Promise<T>): Promise<T> {
		const client = await t.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(change);
			return await read(client);
		} finally {
			await client.query("ROLLBACK").catch(() => undefined);
			client.release();
		}
	}

	describe("row-level security", () => {
		it("is decided for every table of the schema: on, with the policy of each role as listed, or off for a table without a user's data", async () => {
			expect(await readTables(t.pool, t.schema)).toEqual(expectedTables());
		});

		it("is forced on no table: the owner of the tables, and the functions that run with its rights, stay outside the policies", async () => {
			const forced = Object.entries(await readTables(t.pool, t.schema)).filter(([, table]) => table.forced);
			expect(forced.map(([name]) => name)).toEqual([]);
		});

		it("is on for every table with an owner_id, fourteen of them", async () => {
			const result = await t.pool.query<{ table_name: string }>(
				"SELECT table_name::text FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'owner_id' ORDER BY table_name",
				[t.schema],
			);
			const withOwner = result.rows.map((row) => row.table_name);
			const secured = Object.entries(await readTables(t.pool, t.schema))
				.filter(([, table]) => table.rowSecurity)
				.map(([name]) => name);

			expect(withOwner).toHaveLength(14);
			expect(secured).toEqual(withOwner);
		});

		it("compares the owner with the setting the methods of DatabaseClient state", () => {
			expect(USER_ID_SETTING).toBe("tinyflow.user_id");
			expect(OWNER_CONDITION).toContain(`current_setting('${USER_ID_SETTING}'::text, true)`);
		});

		it("gives the API's role thirteen policies and the worker's role seven", () => {
			const lines = Object.values(TABLES).filter((line) => line !== NO_USER_DATA);
			expect(lines.filter((line) => line.api).length).toBe(13);
			expect(lines.filter((line) => line.worker).length).toBe(7);
		});

		// The test above is of use only if it fails when it should.
		it.each([
			["a table nobody has decided about", "CREATE TABLE intruder (id uuid PRIMARY KEY, owner_id uuid)"],
			["a table that has lost row-level security", "ALTER TABLE runs DISABLE ROW LEVEL SECURITY"],
			["a forced table", "ALTER TABLE runs FORCE ROW LEVEL SECURITY"],
			["a policy that is gone", "DROP POLICY worker_all_rows ON jobs"],
			["a policy with another condition", "ALTER POLICY api_own_rows ON runs USING (true)"],
			["a policy with a condition of its own for rows written", "ALTER POLICY api_own_rows ON runs WITH CHECK (true)"],
			["a policy for other roles", "ALTER POLICY api_own_rows ON runs TO PUBLIC"],
			["a second policy on a table", `CREATE POLICY intruder ON runs FOR SELECT TO ${API_ROLE} USING (true)`],
			["a policy on a table said to hold no user's data", `CREATE POLICY intruder ON login_failures TO ${API_ROLE} USING (true)`],
			["row-level security on a table said to hold no user's data", "ALTER TABLE login_failures ENABLE ROW LEVEL SECURITY"],
		])("is found to differ from the list by %s", async (_name, change) => {
			expect(await after(change, (db) => readTables(db, t.schema))).not.toEqual(expectedTables());
			expect(await readTables(t.pool, t.schema)).toEqual(expectedTables());
		});
	});

	describe("the functions", () => {
		it("are the ones listed, each with its owner, whose rights it runs with, where it looks for tables, and who may execute it", async () => {
			expect(await readFunctions(t.pool, t.schema)).toEqual(FUNCTIONS);
		});

		it.each([
			["a function nobody has decided about, which every role may execute", "CREATE FUNCTION intruder() RETURNS integer LANGUAGE sql AS 'SELECT 1'"],
			["a function that runs with the rights of its caller", "ALTER FUNCTION login_lookup(text) SECURITY INVOKER"],
			["a function that looks for its tables where the caller says", "ALTER FUNCTION login_lookup(text) RESET search_path"],
			["a function the worker's role may execute", `GRANT EXECUTE ON FUNCTION login_lookup(text) TO ${WORKER_ROLE}`],
			["a function every role may execute", "GRANT EXECUTE ON FUNCTION session_validate(text) TO PUBLIC"],
			["a function the API's role may not execute", `REVOKE EXECUTE ON FUNCTION session_create(uuid, text, timestamp with time zone) FROM ${API_ROLE}`],
			["the worker's function, which the API's role may execute", `GRANT EXECUTE ON FUNCTION credential_for_run(uuid, text) TO ${API_ROLE}`],
			["the worker's function, which the worker's role may not execute", `REVOKE EXECUTE ON FUNCTION credential_for_run(uuid, text) FROM ${WORKER_ROLE}`],
		])("are found to differ from the list by %s", async (_name, change) => {
			expect(await after(change, (db) => readFunctions(db, t.schema))).not.toEqual(FUNCTIONS);
			expect(await readFunctions(t.pool, t.schema)).toEqual(FUNCTIONS);
		});
	});
});
