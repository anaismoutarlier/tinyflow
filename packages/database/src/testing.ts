import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { runMigrations } from "./migrator.js";
import { DatabaseClient } from "./queries.js";

/**
 * Helpers for integration tests that need a real PostgreSQL.
 *
 * Point TEST_DATABASE_URL at a disposable server, never at one that holds
 * data you care about. Each test database is its own schema, so test files
 * can run in parallel against the same server without seeing each other.
 */
export interface TestDatabase {
	pool: Pool;
	db: DatabaseClient;
	schema: string;
	/** Drops the schema and closes the pool. */
	destroy(): Promise<void>;
}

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

	return {
		pool,
		db: new DatabaseClient(pool),
		schema,
		async destroy() {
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
