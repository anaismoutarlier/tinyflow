import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { runMigrations } from "./migrator.js";
import { DatabaseClient } from "./queries.js";
import { API_ROLE, WORKER_ROLE, checkRole, roleConnectionString, setRoleLogin } from "./roles.js";

/**
 * Helpers for integration tests that need a real PostgreSQL.
 *
 * Point TEST_DATABASE_URL at a disposable server, never at one that holds
 * data you care about. Each test database is its own schema, so test files
 * can run in parallel against the same server without seeing each other.
 */
export interface TestDatabase {
	/**
	 * Connected as the role that owns the tables. For seeding and for looking at
	 * what a test left behind. It has no DatabaseClient: no service connects as
	 * this role, and row-level security does not apply to it, so a call made
	 * through it would show nothing about what a service may do.
	 */
	pool: Pool;
	/** Connected as the API's role, with the API's grants only. What a test hands to the API. */
	api: RoleConnection;
	/** Connected as the worker's role, with the worker's grants only. What a test hands to a worker. */
	worker: RoleConnection;
	schema: string;
	/** Drops the schema and closes the pools. */
	destroy(): Promise<void>;
}

export interface RoleConnection {
	pool: Pool;
	db: DatabaseClient;
}

/**
 * The password the two roles have on a test server. Every test database of a
 * server shares the roles, so no test may give them another one.
 */
export const TEST_ROLE_PASSWORD = "tinyflow-test-role";

export interface TestDatabaseOptions {
	/** Migrations to apply. Default: all of them. A test of a migration passes the ones before it. */
	migrationsDir?: string;
}

export async function createTestDatabase(connectionString: string, options: TestDatabaseOptions = {}): Promise<TestDatabase> {
	const schema = `tinyflow_test_${randomBytes(6).toString("hex")}`;

	const admin = new Pool({ connectionString, max: 1 });
	try {
		await admin.query(`CREATE SCHEMA ${schema}`);
	} finally {
		await admin.end();
	}

	// Every connection of this pool resolves unqualified table names in the test schema.
	const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
	await runMigrations(pool, options.migrationsDir);

	// The roles exist once migration 005 has run on this server. A test that
	// applies only the migrations before it may find none; its role pools are
	// then of no use, and it does not use them (a pool connects on first use).
	const roles = await pool.query("SELECT rolname FROM pg_roles WHERE rolname = ANY($1)", [[API_ROLE, WORKER_ROLE]]);
	if (roles.rows.length === 2) {
		await setRoleLogin(pool, API_ROLE, TEST_ROLE_PASSWORD);
		await setRoleLogin(pool, WORKER_ROLE, TEST_ROLE_PASSWORD);
	}
	const connectAs = (role: string): RoleConnection => {
		const rolePool = new Pool({ connectionString: roleConnectionString(connectionString, role, TEST_ROLE_PASSWORD), options: `-c search_path=${schema}` });
		return { pool: rolePool, db: new DatabaseClient(rolePool) };
	};
	const api = connectAs(API_ROLE);
	const worker = connectAs(WORKER_ROLE);

	return {
		pool,
		api,
		worker,
		schema,
		async destroy() {
			await api.pool.end();
			await worker.pool.end();
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
			await pool.end();
		},
	};
}

/** Inserts a user that owns things in a test and returns its id. Nobody can log in as it. */
export async function seedUser(pool: Pool): Promise<string> {
	const user = await pool.query<{ id: string }>("INSERT INTO users (username, password_hash) VALUES ($1, 'not-a-real-hash') RETURNING id", [
		`test-${randomBytes(6).toString("hex")}`,
	]);
	return user.rows[0].id;
}

/**
 * Inserts the rows a run hangs off (user, workflow with its draft, published
 * version) and returns the workflow version id. The definition is stored as
 * given, as both the draft and version 1; it is not validated here.
 */
export async function seedWorkflowVersion(pool: Pool, definition: unknown): Promise<string> {
	const userId = await seedUser(pool);
	const workflow = await pool.query<{ id: string }>("INSERT INTO workflows (owner_id, name) VALUES ($1, 'test workflow') RETURNING id", [userId]);
	const workflowId = workflow.rows[0].id;
	await pool.query("INSERT INTO workflow_drafts (workflow_id, owner_id, definition_json) VALUES ($1, $2, $3::jsonb)", [workflowId, userId, JSON.stringify(definition)]);
	const version = await pool.query<{ id: string }>(
		"INSERT INTO workflow_versions (workflow_id, owner_id, version, definition_json) VALUES ($1, $2, 1, $3::jsonb) RETURNING id",
		[workflowId, userId, JSON.stringify(definition)],
	);
	return version.rows[0].id;
}

