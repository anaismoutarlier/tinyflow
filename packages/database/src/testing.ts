import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { runMigrations } from "./migrator.js";
import { DatabaseClient } from "./queries.js";
import { API_ROLE, WORKER_ROLE, roleConnectionString, setRoleLogin } from "./roles.js";

/**
 * Helpers for integration tests that need a real PostgreSQL.
 *
 * Point TEST_DATABASE_URL at a disposable server, never at one that holds
 * data you care about. Each test database is its own schema, so test files
 * can run in parallel against the same server without seeing each other.
 */
export interface TestDatabase {
	/** Connected as the role that owns the tables. For seeding and for looking at what a test left behind. */
	pool: Pool;
	db: DatabaseClient;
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
		db: new DatabaseClient(pool),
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
	await pool.query("INSERT INTO workflow_drafts (workflow_id, definition_json) VALUES ($1, $2::jsonb)", [workflow.rows[0].id, JSON.stringify(definition)]);
	const version = await pool.query<{ id: string }>(
		"INSERT INTO workflow_versions (workflow_id, version, definition_json) VALUES ($1, 1, $2::jsonb) RETURNING id",
		[workflow.rows[0].id, JSON.stringify(definition)],
	);
	return version.rows[0].id;
}

/** Makes a claimed job look like its worker died: the lease is over, nobody released it. */
export async function expireLease(pool: Pool, jobId: string): Promise<void> {
	await pool.query("UPDATE jobs SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [jobId]);
}
