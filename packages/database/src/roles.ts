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
 * Asks the server who this connection is and returns a warning for each thing
 * that is wrong with the role for a service. An empty list for the roles of
 * migration 005 on a database as the migrations leave it.
 *
 * A role that can do too much: row-level security (migration 008) does not
 * apply to a superuser, to a role with BYPASSRLS, or to the role that owns the
 * tables. The worker's own role is none of these: it is let through by a
 * policy, and is not warned about.
 *
 * A role that can reach too little: one with a privilege on a table that has
 * row-level security and no policy for it. PostgreSQL shows such a role no row
 * and reports no error, so a service in that state looks idle, not broken. A
 * policy counts when it is there for the role and the command; what it says is
 * not looked at.
 */
export async function checkRole(db: Pick<Pool, "query">): Promise<string[]> {
	const result = await db.query<{
		role: string;
		schema: string | null;
		superuser: boolean | null;
		bypass_rls: boolean | null;
		can_create: boolean | null;
		owns_tables: boolean;
		closed_tables: string[] | null;
	}>(`
		SELECT
			current_user AS role,
			current_schema() AS schema,
			(SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
			(SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass_rls,
			has_schema_privilege(current_schema(), 'CREATE') AS can_create,
			EXISTS (
				SELECT 1
				FROM pg_class c
				WHERE c.relnamespace = current_schema()::regnamespace
					AND c.relkind IN ('r', 'p')
					AND c.relrowsecurity
					AND NOT c.relforcerowsecurity
					AND pg_has_role(current_user, c.relowner, 'USAGE')
			) AS owns_tables,
			(
				SELECT array_agg(c.relname::text ORDER BY c.relname)
				FROM pg_class c
				WHERE c.relnamespace = current_schema()::regnamespace
					AND c.relkind IN ('r', 'p')
					AND c.relrowsecurity
					AND (c.relforcerowsecurity OR NOT pg_has_role(current_user, c.relowner, 'USAGE'))
					AND EXISTS (
						SELECT 1
						FROM (VALUES ('SELECT', 'r'), ('INSERT', 'a'), ('UPDATE', 'w'), ('DELETE', 'd')) AS command(privilege, letter)
						WHERE has_table_privilege(c.oid, command.privilege)
							AND NOT EXISTS (
								SELECT 1
								FROM pg_policy p
								WHERE p.polrelid = c.oid
									AND p.polpermissive
									AND p.polcmd::text IN ('*', command.letter)
									AND (0 = ANY (p.polroles) OR EXISTS (SELECT 1 FROM unnest(p.polroles) AS member(oid) WHERE pg_has_role(current_user, member.oid, 'USAGE')))
							)
					)
			) AS closed_tables
	`);
	const { role, schema, superuser, bypass_rls: bypassRls, can_create: canCreate, owns_tables: ownsTables, closed_tables: closedTables } = result.rows[0];
	const advice = `Run the setup wizard with passwords for ${API_ROLE} and ${WORKER_ROLE}, and connect with API_DATABASE_URL / WORKER_DATABASE_URL.`;
	const warnings: string[] = [];

	if (superuser) {
		warnings.push(`Connected to PostgreSQL as "${role}", a superuser: nothing in the database limits what this process can read, change, or drop. ${advice}`);
	} else if (canCreate) {
		warnings.push(`Connected to PostgreSQL as "${role}", which may create tables in schema "${schema}": this is a role for migrations, not for a service. ${advice}`);
	}

	const outsideThePolicies = superuser ? "a superuser" : bypassRls ? "which has BYPASSRLS" : ownsTables ? "which owns the tables" : null;
	if (outsideThePolicies) {
		warnings.push(
			`Connected to PostgreSQL as "${role}", ${outsideThePolicies}: row-level security does not apply to it, so the database does not keep this process to the rows of one user. ${advice}`,
		);
	}

	// A superuser and a role with BYPASSRLS need no policy; a table's owner is left out by the query.
	if (!superuser && !bypassRls && closedTables) {
		// The wizard cannot help a role that is the right one already: there the policies are what is wrong.
		const isServiceRole = role === API_ROLE || role === WORKER_ROLE;
		const remedy = isServiceRole ? "The policies of this database are not the ones the migrations create; docs/database-diagram.md lists them." : advice;
		warnings.push(
			`Connected to PostgreSQL as "${role}", which has privileges on ${closedTables.join(", ")} without a policy of row-level security to go with them: it finds no row there, to read or to change, and PostgreSQL does not report that as an error. ${remedy}`,
		);
	}
	return warnings;
}
