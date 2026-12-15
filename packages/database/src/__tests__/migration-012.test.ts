import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { defaultMigrationsDir, runMigrations } from "../migrator.js";
import { USER_ID_SETTING } from "../queries.js";
import { API_ROLE, WORKER_ROLE } from "../roles.js";
import { createTestDatabase, seedUser, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const BEFORE_012 = [
	"001_initial.sql",
	"002_sessions.sql",
	"003_step_durability.sql",
	"004_http_api.sql",
	"005_access_hardening.sql",
	"006_owner_columns.sql",
	"007_login_functions.sql",
	"008_row_level_security.sql",
	"009_retry_policies.sql",
	"010_waiting_steps.sql",
	"011_step_logs.sql",
];

const NOT_NULL_VIOLATION = "23502";
const UNIQUE_VIOLATION = "23505";
const INSUFFICIENT_PRIVILEGE = "42501";
const LOCK_NOT_AVAILABLE = "55P03";

const DENIED = { code: INSUFFICIENT_PRIVILEGE, message: "permission denied for table credentials" };
const REFUSED_BY_POLICY = { code: INSUFFICIENT_PRIVILEGE, message: expect.stringContaining('row-level security policy for table "credentials"') };

/** The columns the API's role may read: every one but the sealed secret (decision F27). */
const READABLE = ["id", "owner_id", "kind", "name", "allowed_hosts", "key_id", "created_at", "updated_at"];
/** The columns the API's role may change: what a new secret or a new list of hosts replaces. */
const CHANGEABLE = ["allowed_hosts", "key_id", "encrypted_secret", "updated_at"];
const ALL_COLUMNS = ["id", "owner_id", "kind", "encrypted_secret", "created_at", "name", "allowed_hosts", "key_id", "updated_at"];

/**
 * Migration 012 makes the table of 001 the one the credentials of Phase 4
 * need (decision F27), and gives the API's role its privileges on it, column
 * by column. The database here is built the way migration 011 left one, and
 * only then migrated.
 */
describe.skipIf(!url)("migration 012: credentials", () => {
	let t: TestDatabase;
	let before012Dir: string;
	let applied: string[];
	let alice: string;
	let bob: string;
	let ofAlice: string;
	let ofBob: string;

	/** A credential written by the owner of the tables. Columns that are not given take a value that is accepted. */
	const insert = async (columns: Record<string, unknown> = {}): Promise<string> => {
		const row = { owner_id: alice, kind: "apiKey", name: "stripe_live", allowed_hosts: ["api.stripe.com"], key_id: "0123456789abcdef", encrypted_secret: Buffer.from([1, 2, 3]), ...columns };
		const names = Object.keys(row);
		const result = await t.pool.query(`INSERT INTO credentials (${names.join(", ")}) VALUES (${names.map((_name, i) => `$${i + 1}`).join(", ")}) RETURNING id`, Object.values(row));
		return result.rows[0].id;
	};

	/** Runs `fn` as the API's role in a transaction that has stated `userId` (nobody for `null`), and rolls it back. */
	async function stated<T>(userId: string | null, fn: (client: PoolClient) => Promise<T>): Promise<T> {
		const client = await t.api.pool.connect();
		try {
			await client.query("BEGIN");
			if (userId !== null) await client.query(`SELECT set_config('${USER_ID_SETTING}', $1, true)`, [userId]);
			return await fn(client);
		} finally {
			await client.query("ROLLBACK").catch(() => undefined);
			client.release();
		}
	}

	beforeAll(async () => {
		before012Dir = await mkdtemp(join(tmpdir(), "tinyflow-before-012-"));
		for (const file of BEFORE_012) {
			await copyFile(join(defaultMigrationsDir(), file), join(before012Dir, file));
		}
		t = await createTestDatabase(url as string, { migrationsDir: before012Dir });
		alice = await seedUser(t.pool);
		bob = await seedUser(t.pool);

		applied = (await runMigrations(t.pool)).applied;

		ofAlice = await insert({ owner_id: alice, name: "stripe_live" });
		ofBob = await insert({ owner_id: bob, name: "github" });
	});

	afterAll(async () => {
		await t?.destroy();
		if (before012Dir) await rm(before012Dir, { recursive: true, force: true });
	});

	it("applies as the first pending migration, and the ones after it apply on top", () => {
		expect(applied[0]).toBe("012_credentials.sql");
		expect(applied).toEqual([...applied].sort());
	});

	it("leaves the table with the columns of decision F27: provider is now kind, and four are new", async () => {
		const columns = await t.pool.query(
			`
			SELECT column_name, data_type, is_nullable, character_maximum_length AS max
			FROM information_schema.columns
			WHERE table_schema = $1 AND table_name = 'credentials'
			ORDER BY ordinal_position
			`,
			[t.schema],
		);

		expect(columns.rows).toEqual([
			{ column_name: "id", data_type: "uuid", is_nullable: "NO", max: null },
			{ column_name: "owner_id", data_type: "uuid", is_nullable: "NO", max: null },
			{ column_name: "kind", data_type: "character varying", is_nullable: "NO", max: 255 },
			{ column_name: "encrypted_secret", data_type: "bytea", is_nullable: "NO", max: null },
			{ column_name: "created_at", data_type: "timestamp with time zone", is_nullable: "NO", max: null },
			{ column_name: "name", data_type: "character varying", is_nullable: "NO", max: 64 },
			{ column_name: "allowed_hosts", data_type: "ARRAY", is_nullable: "NO", max: null },
			{ column_name: "key_id", data_type: "character varying", is_nullable: "NO", max: 64 },
			{ column_name: "updated_at", data_type: "timestamp with time zone", is_nullable: "NO", max: null },
		]);
		expect(columns.rows.map((row) => row.column_name)).toEqual(ALL_COLUMNS);
	});

	it("dates a row itself, and gives it an ID", async () => {
		const row = (await t.pool.query("SELECT id, created_at, updated_at, allowed_hosts, encrypted_secret FROM credentials WHERE id = $1", [ofAlice])).rows[0];

		expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(row.created_at).toBeInstanceOf(Date);
		expect(row.updated_at).toEqual(row.created_at);
		expect(row.allowed_hosts).toEqual(["api.stripe.com"]);
		expect(row.encrypted_secret).toEqual(Buffer.from([1, 2, 3]));
	});

	it.each(["name", "kind", "allowed_hosts", "key_id", "encrypted_secret"])("refuses a row without %s", async (column) => {
		await expect(insert({ name: "incomplete", [column]: null })).rejects.toMatchObject({ code: NOT_NULL_VIOLATION, column });
	});

	// Decision C9: a workflow refers to a credential by its name, so a user has one of a name.
	it("refuses a second credential of one name for one user, and lets another user have that name", async () => {
		await expect(insert({ owner_id: alice, name: "stripe_live" })).rejects.toMatchObject({ code: UNIQUE_VIOLATION, constraint: "credentials_owner_name_key" });

		const same = await insert({ owner_id: bob, name: "stripe_live" });
		await t.pool.query("DELETE FROM credentials WHERE id = $1", [same]);
	});

	it("tells names apart by their capitals", async () => {
		const capital = await insert({ owner_id: alice, name: "Stripe_Live" });
		await t.pool.query("DELETE FROM credentials WHERE id = $1", [capital]);
	});

	it("has the index of the unique name, which also finds the credentials of a user, and no second one on the owner", async () => {
		const indexes = await t.pool.query("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'credentials' ORDER BY indexname", [t.schema]);

		expect(indexes.rows.map((row) => row.indexname)).toEqual(["credentials_owner_name_key", "credentials_pkey"]);
		expect(indexes.rows[0].indexdef).toMatch(/UNIQUE INDEX .*\(owner_id, name\)$/);
	});

	it("keeps row-level security and the API's policy of migration 008 on the table", async () => {
		const table = await t.pool.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'credentials'::regclass");
		const policies = await t.pool.query("SELECT policyname, roles::text[] AS roles, cmd FROM pg_policies WHERE schemaname = $1 AND tablename = 'credentials'", [t.schema]);

		expect(table.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: false }]);
		expect(policies.rows).toEqual([{ policyname: "api_own_rows", roles: [API_ROLE], cmd: "ALL" }]);
	});

	describe("the privileges, column by column", () => {
		it("gives the API's role SELECT on every column but the sealed secret, UPDATE on four, INSERT and DELETE on the table, and the worker's role nothing", async () => {
			const columns = await t.pool.query<{ grantee: string; privilege_type: string; column_name: string }>(
				`
				SELECT grantee, privilege_type, column_name
				FROM information_schema.column_privileges
				WHERE table_schema = $1 AND table_name = 'credentials' AND grantee = ANY($2)
				ORDER BY grantee, privilege_type, column_name
				`,
				[t.schema, [API_ROLE, WORKER_ROLE]],
			);
			const granted: Record<string, string[]> = {};
			for (const row of columns.rows) (granted[`${row.grantee} ${row.privilege_type}`] ??= []).push(row.column_name);

			expect(granted).toEqual({
				[`${API_ROLE} INSERT`]: [...ALL_COLUMNS].sort(),
				[`${API_ROLE} SELECT`]: [...READABLE].sort(),
				[`${API_ROLE} UPDATE`]: [...CHANGEABLE].sort(),
			});

			// On the table as a whole: INSERT and DELETE. SELECT and UPDATE are on columns only.
			const table = await t.pool.query<{ grantee: string; privilege_type: string }>(
				"SELECT grantee, privilege_type FROM information_schema.table_privileges WHERE table_schema = $1 AND table_name = 'credentials' AND grantee = ANY($2) ORDER BY privilege_type",
				[t.schema, [API_ROLE, WORKER_ROLE]],
			);
			expect(table.rows).toEqual([
				{ grantee: API_ROLE, privilege_type: "DELETE" },
				{ grantee: API_ROLE, privilege_type: "INSERT" },
			]);
		});

		it("refuses the worker's role every statement", async () => {
			for (const sql of [
				"SELECT * FROM credentials",
				"SELECT id FROM credentials",
				"SELECT count(*) FROM credentials",
				"SELECT encrypted_secret FROM credentials",
				"INSERT INTO credentials (owner_id, kind, name, allowed_hosts, key_id, encrypted_secret) SELECT owner_id, kind, 'copy', allowed_hosts, key_id, '\\x00' FROM credentials",
				"UPDATE credentials SET updated_at = now()",
				"DELETE FROM credentials",
				"SELECT id FROM credentials FOR SHARE",
			]) {
				await expect(t.worker.pool.query(sql), sql).rejects.toMatchObject(DENIED);
			}
		});

		// Decision C6: the API seals and cannot open. It cannot read what it sealed either.
		it.each([
			["SELECT *", "SELECT * FROM credentials"],
			["SELECT of the sealed secret", "SELECT encrypted_secret FROM credentials"],
			["the sealed secret beside a column it may read", "SELECT id, encrypted_secret FROM credentials"],
			["the sealed secret in a condition", "SELECT id FROM credentials WHERE encrypted_secret = '\\x010203'"],
			["the sealed secret in an order", "SELECT id FROM credentials ORDER BY encrypted_secret"],
			["the sealed secret through a function", "SELECT length(encrypted_secret) FROM credentials"],
			["the whole row as one value", "SELECT to_jsonb(c) FROM credentials c"],
			["the sealed secret given back by an UPDATE", "UPDATE credentials SET updated_at = now() RETURNING encrypted_secret"],
			["every column given back by an UPDATE", "UPDATE credentials SET updated_at = now() RETURNING *"],
			["the sealed secret copied into a column it may read", "UPDATE credentials SET key_id = encode(encrypted_secret, 'hex')"],
			["the sealed secret given back by a DELETE", "DELETE FROM credentials RETURNING encrypted_secret"],
			["the sealed secret in the condition of a DELETE", "DELETE FROM credentials WHERE encrypted_secret IS NOT NULL"],
		])("refuses the API's role %s", async (_label, sql) => {
			await expect(t.api.pool.query(sql)).rejects.toMatchObject(DENIED);
			await expect(stated(alice, (client) => client.query(sql))).rejects.toMatchObject(DENIED);
		});

		it("refuses the API's role every column given back by an INSERT, and the sealed secret", async () => {
			const insertReturning = (returning: string) =>
				stated(alice, (client) =>
					client.query(
						`INSERT INTO credentials (owner_id, kind, name, allowed_hosts, key_id, encrypted_secret) VALUES ($1, 'apiKey', 'another', ARRAY['api.example.com'], 'k', '\\x00') RETURNING ${returning}`,
						[alice],
					),
				);

			await expect(insertReturning("*")).rejects.toMatchObject(DENIED);
			await expect(insertReturning("encrypted_secret")).rejects.toMatchObject(DENIED);
			expect((await insertReturning(READABLE.join(", "))).rows).toHaveLength(1);
		});

		// Decision C9: the name does not change. Nor do the ID, the owner, the kind, or the day it was made.
		it.each(["id = gen_random_uuid()", "owner_id = owner_id", "name = 'renamed'", "kind = 'oauth2'", "created_at = now()"])("refuses the API's role an UPDATE with SET %s", async (assignment) => {
			await expect(stated(alice, (client) => client.query(`UPDATE credentials SET ${assignment}`))).rejects.toMatchObject(DENIED);
		});
	});

	describe("the rows the API's role reaches", () => {
		const readable = READABLE.join(", ");

		it("shows no row when no user is stated", async () => {
			expect((await t.api.pool.query(`SELECT ${readable} FROM credentials`)).rows).toEqual([]);
			expect((await t.api.pool.query("SELECT count(*)::int AS n FROM credentials")).rows).toEqual([{ n: 0 }]);
		});

		it("shows a stated user their own credentials and no others, also when the statement asks for another's by ID", async () => {
			const own = await stated(alice, (client) => client.query(`SELECT ${readable} FROM credentials`));
			expect(own.rows).toHaveLength(1);
			expect(own.rows[0]).toMatchObject({ id: ofAlice, owner_id: alice, kind: "apiKey", name: "stripe_live", allowed_hosts: ["api.stripe.com"], key_id: "0123456789abcdef" });
			expect(Object.keys(own.rows[0])).toEqual(READABLE);

			expect((await stated(alice, (client) => client.query("SELECT id FROM credentials WHERE id = $1", [ofBob]))).rows).toEqual([]);
			expect((await stated(bob, (client) => client.query("SELECT id FROM credentials"))).rows).toEqual([{ id: ofBob }]);
		});

		it("lets a stated user add a credential of their own, and refuses one for another user or for nobody", async () => {
			const add = (userId: string | null, ownerId: string) =>
				stated(userId, (client) =>
					client.query(
						"INSERT INTO credentials (id, owner_id, kind, name, allowed_hosts, key_id, encrypted_secret) VALUES (gen_random_uuid(), $1, 'apiKey', 'added', ARRAY['a.example.com', 'b.example.com:8443'], 'k', $2) RETURNING id, name, allowed_hosts, created_at, updated_at",
						[ownerId, Buffer.from([9])],
					),
				);

			const added = await add(alice, alice);
			expect(added.rows[0]).toMatchObject({ name: "added", allowed_hosts: ["a.example.com", "b.example.com:8443"] });
			await expect(add(alice, bob)).rejects.toMatchObject(REFUSED_BY_POLICY);
			await expect(add(null, alice)).rejects.toMatchObject(REFUSED_BY_POLICY);
		});

		it("answers a name the user has already with the unique violation, and with no row when the statement steps aside", async () => {
			const again = (onConflict: string) =>
				stated(alice, (client) =>
					client.query(
						`INSERT INTO credentials (owner_id, kind, name, allowed_hosts, key_id, encrypted_secret) VALUES ($1, 'apiKey', 'stripe_live', ARRAY['x.example.com'], 'k', '\\x00') ${onConflict} RETURNING id`,
						[alice],
					),
				);

			await expect(again("")).rejects.toMatchObject({ code: UNIQUE_VIOLATION, constraint: "credentials_owner_name_key" });
			expect((await again("ON CONFLICT (owner_id, name) DO NOTHING")).rows).toEqual([]);
		});

		it("lets a stated user replace the secret and the hosts of their own credential, and reaches no other", async () => {
			const replace = (userId: string | null, id: string) =>
				stated(userId, (client) =>
					client.query(
						"UPDATE credentials SET allowed_hosts = $2, key_id = 'new key', encrypted_secret = $3, updated_at = now() WHERE id = $1 RETURNING id, allowed_hosts, key_id, updated_at > created_at AS later",
						[id, ["new.example.com"], Buffer.from([7, 7])],
					),
				);

			expect((await replace(alice, ofAlice)).rows).toEqual([{ id: ofAlice, allowed_hosts: ["new.example.com"], key_id: "new key", later: true }]);
			expect((await replace(alice, ofBob)).rowCount).toBe(0);
			expect((await replace(null, ofAlice)).rowCount).toBe(0);

			// With no filter at all: the stated user's rows, and nobody's without a user.
			expect((await stated(alice, (client) => client.query("UPDATE credentials SET updated_at = now() RETURNING id"))).rows).toEqual([{ id: ofAlice }]);
			expect((await stated(null, (client) => client.query("UPDATE credentials SET updated_at = now()"))).rowCount).toBe(0);
		});

		it("lets a stated user remove their own credential, and reaches no other", async () => {
			expect((await stated(alice, (client) => client.query("DELETE FROM credentials WHERE id = $1 RETURNING id", [ofBob]))).rows).toEqual([]);
			expect((await stated(null, (client) => client.query("DELETE FROM credentials"))).rowCount).toBe(0);
			expect((await stated(alice, (client) => client.query("DELETE FROM credentials RETURNING id"))).rows).toEqual([{ id: ofAlice }]);

			expect((await t.pool.query("SELECT id FROM credentials ORDER BY name")).rows).toEqual([{ id: ofBob }, { id: ofAlice }]);
		});
	});

	// Decision F29: a publish takes the credentials it names FOR SHARE, a delete takes its row FOR UPDATE.
	// The first thing step 6 checks: both work for a role whose privileges are on columns.
	describe("row locks with privileges per column", () => {
		const lock = (client: PoolClient, id: string, strength: string) => client.query(`SELECT id FROM credentials WHERE id = $1 ${strength}`, [id]);

		it.each(["FOR SHARE", "FOR UPDATE", "FOR KEY SHARE", "FOR NO KEY UPDATE"])("lets the API's role lock a stated user's credential %s", async (strength) => {
			expect((await stated(alice, (client) => lock(client, ofAlice, strength))).rows).toEqual([{ id: ofAlice }]);
		});

		it("finds no row to lock for another user, or for nobody", async () => {
			expect((await stated(alice, (client) => lock(client, ofBob, "FOR UPDATE"))).rows).toEqual([]);
			expect((await stated(null, (client) => lock(client, ofAlice, "FOR SHARE"))).rows).toEqual([]);
		});

		it("refuses a lock in a statement that names the sealed secret", async () => {
			await expect(stated(alice, (client) => client.query("SELECT * FROM credentials FOR SHARE"))).rejects.toMatchObject(DENIED);
		});

		it("lets two transactions share a credential, and makes the one that wants it for itself wait for both", async () => {
			await stated(alice, async (first) => {
				await lock(first, ofAlice, "FOR SHARE");

				await stated(alice, async (second) => {
					expect((await lock(second, ofAlice, "FOR SHARE NOWAIT")).rows).toEqual([{ id: ofAlice }]);
					await expect(lock(second, ofAlice, "FOR UPDATE NOWAIT")).rejects.toMatchObject({ code: LOCK_NOT_AVAILABLE });
				});

				// Alone again, the one that shared it can take it for itself.
				expect((await lock(first, ofAlice, "FOR UPDATE NOWAIT")).rows).toEqual([{ id: ofAlice }]);
			});
		});

		it("makes a transaction that wants to share a credential wait for the one that holds it for itself", async () => {
			await stated(alice, async (first) => {
				await lock(first, ofAlice, "FOR UPDATE");

				await expect(stated(alice, (second) => lock(second, ofAlice, "FOR SHARE NOWAIT"))).rejects.toMatchObject({ code: LOCK_NOT_AVAILABLE });
				await expect(stated(alice, (second) => lock(second, ofAlice, "FOR UPDATE NOWAIT"))).rejects.toMatchObject({ code: LOCK_NOT_AVAILABLE });
			});
		});
	});

	it("changes nothing when it is run again", async () => {
		const before = (await t.pool.query("SELECT * FROM credentials ORDER BY id")).rows;

		expect((await runMigrations(t.pool)).applied).toEqual([]);
		expect((await t.pool.query("SELECT * FROM credentials ORDER BY id")).rows).toEqual(before);
	});
});