/**
 * Inserts a queued run of a published version, the pending step for its
 * trigger node, and the job for that step, and returns the ids of the run and
 * the step. The payload becomes the trigger step's input, and the three rows
 * get the owner of the version.
 *
 * For tests of the queue, which need a run to work on and not the checks of
 * the API's `startRun`: nothing here asks who owns the workflow, whether it
 * is archived, or whether the node is a trigger of the version.
 */
export async function seedRun(pool: Pool, params: { workflowVersionId: string; triggerNodeId: string; triggerPayload: unknown }): Promise<{ runId: string; stepExecutionId: string }> {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");

		// The run's workflow and owner are read from the version, so they cannot disagree with it.
		const version = await client.query<{ workflow_id: string; owner_id: string }>("SELECT workflow_id, owner_id FROM workflow_versions WHERE id = $1", [
			params.workflowVersionId,
		]);
		if (version.rows.length === 0) {
			throw new Error(`Workflow version ${params.workflowVersionId} not found`);
		}
		const { workflow_id: workflowId, owner_id: ownerId } = version.rows[0];

		// Serialized here and cast in the query: left to the driver, an array would
		// be sent as a PostgreSQL array and a string as invalid JSON.
		const run = await client.query<{ id: string }>(
			"INSERT INTO runs (workflow_id, owner_id, workflow_version_id, trigger_payload_json, status) VALUES ($1, $2, $3, $4::jsonb, 'queued') RETURNING id",
			[workflowId, ownerId, params.workflowVersionId, params.triggerPayload === undefined ? null : JSON.stringify(params.triggerPayload)],
		);
		const runId = run.rows[0].id;

		const step = await client.query<{ id: string }>(
			"INSERT INTO step_executions (run_id, owner_id, node_id, status, input_json) SELECT id, owner_id, $2, 'pending', trigger_payload_json FROM runs WHERE id = $1 RETURNING id",
			[runId, params.triggerNodeId],
		);
		const stepExecutionId = step.rows[0].id;

		await client.query("INSERT INTO jobs (step_execution_id, owner_id) VALUES ($1, $2)", [stepExecutionId, ownerId]);

		await client.query("COMMIT");
		return { runId, stepExecutionId };
	} catch (error) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

/** Makes a claimed job look like its worker died: the lease is over, nobody released it. */
export async function expireLease(pool: Pool, jobId: string): Promise<void> {
	await pool.query("UPDATE jobs SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [jobId]);
}

/** The tables the worker reads (migration 005). On each, a policy lets its role see the rows of every user (migration 008). */
const WORKER_TABLES = ["workflow_versions", "draft_snapshots", "runs", "step_executions", "step_attempts", "jobs"];

/**
 * Fails when the worker's role cannot work on this database: it is not shown
 * every row of the tables it works on, or `checkRole` has something to say
 * about it. For a test that is about to wait for a worker, once the run it
 * waits for is there.
 *
 * Row-level security hides rows without an error. A worker whose role has no
 * policy on one of these tables finds nothing to do and says nothing, and the
 * test would wait until its time is up; this fails at once, and names the
 * table. `checkRole` is asked as well for the table that has no row yet, where
 * nothing can be hidden and the worker is refused when it adds the first one.
 *
 * Everything is asked on one connection, in one snapshot, first as the owner
 * of the tables and then as the worker's role: a worker at work in the
 * meantime cannot make the two counts differ.
 */
export async function assertWorkerSeesEveryRow(t: TestDatabase): Promise<void> {
	const counts = `SELECT ${WORKER_TABLES.map((table) => `(SELECT count(*)::int FROM ${table}) AS ${table}`).join(", ")}`;
	const client = await t.pool.connect();
	try {
		await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
		const all = (await client.query<Record<string, number>>(counts)).rows[0];
		await client.query(`SET LOCAL ROLE ${WORKER_ROLE}`);
		const shown = (await client.query<Record<string, number>>(counts)).rows[0];
		const warnings = await checkRole(client);

		const hidden = WORKER_TABLES.filter((table) => shown[table] !== all[table]).map((table) => `${table} (${shown[table]} of ${all[table]})`);
		const found = hidden.length > 0 ? [`The worker's role is not shown every row of ${hidden.join(", ")}: row-level security hides rows without an error.`, ...warnings] : warnings;
		if (found.length > 0) {
			throw new Error(`${found.join(" ")} A worker cannot do its work on this database, and a test that waits for it waits until its time is up.`);
		}
	} finally {
		await client.query("ROLLBACK").catch(() => undefined);
		client.release();
	}
}
