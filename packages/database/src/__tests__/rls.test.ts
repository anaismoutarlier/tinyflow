import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import { Client, Pool, type PoolClient } from "pg";
import { runMigrations } from "../migrator.js";
import { USER_ID_SETTING } from "../queries.js";
import { API_ROLE, WORKER_ROLE, checkRole, roleConnectionString, setRoleLogin } from "../roles.js";
import { TEST_ROLE_PASSWORD, createTestDatabase, seedUser, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

type Command = "SELECT" | "INSERT" | "UPDATE" | "DELETE";
type Queryable = Pick<Pool, "query">;

/**
 * The twelve tables with a policy for the API's role (migrations 008 and 011), and what
 * the privileges of migrations 005, 007, 011, and 012 let each role send at all. `chain`
 * marks the tables below a workflow, a parent before what hangs off it.
 *
 * A command is listed when the role has it on the table as a whole. On
 * `credentials` the API's role has SELECT and UPDATE as well, on single
 * columns (migration 012): it may not read a whole row, which is what the
 * tests of this file do.
 */
const TABLES: { name: string; chain: boolean; api: Command[]; worker: Command[] }[] = [
	{ name: "workflows", chain: true, api: ["SELECT", "INSERT", "UPDATE"], worker: [] },
	{ name: "workflow_drafts", chain: true, api: ["SELECT", "INSERT", "UPDATE"], worker: [] },
	{ name: "workflow_versions", chain: true, api: ["SELECT", "INSERT"], worker: ["SELECT"] },
	{ name: "draft_snapshots", chain: true, api: ["SELECT", "INSERT"], worker: ["SELECT"] },
	{ name: "runs", chain: true, api: ["SELECT", "INSERT", "UPDATE"], worker: ["SELECT", "UPDATE"] },
	{ name: "trigger_deliveries", chain: true, api: ["SELECT", "INSERT", "UPDATE"], worker: [] },
	{ name: "step_executions", chain: true, api: ["SELECT", "INSERT", "UPDATE"], worker: ["SELECT", "INSERT", "UPDATE"] },
	{ name: "step_attempts", chain: true, api: ["SELECT", "UPDATE"], worker: ["SELECT", "INSERT", "UPDATE"] },
	{ name: "step_logs", chain: true, api: ["SELECT"], worker: ["INSERT"] },
	{ name: "jobs", chain: true, api: ["SELECT", "INSERT", "DELETE"], worker: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
	{ name: "webhooks", chain: true, api: ["INSERT", "UPDATE", "DELETE"], worker: [] },
	{ name: "sessions", chain: false, api: [], worker: [] },
	{ name: "credentials", chain: false, api: ["INSERT", "DELETE"], worker: [] },
];

/** The fourteen tables with row-level security: the thirteen, and `users`, which has no policy. */
const THIRTEEN = [...TABLES.map((table) => table.name), "users"];

/**
 * Each test runs twice. Once on the database as the migrations leave it, for
 * every command the role may send. Once on a database where the API's role has
 * been given all four commands on the thirteen tables (and the worker's role may
 * read them): there a missing privilege answers nothing, so every answer is
 * the policy's. That is the only way to see the policy of `sessions`, on
 * which the API has no privilege, and the only way these tests see the one of
 * `credentials`, where the API may not read the sealed secret and so no whole
 * row (migration-012.test.ts asks the same of the policy with the columns the
 * API may read).
 */
const DATABASES = [
	{ name: "the database as migrated", widened: false },
	{ name: "a database where the roles have privileges on all thirteen tables", widened: true },
];

const INSUFFICIENT_PRIVILEGE = "42501";
const UNIQUE_VIOLATION = "23505";

// PostgreSQL reports a row that a policy refuses with the code of a missing
// privilege. The message tells the two apart.
const refusedByPolicy = (table: string) => ({ code: INSUFFICIENT_PRIVILEGE, message: expect.stringContaining(`row-level security policy for table "${table}"`) });
const refusedByPrivilege = (table: string) => ({ code: INSUFFICIENT_PRIVILEGE, message: `permission denied for table ${table}` });

const count = async (db: Queryable, table: string): Promise<number> => (await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
const owners = async (db: Queryable, table: string): Promise<string[]> =>
	(await db.query<{ owner_id: string }>(`SELECT owner_id FROM ${table} ORDER BY owner_id`)).rows.map((row) => row.owner_id);

/** One row in each of the twelve tables for `ownerId`: a workflow and everything below it, a session, a credential. */
async function seedChain(db: Queryable, ownerId: string): Promise<void> {
	const id = async (sql: string, params: unknown[]): Promise<string> => (await db.query<{ id: string }>(sql, params)).rows[0].id;

	const workflow = await id("INSERT INTO workflows (owner_id, name) VALUES ($1, 'a workflow') RETURNING id", [ownerId]);
	await db.query("INSERT INTO workflow_drafts (workflow_id, owner_id, definition_json) VALUES ($1, $2, '{}')", [workflow, ownerId]);
	const version = await id("INSERT INTO workflow_versions (workflow_id, owner_id, version, definition_json) VALUES ($1, $2, 1, '{}') RETURNING id", [workflow, ownerId]);
	await db.query("INSERT INTO draft_snapshots (workflow_id, owner_id, definition_json) VALUES ($1, $2, '{}')", [workflow, ownerId]);
	const run = await id("INSERT INTO runs (workflow_id, owner_id, workflow_version_id) VALUES ($1, $2, $3) RETURNING id", [workflow, ownerId, version]);
	await db.query("INSERT INTO trigger_deliveries (workflow_id, owner_id, source, delivery_id, run_id) VALUES ($1, $2, 'manual', gen_random_uuid()::text, $3)", [
		workflow,
		ownerId,
		run,
	]);
	const step = await id("INSERT INTO step_executions (run_id, owner_id, node_id) VALUES ($1, $2, 'trigger') RETURNING id", [run, ownerId]);
	await db.query("INSERT INTO step_attempts (step_execution_id, owner_id, attempt_no) VALUES ($1, $2, 1)", [step, ownerId]);
	await db.query("INSERT INTO step_logs (owner_id, run_id, step_execution_id, attempt_no, source, level, message) VALUES ($1, $2, $3, 1, 'node', 'info', 'a record')", [
		ownerId,
		run,
		step,
	]);
	await db.query("INSERT INTO jobs (step_execution_id, owner_id) VALUES ($1, $2)", [step, ownerId]);
	// One webhook per workflow, and the hash of a token is unique.
	await db.query("INSERT INTO webhooks (workflow_id, owner_id, token_hash) VALUES ($1, $2, encode(sha256(gen_random_uuid()::text::bytea), 'hex'))", [workflow, ownerId]);
	await db.query(
		"INSERT INTO sessions (owner_id, user_id, token_hash, expires_at) VALUES ($1, $1, encode(sha256(gen_random_uuid()::text::bytea), 'hex'), now() + interval '1 hour')",
		[ownerId],
	);
	// A user has one credential of a name, and this is called more than once for a user.
	await db.query(
		"INSERT INTO credentials (owner_id, kind, name, allowed_hosts, key_id, encrypted_secret) VALUES ($1, 'apiKey', 'c_' || replace(gen_random_uuid()::text, '-', ''), ARRAY['api.example.com'], 'a key', '\\x00')",
		[ownerId],
	);
}

/**
 * Runs `fn` in a transaction that has stated `userId` the way `asUser` of
 * DatabaseClient does (no user for `null`), and rolls it back: no test changes
 * the rows the others read, also when a policy is missing and a statement
 * reaches rows it should not.
 */
async function stated<T>(pool: Pool, userId: string | null, fn: (client: PoolClient) => Promise<T>): Promise<T> {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		if (userId !== null) await client.query(`SELECT set_config('${USER_ID_SETTING}', $1, true)`, [userId]);
		return await fn(client);
	} finally {
		await client.query("ROLLBACK").catch(() => undefined);
		client.release();
	}
}

/** Inserts the row it is given, every column as it is: a row read by the owner of the tables, tried again as a role. */
const insertCopy = (db: Queryable, table: string, row: unknown) => db.query(`INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table}, $1::jsonb)).*`, [JSON.stringify(row)]);

describe.skipIf(!url)("row-level security", () => {
	describe.each(DATABASES)("in $name", ({ widened }) => {
		let t: TestDatabase;
		let alice: string;
		let bob: string;
		let carol: string;

		// Alice has one row in each table, Bob two, Carol none.
		const ROWS_OF_ALICE = 1;
		const ROWS_OF_BOB = 2;
		const ROWS = ROWS_OF_ALICE + ROWS_OF_BOB;

		const mayAsApi = (table: (typeof TABLES)[number], command: Command): boolean => widened || table.api.includes(command);
		/** A row of `table` that belongs to `ownerId`, read by the owner of the tables. */
		const rowOf = async (table: string, ownerId: string): Promise<unknown> =>
			(await t.pool.query(`SELECT to_jsonb(x) AS row FROM ${table} x WHERE owner_id = $1 LIMIT 1`, [ownerId])).rows[0].row;

		beforeAll(async () => {
			t = await createTestDatabase(url as string);
			if (widened) {
				await t.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${THIRTEEN.join(", ")} TO ${API_ROLE}`);
				await t.pool.query(`GRANT SELECT ON ${THIRTEEN.join(", ")} TO ${WORKER_ROLE}`);
			}

			alice = await seedUser(t.pool);
			bob = await seedUser(t.pool);
			carol = await seedUser(t.pool);
			await seedChain(t.pool, alice);
			await seedChain(t.pool, bob);
			await seedChain(t.pool, bob);
		});

		afterAll(async () => {
			await t?.destroy();
		});

		describe("what the tests start from", () => {
			it("holds one row of Alice and two of Bob in every table, as the owner of the tables sees it", async () => {
				for (const { name } of TABLES) {
					expect(await owners(t.pool, name), name).toEqual([alice, bob, bob].sort());
				}
			});

			it("gives each role the commands this file takes it to have", async () => {
				const result = await t.pool.query<{ table: string; role: string; command: Command }>(
					`
					SELECT c.relname AS table, r.role, p.command
					FROM pg_class c
					CROSS JOIN unnest($2::text[]) AS r(role)
					CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p(command)
					WHERE c.relnamespace = $1::regnamespace
						AND c.relname = ANY($3)
						AND has_table_privilege(r.role, c.oid, p.command)
					`,
					[t.schema, [API_ROLE, WORKER_ROLE], THIRTEEN],
				);
				const granted = (role: string, table: string): Command[] =>
					(["SELECT", "INSERT", "UPDATE", "DELETE"] as const).filter((command) => result.rows.some((row) => row.role === role && row.table === table && row.command === command));

				for (const table of TABLES) {
					expect(granted(API_ROLE, table.name), table.name).toEqual(widened ? ["SELECT", "INSERT", "UPDATE", "DELETE"] : table.api);
					expect(granted(WORKER_ROLE, table.name), table.name).toEqual(widened ? [...new Set<Command>(["SELECT", ...table.worker])] : table.worker);
				}
				expect(granted(API_ROLE, "users")).toEqual(widened ? ["SELECT", "INSERT", "UPDATE", "DELETE"] : []);
				expect(granted(WORKER_ROLE, "users")).toEqual(widened ? ["SELECT"] : []);
			});
		});

		// A privilege on a table with row-level security and no policy for the
		// role gives no error and no row. `checkRole` tells a service so.
		describe("the check at startup", () => {
			const closedTo = async (pool: Pool): Promise<string[]> => {
				const warnings = await checkRole(pool);
				const tables = warnings.map((warning) => /privileges on (.+) without a policy of row-level security/.exec(warning)?.[1]);
				expect(tables.every((names) => names !== undefined), warnings.join("\n")).toBe(true);
				return tables.flatMap((names) => (names as string).split(", "));
			};

			if (!widened) {
				it("has nothing to say to either role: each has a policy wherever it has a privilege", async () => {
					expect(await checkRole(t.api.pool)).toEqual([]);
					expect(await checkRole(t.worker.pool)).toEqual([]);
				});
			} else {
				it("tells the API's role that users is closed to it, and names none of the twelve tables it has a policy on", async () => {
					expect(await closedTo(t.api.pool)).toEqual(["users"]);
				});

				it("tells the worker's role of the seven tables it may read and has no policy on", async () => {
					const withoutPolicy = ["users", ...TABLES.filter((table) => table.worker.length === 0).map((table) => table.name)].sort();

					expect(withoutPolicy).toHaveLength(7);
					expect(await closedTo(t.worker.pool)).toEqual(withoutPolicy);
				});
			}
		});

		describe.each(TABLES)("$name, as the API's role", (table) => {
			const { name } = table;

			if (!mayAsApi(table, "SELECT")) {
				// Nothing to see of the policy here: the privilege is asked first.
				it("is closed by the role's privileges before any policy is asked", async () => {
					await expect(t.api.pool.query(`SELECT * FROM ${name}`)).rejects.toMatchObject(refusedByPrivilege(name));
					await expect(stated(t.api.pool, alice, (client) => client.query(`SELECT * FROM ${name}`))).rejects.toMatchObject(refusedByPrivilege(name));
				});
				return;
			}

			it("shows no row when no user is stated", async () => {
				expect(await count(t.api.pool, name)).toBe(0);
				expect((await t.api.pool.query(`SELECT * FROM ${name} WHERE owner_id = $1`, [alice])).rows).toEqual([]);
			});

			it("shows a stated user their own rows and no others", async () => {
				expect(await stated(t.api.pool, alice, (client) => owners(client, name))).toEqual([alice]);
				expect(await stated(t.api.pool, bob, (client) => owners(client, name))).toEqual([bob, bob]);
				expect(await stated(t.api.pool, carol, (client) => owners(client, name))).toEqual([]);

				// Also when the statement asks for the rows of the other user by name.
				const asked = await stated(t.api.pool, alice, (client) => client.query(`SELECT * FROM ${name} WHERE owner_id = $1`, [bob]));
				expect(asked.rows).toEqual([]);
			});

			it("shows no row on the same connection once the transaction has ended", async () => {
				const client = await t.api.pool.connect();
				try {
					await client.query("BEGIN");
					await client.query(`SELECT set_config('${USER_ID_SETTING}', $1, true)`, [alice]);
					expect(await count(client, name)).toBe(ROWS_OF_ALICE);
					await client.query("COMMIT");
					expect(await count(client, name)).toBe(0);

					await client.query("BEGIN");
					await client.query(`SELECT set_config('${USER_ID_SETTING}', $1, true)`, [bob]);
					expect(await count(client, name)).toBe(ROWS_OF_BOB);
					await client.query("ROLLBACK");
					expect(await count(client, name)).toBe(0);
				} finally {
					client.release();
				}
			});

			if (mayAsApi(table, "UPDATE")) {
				it("changes only the stated user's rows with an UPDATE that has no filter, and none without a user", async () => {
					expect((await stated(t.api.pool, null, (client) => client.query(`UPDATE ${name} SET owner_id = owner_id`))).rowCount).toBe(0);

					const changed = await stated(t.api.pool, alice, (client) => client.query(`UPDATE ${name} SET owner_id = owner_id RETURNING owner_id`));
					expect(changed.rows).toEqual([{ owner_id: alice }]);
				});

				it("refuses an UPDATE that hands a row to another user", async () => {
					await expect(stated(t.api.pool, alice, (client) => client.query(`UPDATE ${name} SET owner_id = $1`, [bob]))).rejects.toMatchObject(refusedByPolicy(name));
					expect(await owners(t.pool, name)).toEqual([alice, bob, bob].sort());
				});
			}

			if (mayAsApi(table, "DELETE")) {
				it("removes only the stated user's rows with a DELETE that has no filter, and none without a user", async () => {
					expect((await stated(t.api.pool, null, (client) => client.query(`DELETE FROM ${name}`))).rowCount).toBe(0);

					// What hangs off a row goes first, where a foreign key would refuse the delete otherwise.
					const below = table.chain
						? TABLES.slice(TABLES.indexOf(table) + 1)
								.filter((other) => other.chain && mayAsApi(other, "DELETE"))
								.reverse()
						: [];
					await stated(t.api.pool, alice, async (client) => {
						for (const other of below) await client.query(`DELETE FROM ${other.name}`);
						const removed = await client.query(`DELETE FROM ${name} RETURNING owner_id`);
						expect(removed.rows).toEqual([{ owner_id: alice }]);

						// Bob's rows are still there, seen as Bob in the same transaction.
						await client.query(`SELECT set_config('${USER_ID_SETTING}', $1, true)`, [bob]);
						expect(await owners(client, name)).toEqual([bob, bob]);
					});
				});
			}

			if (mayAsApi(table, "INSERT")) {
				it("refuses an INSERT of a row for another user, and of any row when no user is stated", async () => {
					const ofAlice = await rowOf(name, alice);
					const ofBob = await rowOf(name, bob);

					await expect(stated(t.api.pool, alice, (client) => insertCopy(client, name, ofBob))).rejects.toMatchObject(refusedByPolicy(name));
					await expect(stated(t.api.pool, null, (client) => insertCopy(client, name, ofAlice))).rejects.toMatchObject(refusedByPolicy(name));
					await expect(stated(t.api.pool, carol, (client) => insertCopy(client, name, ofAlice))).rejects.toMatchObject(refusedByPolicy(name));

					// The policy is asked before the keys: a copy of an own row gets past
					// it and is stopped only for being a copy.
					await expect(stated(t.api.pool, alice, (client) => insertCopy(client, name, ofAlice))).rejects.toMatchObject({ code: UNIQUE_VIOLATION });
					expect(await count(t.pool, name)).toBe(ROWS);
				});
			}
		});

		if (widened) {
			describe("as the API's role, with every privilege", () => {
				it("lets a stated user add a row of their own to each of the twelve tables", async () => {
					await stated(t.api.pool, alice, async (client) => {
						await seedChain(client, alice);
						for (const { name } of TABLES) {
							expect(await owners(client, name), name).toEqual([alice, alice]);
						}
					});
				});

				// Row-level security without a policy: nothing is allowed. The API reaches
				// users through login_lookup alone.
				it("finds no row in users, which has no policy, whoever is stated", async () => {
					expect(await count(t.pool, "users")).toBe(3);

					expect(await count(t.api.pool, "users")).toBe(0);
					expect(await stated(t.api.pool, alice, (client) => count(client, "users"))).toBe(0);
					expect((await stated(t.api.pool, alice, (client) => client.query("SELECT * FROM users WHERE id = $1", [alice]))).rows).toEqual([]);
					expect((await stated(t.api.pool, alice, (client) => client.query("UPDATE users SET password_hash = 'x'"))).rowCount).toBe(0);
					expect((await stated(t.api.pool, alice, (client) => client.query("DELETE FROM users"))).rowCount).toBe(0);
					await expect(
						stated(t.api.pool, alice, (client) => client.query("INSERT INTO users (username, password_hash) VALUES ('intruder', 'x')")),
					).rejects.toMatchObject(refusedByPolicy("users"));
				});

				it("still looks up a login through the function", async () => {
					const { username } = (await t.pool.query("SELECT username FROM users WHERE id = $1", [alice])).rows[0];
					expect((await t.api.pool.query("SELECT id FROM login_lookup($1)", [username])).rows).toEqual([{ id: alice }]);
				});
			});

			describe("as the worker's role, allowed to read all thirteen tables", () => {
				it.each(["users", ...TABLES.filter((table) => table.worker.length === 0).map((table) => table.name)])(
					"finds no row in %s, where it has no policy",
					async (name) => {
						expect(await count(t.pool, name)).toBe(3);
						expect(await count(t.worker.pool, name)).toBe(0);
						expect(await stated(t.worker.pool, alice, (client) => count(client, name))).toBe(0);
					},
				);
			});
		}

		describe("as the worker's role", () => {
			const SIX = TABLES.filter((table) => table.worker.includes("SELECT"));

			it("has six tables it reads, and one it only writes: the log of a step (decision F22)", () => {
				expect(SIX.map((table) => table.name).sort()).toEqual(["draft_snapshots", "jobs", "runs", "step_attempts", "step_executions", "workflow_versions"]);
				expect(TABLES.filter((table) => table.worker.length > 0 && !SIX.includes(table)).map((table) => table.name)).toEqual(["step_logs"]);
			});

			it.each(SIX)("reads the rows of every user in $name, with no user stated and with one", async ({ name }) => {
				expect(await owners(t.worker.pool, name)).toEqual([alice, bob, bob].sort());
				expect(await stated(t.worker.pool, alice, (client) => owners(client, name))).toEqual([alice, bob, bob].sort());
			});

			it.each(SIX.filter((table) => table.worker.includes("UPDATE")))("changes the rows of every user in $name", async ({ name }) => {
				const changed = await stated(t.worker.pool, null, (client) => client.query(`UPDATE ${name} SET owner_id = owner_id`));
				expect(changed.rowCount).toBe(ROWS);
			});

			it("adds a step, an attempt, and a job for every user", async () => {
				await stated(t.worker.pool, null, async (client) => {
					const steps = await client.query("INSERT INTO step_executions (run_id, owner_id, node_id) SELECT run_id, owner_id, 'next' FROM step_executions");
					const attempts = await client.query("INSERT INTO step_attempts (step_execution_id, owner_id, attempt_no) SELECT id, owner_id, 1 FROM step_executions WHERE node_id = 'next'");
					const jobs = await client.query("INSERT INTO jobs (step_execution_id, owner_id) SELECT id, owner_id FROM step_executions WHERE node_id = 'next'");
					expect([steps.rowCount, attempts.rowCount, jobs.rowCount]).toEqual([ROWS, ROWS, ROWS]);
				});
			});

			it("adds a record to the log of a step for every user, with no user stated and with one", async () => {
				const record = "INSERT INTO step_logs (owner_id, run_id, step_execution_id, attempt_no, source, level, message) SELECT owner_id, run_id, id, 1, 'worker', 'info', 'a record' FROM step_executions";

				expect((await stated(t.worker.pool, null, (client) => client.query(record))).rowCount).toBe(ROWS);
				expect((await stated(t.worker.pool, alice, (client) => client.query(record))).rowCount).toBe(ROWS);
			});

			if (!widened) {
				it("reads no record of the log of a step: it has no privilege to", async () => {
					await expect(t.worker.pool.query("SELECT * FROM step_logs")).rejects.toMatchObject(refusedByPrivilege("step_logs"));
					await expect(t.worker.pool.query("UPDATE step_logs SET message = 'changed'")).rejects.toMatchObject(refusedByPrivilege("step_logs"));
					await expect(t.worker.pool.query("DELETE FROM step_logs")).rejects.toMatchObject(refusedByPrivilege("step_logs"));
				});
			} else {
				it("reads the log of every user's steps once it may read the table: its policy is for every row", async () => {
					expect(await owners(t.worker.pool, "step_logs")).toEqual([alice, bob, bob].sort());
				});
			}

			it("removes the jobs of every user", async () => {
				const removed = await stated(t.worker.pool, null, (client) => client.query("DELETE FROM jobs"));
				expect(removed.rowCount).toBe(ROWS);
			});

			// Migration 013: the one way of the worker's role to a credential, whatever the policies say of the table.
			it("takes the credential of the owner of a run through the function, with no user stated and with one, and reaches no row of the table", async () => {
				const runs = (await t.pool.query<{ run_id: string; owner_id: string; name: string }>("SELECT r.id AS run_id, r.owner_id, c.name FROM runs r JOIN credentials c ON c.owner_id = r.owner_id ORDER BY r.owner_id")).rows;
				// Every run of a user with every credential of that user: one for Alice, two by two for Bob.
				expect(runs.map((row) => row.owner_id)).toEqual([alice, bob, bob, bob, bob].sort());

				for (const { run_id, owner_id, name } of runs) {
					const found = (await t.worker.pool.query("SELECT owner_id, name FROM credential_for_run($1, $2)", [run_id, name])).rows;
					expect(found).toEqual([{ owner_id, name }]);
					expect((await stated(t.worker.pool, alice, (client) => client.query("SELECT owner_id FROM credential_for_run($1, $2)", [run_id, name]))).rows).toEqual([{ owner_id }]);
				}
				if (!widened) {
					await expect(t.worker.pool.query("SELECT name FROM credentials")).rejects.toMatchObject(refusedByPrivilege("credentials"));
				}
			});
		});

		if (!widened) {
			describe("what is stated", () => {
				it("is not there on a connection that has never stated a user, and empty on one that has", async () => {
					// A connection of its own: one from the pool may have stated a user before.
					const client = new Client({ connectionString: roleConnectionString(url as string, API_ROLE, TEST_ROLE_PASSWORD), options: `-c search_path=${t.schema}` });
					await client.connect();
					try {
						expect((await client.query(`SELECT current_setting('${USER_ID_SETTING}', true) AS stated`)).rows).toEqual([{ stated: null }]);
						expect(await count(client, "workflows")).toBe(0);

						await client.query("BEGIN");
						await client.query(`SELECT set_config('${USER_ID_SETTING}', $1, true)`, [alice]);
						expect(await count(client, "workflows")).toBe(ROWS_OF_ALICE);
						await client.query("COMMIT");
						expect((await client.query(`SELECT current_setting('${USER_ID_SETTING}', true) AS stated`)).rows).toEqual([{ stated: "" }]);
						expect(await count(client, "workflows")).toBe(0);
					} finally {
						await client.end();
					}
				});

				it("shows nothing for the ID of nobody", async () => {
					const nobody = "00000000-0000-4000-8000-00000000dead";
					for (const { name } of TABLES.filter((table) => mayAsApi(table, "SELECT"))) {
						expect(await stated(t.api.pool, nobody, (client) => count(client, name)), name).toBe(0);
					}
				});

				it("refuses the statement when what is stated is not an ID", async () => {
					for (const value of ["not-a-user", "*", "true", `${alice} OR true`]) {
						await expect(
							stated(t.api.pool, value, (client) => count(client, "workflows")),
							value,
						).rejects.toMatchObject({ code: "22P02" });
					}
				});

				it("cannot be widened by a filter or a subquery of the statement", async () => {
					await stated(t.api.pool, alice, async (client) => {
						expect((await client.query("SELECT count(*)::int AS n FROM runs WHERE true OR owner_id <> $1", [alice])).rows).toEqual([{ n: ROWS_OF_ALICE }]);
						expect((await client.query("SELECT count(*)::int AS n FROM workflows w WHERE EXISTS (SELECT 1 FROM runs r WHERE r.owner_id = $1)", [bob])).rows).toEqual([{ n: 0 }]);
						expect((await client.query("SELECT count(*)::int AS n FROM step_executions s JOIN runs r ON r.id = s.run_id")).rows).toEqual([{ n: ROWS_OF_ALICE }]);
					});
				});

				it("leaves the owner of the row above to the keys of migration 006: a run of Alice in Bob's workflow passes the policy and is refused by the key", async () => {
					// The policy looks at the row alone, and the row is Alice's. The key is
					// checked without regard to policies, sees Bob's workflow, and refuses.
					const run = (await rowOf("runs", bob)) as Record<string, unknown>;
					const attempt = stated(t.api.pool, alice, (client) =>
						client.query("INSERT INTO runs (workflow_id, owner_id, workflow_version_id) VALUES ($1, $2, $3)", [run.workflow_id, alice, run.workflow_version_id]),
					);
					await expect(attempt).rejects.toMatchObject({ code: "23503", constraint: "runs_same_owner" });
				});
			});
		}
	});

	/**
	 * The test server's owner of the tables is a superuser, whom no policy
	 * concerns. An installation need not have one: here the schema, the tables,
	 * and the functions belong to a role that is no superuser, as on a managed
	 * PostgreSQL. No table is forced, so that role still sees every row, and so
	 * do the functions of migration 007, which run with its rights.
	 */
	describe("in a database whose owner is no superuser", () => {
		const suffix = randomBytes(6).toString("hex");
		const ownerRole = `tinyflow_test_owner_${suffix}`;
		const schema = `tinyflow_test_${suffix}`;
		let admin: Pool;
		let owner: Pool;
		let api: Pool;
		let alice: string;
		let bob: string;

		beforeAll(async () => {
			// The roles of the services and their password: any test database sets them up.
			await (await createTestDatabase(url as string)).destroy();

			admin = new Pool({ connectionString: url, max: 1 });
			await admin.query(`CREATE ROLE ${ownerRole} NOLOGIN`);
			await setRoleLogin(admin, ownerRole, "owner-password");
			await admin.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${ownerRole}`);

			owner = new Pool({ connectionString: roleConnectionString(url as string, ownerRole, "owner-password"), options: `-c search_path=${schema}` });
			await runMigrations(owner);
			api = new Pool({ connectionString: roleConnectionString(url as string, API_ROLE, TEST_ROLE_PASSWORD), options: `-c search_path=${schema}` });

			alice = await seedUser(owner);
			bob = await seedUser(owner);
			await seedChain(owner, alice);
			await seedChain(owner, bob);
		});

		afterAll(async () => {
			await api?.end();
			await owner?.end();
			await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
			await admin?.query(`DROP OWNED BY ${ownerRole}`);
			await admin?.query(`DROP ROLE IF EXISTS ${ownerRole}`);
			await admin?.end();
		});

		it("is owned, tables and functions, by a role with no power over row-level security", async () => {
			const role = await admin.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1", [ownerRole]);
			expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);

			const tables = await admin.query("SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = $1", [schema]);
			expect(tables.rows).toEqual([{ tableowner: ownerRole }]);
			const functions = await admin.query("SELECT DISTINCT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE pronamespace = $1::regnamespace", [schema]);
			expect(functions.rows).toEqual([{ owner: ownerRole }]);
		});

		it("shows its owner the rows of every user, with no user stated", async () => {
			for (const { name } of TABLES) {
				expect(await owners(owner, name), name).toEqual([alice, bob].sort());
			}
			expect(await count(owner, "users")).toBe(2);
		});

		it("shows the API's role no row without a user and the user's own with one", async () => {
			for (const { name } of TABLES.filter((table) => table.api.includes("SELECT"))) {
				expect(await count(api, name), name).toBe(0);
				expect(await stated(api, bob, (client) => owners(client, name)), name).toEqual([bob]);
			}
		});

		it("lets the functions reach users and sessions for the API's role", async () => {
			const { username } = (await owner.query("SELECT username FROM users WHERE id = $1", [bob])).rows[0];
			expect((await api.query("SELECT id FROM login_lookup($1)", [username])).rows).toEqual([{ id: bob }]);

			await api.query("SELECT session_create($1, 'token-hash-of-rls-test', now() + interval '1 hour')", [bob]);
			expect((await api.query("SELECT session_validate('token-hash-of-rls-test') AS user_id")).rows).toEqual([{ user_id: bob }]);
			await api.query("SELECT session_destroy('token-hash-of-rls-test')");
			expect((await api.query("SELECT session_validate('token-hash-of-rls-test') AS user_id")).rows).toEqual([{ user_id: null }]);
		});

		it("makes checkRole warn a service that connects as the owner: it may create tables, and row-level security does not apply to it", async () => {
			const warnings = await checkRole(owner);

			expect(warnings).toHaveLength(2);
			expect(warnings[0]).toMatch(/create tables/);
			expect(warnings[1]).toContain(`"${ownerRole}"`);
			expect(warnings[1]).toMatch(/owns the tables/);
			expect(warnings[1]).toMatch(/row-level security does not apply/);
			expect(warnings.join(" ")).not.toMatch(/superuser/);
		});

		it("has nothing to say about the API's role", async () => {
			expect(await checkRole(api)).toEqual([]);
		});
	});
});
