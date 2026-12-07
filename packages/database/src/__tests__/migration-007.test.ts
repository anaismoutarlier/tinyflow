import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultMigrationsDir, runMigrations } from "../migrator.js";
import { API_ROLE, WORKER_ROLE } from "../roles.js";
import { createTestDatabase, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const BEFORE_007 = ["001_initial.sql", "002_sessions.sql", "003_step_durability.sql", "004_http_api.sql", "005_access_hardening.sql", "006_owner_columns.sql"];

/** Every function of the schema, as PostgreSQL names it: the name and the types of its arguments. */
const FUNCTIONS = [
	"login_lookup(text)",
	"session_create(uuid, text, timestamp with time zone)",
	"session_destroy(text)",
	"session_validate(text)",
	"sessions_delete_expired()",
];

/** What the session store keeps of a token: its SHA-256, 64 hexadecimal digits. */
const hash = (token: string): string => createHash("sha256").update(token).digest("hex");

const PRIVILEGE_COUNT = `
	SELECT r.role, count(*)::int AS n
	FROM pg_class c
	CROSS JOIN unnest($2::text[]) AS r(role)
	CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(privilege)
	WHERE c.relnamespace = $1::regnamespace
		AND c.relkind = 'r'
		AND has_table_privilege(r.role, c.oid, p.privilege)
	GROUP BY r.role
	ORDER BY r.role
`;

/**
 * Migration 007 takes the API's privileges on `users` and `sessions` away and
 * gives it five functions instead. The database here is built the way
 * migration 006 left one, with two users and their sessions, and only then
 * migrated: a session from before must stay valid.
 *
 * Every call of a function is made as the API's role, which is the only one
 * that may; the rows are seeded and read back as the owner of the tables.
 */
describe.skipIf(!url)("migration 007: login and sessions through functions", () => {
	let t: TestDatabase;
	let before007Dir: string;
	let applied: string[];
	let owner: string;
	let alice: string;
	let bob: string;
	let before: { hashes: string[]; sessions: number; privileges: unknown[] };

	const INSUFFICIENT_PRIVILEGE = "42501";
	const asApi = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await t.api.pool.query(sql, params)).rows as T[];
	const asOwner = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await t.pool.query(sql, params)).rows as T[];

	const seedSession = async (userId: string, token: string, expiresIn: string): Promise<string> =>
		(
			await asOwner<{ id: string }>("INSERT INTO sessions (owner_id, user_id, token_hash, expires_at) VALUES ($1, $1, $2, now() + $3::interval) RETURNING id", [
				userId,
				hash(token),
				expiresIn,
			])
		)[0].id;
	const validate = async (tokenHash: string | null): Promise<string | null> =>
		(await asApi<{ user_id: string | null }>("SELECT session_validate($1) AS user_id", [tokenHash]))[0].user_id;
	const tokenHashes = async (): Promise<string[]> => (await asOwner<{ token_hash: string }>("SELECT token_hash FROM sessions ORDER BY token_hash")).map((row) => row.token_hash);

	beforeAll(async () => {
		before007Dir = await mkdtemp(join(tmpdir(), "tinyflow-before-007-"));
		for (const file of BEFORE_007) {
			await copyFile(join(defaultMigrationsDir(), file), join(before007Dir, file));
		}
		t = await createTestDatabase(url as string, { migrationsDir: before007Dir });
		owner = (await asOwner<{ current_user: string }>("SELECT current_user"))[0].current_user;

		const user = async (username: string) =>
			(await asOwner<{ id: string }>("INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING id", [username, `hash-of-${username}`]))[0].id;
		alice = await user("alice");
		bob = await user("bob");
		await seedSession(alice, "alice-from-before", "7 days");
		await seedSession(bob, "bob-from-before", "7 days");

		before = {
			hashes: (await asApi<{ password_hash: string }>("SELECT password_hash FROM users ORDER BY username")).map((row) => row.password_hash),
			sessions: (await asApi<{ n: number }>("SELECT count(*)::int AS n FROM sessions"))[0].n,
			privileges: await asOwner(PRIVILEGE_COUNT, [t.schema, [API_ROLE, WORKER_ROLE]]),
		};

		applied = (await runMigrations(t.pool)).applied;
	});

	afterAll(async () => {
		await t?.destroy();
		if (before007Dir) await rm(before007Dir, { recursive: true, force: true });
	});

	describe("the migration", () => {
		it("applies as the first pending migration, and the ones after it apply on top", () => {
			expect(applied[0]).toBe("007_login_functions.sql");
			expect(applied).toEqual([...applied].sort());
		});

		it("finds an API that could read every password hash and every session with one statement", () => {
			expect(before.hashes).toEqual(["hash-of-alice", "hash-of-bob"]);
			expect(before.sessions).toBe(2);
			expect(before.privileges).toEqual([
				{ role: API_ROLE, n: 32 },
				{ role: WORKER_ROLE, n: 14 },
			]);
		});

		it("takes five privileges from the API's role and none from the worker's: 46 become 41", async () => {
			expect(await asOwner(PRIVILEGE_COUNT, [t.schema, [API_ROLE, WORKER_ROLE]])).toEqual([
				{ role: API_ROLE, n: 27 },
				{ role: WORKER_ROLE, n: 14 },
			]);
		});

		it.each([
			"SELECT password_hash FROM users",
			"SELECT id FROM users WHERE username = 'alice'",
			"SELECT token_hash FROM sessions",
			"INSERT INTO sessions (owner_id, user_id, token_hash, expires_at) SELECT id, id, 'x', now() + interval '1 day' FROM users",
			"UPDATE sessions SET expires_at = now() + interval '10 years'",
			"DELETE FROM sessions",
		])("refuses the API's role the statement it could run before: %s", async (sql) => {
			await expect(t.api.pool.query(sql)).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
		});

		it("keeps the sessions that existed: a session from before is still valid", async () => {
			expect(await validate(hash("alice-from-before"))).toBe(alice);
			expect(await validate(hash("bob-from-before"))).toBe(bob);
		});
	});

	describe("the five functions", () => {
		interface FunctionRow {
			signature: string;
			security_definer: boolean;
			config: string[] | null;
			owner: string;
			may_execute: string[] | null;
			api: boolean;
			worker: boolean;
		}
		let functions: FunctionRow[];

		beforeAll(async () => {
			// A function nobody has revoked anything on has no list of its own (NULL):
			// its owner and PUBLIC may then execute it.
			functions = await asOwner<FunctionRow>(
				`
				SELECT p.proname || '(' || oidvectortypes(p.proargtypes) || ')' AS signature,
					p.prosecdef AS security_definer,
					p.proconfig AS config,
					pg_get_userbyid(p.proowner) AS owner,
					(
						SELECT array_agg((CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END)::text ORDER BY a.grantee)
						FROM aclexplode(p.proacl) a
						WHERE a.privilege_type = 'EXECUTE'
					) AS may_execute,
					has_function_privilege($2, p.oid, 'EXECUTE') AS api,
					has_function_privilege($3, p.oid, 'EXECUTE') AS worker
				FROM pg_proc p
				WHERE p.pronamespace = $1::regnamespace
				ORDER BY 1
				`,
				[t.schema, API_ROLE, WORKER_ROLE],
			);
		});

		it("are the only functions of the schema", () => {
			expect(functions.map((row) => row.signature)).toEqual(FUNCTIONS);
		});

		it("belong to the role that owns the tables and run with its rights", async () => {
			const tableOwner = (await asOwner<{ tableowner: string }>("SELECT tableowner FROM pg_tables WHERE schemaname = $1 AND tablename = 'users'", [t.schema]))[0].tableowner;
			expect(tableOwner).toBe(owner);

			for (const row of functions) {
				expect(row, row.signature).toMatchObject({ owner, security_definer: true });
			}
		});

		it("look for their tables in their own schema, whatever the caller has set", () => {
			for (const row of functions) {
				expect(row.config, row.signature).toEqual([`search_path=${t.schema}, pg_temp`]);
			}
		});

		it("may be executed by the API's role and the owner, and by nobody else", () => {
			for (const row of functions) {
				expect([...(row.may_execute ?? ["no list: PUBLIC"])].sort(), row.signature).toEqual([owner, API_ROLE].sort());
				expect(row, row.signature).toMatchObject({ api: true, worker: false });
			}
		});

		it("read the real users when the caller has put a table of the same name in front", async () => {
			const client = await t.api.pool.connect();
			try {
				// A temporary table is found before the schema by the caller's own statements.
				await client.query("CREATE TEMP TABLE users (id uuid, username text, password_hash text)");
				await client.query("INSERT INTO users VALUES (gen_random_uuid(), 'alice', 'planted')");
				expect((await client.query("SELECT password_hash FROM users WHERE username = 'alice'")).rows).toEqual([{ password_hash: "planted" }]);

				expect((await client.query("SELECT * FROM login_lookup('alice')")).rows).toEqual([{ id: alice, password_hash: "hash-of-alice" }]);
			} finally {
				await client.query("DROP TABLE IF EXISTS pg_temp.users");
				client.release();
			}
		});

		it("read the tables of their schema when the caller looks elsewhere", async () => {
			const client = await t.api.pool.connect();
			try {
				await client.query("BEGIN");
				await client.query("SET LOCAL search_path = pg_catalog");
				expect((await client.query(`SELECT * FROM ${t.schema}.login_lookup('bob')`)).rows).toEqual([{ id: bob, password_hash: "hash-of-bob" }]);
			} finally {
				await client.query("ROLLBACK");
				client.release();
			}
		});
	});

	describe("login_lookup", () => {
		const lookup = (username: string | null) => asApi("SELECT * FROM login_lookup($1)", [username]);

		it("returns the id and the password hash of the user with that name, and nothing else of the row", async () => {
			expect(await lookup("alice")).toEqual([{ id: alice, password_hash: "hash-of-alice" }]);
			expect(await lookup("bob")).toEqual([{ id: bob, password_hash: "hash-of-bob" }]);
		});

		it("returns no row for a name nobody has", async () => {
			expect(await lookup("ghost")).toEqual([]);
			expect(await lookup("")).toEqual([]);
			expect(await lookup(null)).toEqual([]);
		});

		it("takes the name as it is: no pattern, no other case, no part of it", async () => {
			for (const name of ["%", "ali%", "_lice", "ALICE", "alic", "alice ", " alice", "alice' OR '1'='1"]) {
				expect(await lookup(name), name).toEqual([]);
			}
		});
	});

	describe("session_create", () => {
		it("stores a session that belongs to its user", async () => {
			const expiresAt = new Date(Date.now() + 3_600_000);
			const result = await asApi("SELECT session_create($1, $2, $3)", [bob, hash("created"), expiresAt]);
			expect(result).toHaveLength(1);

			const stored = await asOwner<{ owner_id: string; user_id: string; expires_at: Date; last_seen_at: Date | null; fresh: boolean }>(
				"SELECT owner_id, user_id, expires_at, last_seen_at, created_at > now() - interval '1 minute' AS fresh FROM sessions WHERE token_hash = $1",
				[hash("created")],
			);
			expect(stored).toEqual([{ owner_id: bob, user_id: bob, expires_at: expiresAt, last_seen_at: null, fresh: true }]);
			expect(await validate(hash("created"))).toBe(bob);
		});

		it("refuses a user that does not exist, a hash that is in use, and a hash that is too long", async () => {
			const expiresAt = new Date(Date.now() + 3_600_000);
			const create = (userId: string, tokenHash: string) => t.api.pool.query("SELECT session_create($1, $2, $3)", [userId, tokenHash, expiresAt]);

			await expect(create("00000000-0000-4000-8000-00000000dead", hash("nobody"))).rejects.toMatchObject({ code: "23503" });
			await expect(create(alice, hash("created"))).rejects.toMatchObject({ code: "23505" });
			await expect(create(alice, `${hash("too-long")}0`)).rejects.toMatchObject({ code: "22001" });

			expect(await tokenHashes()).not.toContain(hash("nobody"));
			expect(await validate(hash("created"))).toBe(bob);
		});
	});

	describe("session_validate", () => {
		it("returns the user of a session that has not expired, and notes when it was seen", async () => {
			const id = await seedSession(alice, "seen", "1 hour");
			expect((await asOwner("SELECT last_seen_at FROM sessions WHERE id = $1", [id]))[0]).toEqual({ last_seen_at: null });

			expect(await validate(hash("seen"))).toBe(alice);

			const seen = await asOwner("SELECT last_seen_at <= now() AND last_seen_at > now() - interval '1 minute' AS just_now FROM sessions WHERE id = $1", [id]);
			expect(seen).toEqual([{ just_now: true }]);
		});

		it("answers with one row that holds no user for a hash nobody has", async () => {
			expect(await asApi("SELECT session_validate($1) AS user_id", [hash("unknown")])).toEqual([{ user_id: null }]);
			expect(await validate("")).toBeNull();
			expect(await validate(null)).toBeNull();
		});

		it("finds a session by its whole hash and by nothing else", async () => {
			const id = await seedSession(alice, "whole", "1 hour");
			const whole = hash("whole");

			for (const guess of [whole.slice(0, 63), whole.slice(1), `${whole}0`, whole.toUpperCase(), "whole", "%", id, alice, "alice"]) {
				expect(await validate(guess), guess).toBeNull();
			}
			expect((await asOwner("SELECT last_seen_at FROM sessions WHERE id = $1", [id]))[0]).toEqual({ last_seen_at: null });
			expect(await validate(whole)).toBe(alice);
		});

		it("does not find a session that has expired, and leaves it as it is", async () => {
			const id = await seedSession(alice, "expired", "-1 second");

			expect(await validate(hash("expired"))).toBeNull();
			expect((await asOwner("SELECT last_seen_at FROM sessions WHERE id = $1", [id]))[0]).toEqual({ last_seen_at: null });
		});
	});

	describe("session_destroy", () => {
		it("removes the session with that hash and no other", async () => {
			await seedSession(alice, "to-end", "1 hour");
			await seedSession(alice, "to-keep", "1 hour");
			await seedSession(bob, "of-bob", "1 hour");

			const result = await asApi("SELECT session_destroy($1)", [hash("to-end")]);
			expect(result).toHaveLength(1);

			expect(await validate(hash("to-end"))).toBeNull();
			expect(await validate(hash("to-keep"))).toBe(alice);
			expect(await validate(hash("of-bob"))).toBe(bob);
		});

		it("removes nothing for a hash nobody has, a part of a hash, or the name of a user", async () => {
			const kept = await tokenHashes();

			for (const guess of [hash("unknown"), hash("to-keep").slice(0, 63), `${hash("to-keep")}0`, "%", alice, "alice", "", null]) {
				await asApi("SELECT session_destroy($1)", [guess]);
			}

			expect(await tokenHashes()).toEqual(kept);
		});
	});

	describe("sessions_delete_expired", () => {
		it("removes the expired sessions of every user, says how many, and leaves the others", async () => {
			await asOwner("DELETE FROM sessions");
			await seedSession(alice, "alice-expired-long-ago", "-30 days");
			await seedSession(alice, "alice-expired-just-now", "-1 second");
			await seedSession(bob, "bob-expired", "-1 hour");
			await seedSession(alice, "alice-live", "1 minute");
			await seedSession(bob, "bob-live", "7 days");

			expect(await asApi("SELECT sessions_delete_expired() AS deleted")).toEqual([{ deleted: 3 }]);

			expect(await tokenHashes()).toEqual([hash("alice-live"), hash("bob-live")].sort());
			expect(await validate(hash("alice-live"))).toBe(alice);
			expect(await validate(hash("bob-live"))).toBe(bob);
		});

		it("removes nothing when no session has expired", async () => {
			expect(await asApi("SELECT sessions_delete_expired() AS deleted")).toEqual([{ deleted: 0 }]);
			expect(await tokenHashes()).toHaveLength(2);
		});
	});
});
