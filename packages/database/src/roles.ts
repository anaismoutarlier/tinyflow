import type { Pool } from "pg";

/**
 * The two roles the services connect as. Migration 005 creates them and holds
 * their grants; the role that owns the tables (the one in DATABASE_URL) is for
 * the setup wizard and the migrations only.
 */
export const API_ROLE = "tinyflow_api";
export const WORKER_ROLE = "tinyflow_worker";

export type ServiceDatabaseVariable = "API_DATABASE_URL" | "WORKER_DATABASE_URL";

/**
 * The connection string of a service: its own variable, or DATABASE_URL when
 * that is not set. The fallback keeps an installation from before the roles
 * starting; `checkRole` then tells it that it connects as too powerful a role.
 */
export function resolveConnectionString(env: Record<string, string | undefined>, variable: ServiceDatabaseVariable): string | undefined {
	return env[variable] || env.DATABASE_URL || undefined;
}

/**
 * The same server and database as `connectionString`, as another role. The
 * rest of the string (host, port, database, `sslmode`, ...) is kept.
 */
export function roleConnectionString(connectionString: string, role: string, password: string): string {
	let url: URL;
	try {
		url = new URL(connectionString);
	} catch {
		throw new Error("Not a connection string of the form postgresql://user:password@host:port/database");
	}
	if (url.host === "") {
		throw new Error("A connection string without a host (postgresql://user:password@host:port/database) cannot be given another user");
	}
	// Encoded here: the setters of URL leave a "%" as it is, and the reader
	// of the string would then take "%41" in a password for an "A".
	url.username = encodeURIComponent(role);
	url.password = encodeURIComponent(password);
	return url.href;
}

/**
 * Lets `role` log in with `password`; called again, it replaces the password.
 * The role must exist (migration 005 creates the two that are used).
 *
 * The password is sent to the server inside the statement, as PostgreSQL has
 * no other form of it. A server that logs statements writes it to its log.
 */
export async function setRoleLogin(pool: Pool, role: string, password: string): Promise<void> {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		// Two setups changing one role at the same time fail with "tuple concurrently updated".
		await client.query("SELECT pg_advisory_xact_lock(hashtext('tinyflow_roles'))");
		// ALTER ROLE takes no parameters, so the server writes the statement itself and does the quoting.
		const statement = await client.query<{ sql: string }>("SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS sql", [role, password]);
		await client.query(statement.rows[0].sql);
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	} finally {
		client.release();
	}
}

/**
 * Asks the server who this pool is connected as and returns a warning for
 * each thing that role can do that a service should not be able to. An empty
 * list for the roles of migration 005.
 */
export async function checkRole(pool: Pool): Promise<string[]> {
	const result = await pool.query<{ role: string; schema: string | null; superuser: boolean | null; can_create: boolean | null }>(`
		SELECT
			current_user AS role,
			current_schema() AS schema,
			(SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
			has_schema_privilege(current_schema(), 'CREATE') AS can_create
	`);
	const { role, schema, superuser, can_create: canCreate } = result.rows[0];
	const advice = `Run the setup wizard with passwords for ${API_ROLE} and ${WORKER_ROLE}, and connect with API_DATABASE_URL / WORKER_DATABASE_URL.`;

	if (superuser) {
		return [`Connected to PostgreSQL as "${role}", a superuser: nothing in the database limits what this process can read, change, or drop. ${advice}`];
	}
	if (canCreate) {
		return [`Connected to PostgreSQL as "${role}", which may create tables in schema "${schema}": this is a role for migrations, not for a service. ${advice}`];
	}
	return [];
}