/**
 * Decision F27 takes the table to be empty everywhere: no service role could
 * write to it, and nothing ever sealed a secret. A row that is there all the
 * same was put there by hand, and has no name, no hosts, and no key.
 */
describe.skipIf(!url)("migration 012 on a table that holds a row", () => {
	let t: TestDatabase;
	let before012Dir: string;

	beforeAll(async () => {
		before012Dir = await mkdtemp(join(tmpdir(), "tinyflow-before-012-"));
		for (const file of BEFORE_012) {
			await copyFile(join(defaultMigrationsDir(), file), join(before012Dir, file));
		}
		t = await createTestDatabase(url as string, { migrationsDir: before012Dir });
		const owner = await seedUser(t.pool);
		await t.pool.query("INSERT INTO credentials (owner_id, provider, encrypted_secret) VALUES ($1, 'a provider', '\\x00')", [owner]);
	});

	afterAll(async () => {
		await t?.destroy();
		if (before012Dir) await rm(before012Dir, { recursive: true, force: true });
	});

	it("stops, says why, and leaves the table as it was", async () => {
		await expect(runMigrations(t.pool)).rejects.toThrow(/012_credentials\.sql failed: .*credentials holds 1 row/);

		const columns = await t.pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'credentials' ORDER BY ordinal_position", [t.schema]);
		expect(columns.rows.map((row) => row.column_name)).toEqual(["id", "owner_id", "provider", "encrypted_secret", "created_at"]);
		expect((await t.pool.query("SELECT count(*)::int AS n FROM credentials")).rows).toEqual([{ n: 1 }]);
		expect((await t.pool.query("SELECT count(*)::int AS n FROM schema_migrations WHERE filename LIKE '012%'")).rows).toEqual([{ n: 0 }]);
	});

	it("applies once the row is gone", async () => {
		await t.pool.query("DELETE FROM credentials");

		expect((await runMigrations(t.pool)).applied[0]).toBe("012_credentials.sql");
	});
});
