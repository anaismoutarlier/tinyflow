import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { defaultMigrationsDir, runMigrations } from "../migrator.js";
import { USER_ID_SETTING } from "../queries.js";
import { API_ROLE, WORKER_ROLE } from "../roles.js";
import { createTestDatabase, seedUser, seedWorkflowVersion, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const BEFORE_014 = [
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
	"012_credentials.sql",
	"013_credential_for_run.sql",
];

const INSUFFICIENT_PRIVILEGE = "42501";
const CHECK_VIOLATION = "23514";
const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";

const TABLE_DENIED = { code: INSUFFICIENT_PRIVILEGE, message: "permission denied for table webhooks" };
const FUNCTION_DENIED = { code: INSUFFICIENT_PRIVILEGE, message: "permission denied for function webhook_lookup" };
const REFUSED_BY_POLICY = { code: INSUFFICIENT_PRIVILEGE, message: expect.stringContaining('row-level security policy for table "webhooks"') };

/** The columns the API's role may read: every one but the hash of the token and the signing secret (decision F31). */
const READABLE = ["workflow_id", "owner_id", "secret_set_at", "created_at", "rotated_at"];
const ALL_COLUMNS = ["workflow_id", "owner_id", "token_hash", "signing_secret", "secret_set_at", "created_at", "rotated_at"];

/** A hash as the API stores one: 64 hex characters. */
const hashOf = (n: number): string => n.toString(16).padStart(64, "0");

/**
 * Migration 014 adds the table of webhook tokens and its lookup function, a
 * switch on workflows, and how a run began on runs (decisions F31, F33). The
 * database here is built the way migration 013 left one, with runs of every
 * kind, and only then migrated.
 */
describe.skipIf(!url)("migration 014: webhooks", () => {
	let t: TestDatabase;
	let before014Dir: string;
	let applied: string[];
	let alice: string;
	let bob: string;
	let workflowOfAlice: string;
	let workflowOfBob: string;
	/** Runs from before the migration: of a version, of a snapshot, and a rerun. */
	let runs: { manual: string; test: string; rerun: string };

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

	/** A webhook row written by the owner of the tables. */
	const insert = async (workflowId: string, ownerId: string, tokenHash: string, secret: string | null = null): Promise<void> => {
		await t.pool.query("INSERT INTO webhooks (workflow_id, owner_id, token_hash, signing_secret, secret_set_at) VALUES ($1, $2, $3, $4, CASE WHEN $4::text IS NULL THEN NULL ELSE NOW() END)", [
			workflowId,
			ownerId,
			tokenHash,
			secret,
		]);
	};

	const lookup = async (db: Pick<Pool, "query">, hash: string) => (await db.query("SELECT * FROM webhook_lookup($1)", [hash])).rows;

	beforeAll(async () => {
		before014Dir = await mkdtemp(join(tmpdir(), "tinyflow-before-014-"));
		for (const file of BEFORE_014) {
			await copyFile(join(defaultMigrationsDir(), file), join(before014Dir, file));
		}
		t = await createTestDatabase(url as string, { migrationsDir: before014Dir });

		// A workflow with a version, seeded with its own user, and the three kinds of run a database can hold before 014.
		const versionId = await seedWorkflowVersion(t.pool, { schemaVersion: 1, nodes: [], edges: [] });
		const version = (await t.pool.query<{ workflow_id: string; owner_id: string }>("SELECT workflow_id, owner_id FROM workflow_versions WHERE id = $1", [versionId])).rows[0];
		alice = version.owner_id;
		workflowOfAlice = version.workflow_id;
		const snapshot = (await t.pool.query<{ id: string }>("INSERT INTO draft_snapshots (workflow_id, owner_id, definition_json) VALUES ($1, $2, '{}') RETURNING id", [workflowOfAlice, alice])).rows[0].id;
		const run = async (columns: string, values: unknown[]): Promise<string> =>
			(await t.pool.query<{ id: string }>(`INSERT INTO runs (workflow_id, owner_id, ${columns}, status) VALUES ($1, $2, ${values.map((_v, i) => `$${i + 3}`).join(", ")}, 'succeeded') RETURNING id`, [workflowOfAlice, alice, ...values])).rows[0].id;
		const manual = await run("workflow_version_id", [versionId]);
		const test = await run("draft_snapshot_id", [snapshot]);
		const rerun = await run("workflow_version_id, rerun_of_run_id", [versionId, manual]);
		runs = { manual, test, rerun };

		bob = await seedUser(t.pool);
		workflowOfBob = (await t.pool.query<{ id: string }>("INSERT INTO workflows (owner_id, name) VALUES ($1, 'of bob') RETURNING id", [bob])).rows[0].id;

		applied = (await runMigrations(t.pool)).applied;
	});

	afterAll(async () => {
		await t?.destroy();
		if (before014Dir) await rm(before014Dir, { recursive: true, force: true });
	});

	it("applies as the first pending migration, and the ones after it apply on top", () => {
		expect(applied[0]).toBe("014_webhooks.sql");
		expect(applied).toEqual([...applied].sort());
	});

	describe("workflows.active (decision F33)", () => {
		it("is true for every workflow from before, and for a new one", async () => {
			expect((await t.pool.query("SELECT active FROM workflows ORDER BY created_at")).rows).toEqual([{ active: true }, { active: true }]);

			const created = await t.pool.query<{ active: boolean }>("INSERT INTO workflows (owner_id, name) VALUES ($1, 'new') RETURNING active", [alice]);
			expect(created.rows[0].active).toBe(true);
			await t.pool.query("DELETE FROM workflows WHERE name = 'new'");
		});

		it("is a column the API's role may read and change", async () => {
			const changed = await stated(alice, (client) => client.query("UPDATE workflows SET active = false WHERE id = $1 RETURNING active", [workflowOfAlice]));
			expect(changed.rows).toEqual([{ active: false }]);
		});
	});

	describe("runs.trigger_source (decision F33)", () => {
		it("is filled for the runs from before by what they executed", async () => {
			const sources = (await t.pool.query<{ id: string; trigger_source: string }>("SELECT id, trigger_source FROM runs")).rows;

			expect(Object.fromEntries(sources.map((row) => [row.id, row.trigger_source]))).toEqual({ [runs.manual]: "manual", [runs.test]: "test", [runs.rerun]: "rerun" });
		});

		it("is manual for a run that states none, and is one of four values", async () => {
			const versionId = (await t.pool.query<{ id: string }>("SELECT id FROM workflow_versions WHERE workflow_id = $1", [workflowOfAlice])).rows[0].id;
			const insert = (source: string | null) =>
				t.pool.query("INSERT INTO runs (workflow_id, owner_id, workflow_version_id, trigger_source, status) VALUES ($1, $2, $3, $4, 'queued') RETURNING id", [workflowOfAlice, alice, versionId, source]);

			const unstated = await t.pool.query("INSERT INTO runs (workflow_id, owner_id, workflow_version_id, status) VALUES ($1, $2, $3, 'queued') RETURNING id, trigger_source", [workflowOfAlice, alice, versionId]);
			expect(unstated.rows[0].trigger_source).toBe("manual");
			await t.pool.query("DELETE FROM runs WHERE id = $1", [unstated.rows[0].id]);
			await expect(insert("schedule")).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "runs_trigger_source_check" });
			await expect(insert(null)).rejects.toMatchObject({ code: "23502" });
			for (const source of ["manual", "test", "rerun", "webhook"]) {
				const { rows } = await insert(source);
				await t.pool.query("DELETE FROM runs WHERE id = $1", [rows[0].id]);
			}
		});
	});

	describe("the table webhooks (decision F31)", () => {
		it("has one row per workflow, with the owner of the workflow, the hash of the token, and the secret with its time", async () => {
			const columns = await t.pool.query("SELECT column_name, data_type, is_nullable, character_maximum_length AS max FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'webhooks' ORDER BY ordinal_position", [t.schema]);

			expect(columns.rows).toEqual([
				{ column_name: "workflow_id", data_type: "uuid", is_nullable: "NO", max: null },
				{ column_name: "owner_id", data_type: "uuid", is_nullable: "NO", max: null },
				{ column_name: "token_hash", data_type: "character", is_nullable: "NO", max: 64 },
				{ column_name: "signing_secret", data_type: "text", is_nullable: "YES", max: null },
				{ column_name: "secret_set_at", data_type: "timestamp with time zone", is_nullable: "YES", max: null },
				{ column_name: "created_at", data_type: "timestamp with time zone", is_nullable: "NO", max: null },
				{ column_name: "rotated_at", data_type: "timestamp with time zone", is_nullable: "NO", max: null },
			]);
			expect(columns.rows.map((row) => row.column_name)).toEqual(ALL_COLUMNS);
		});

		it("dates a row itself, and refuses a second row for a workflow, a hash that is in use, and a secret without its time", async () => {
			await insert(workflowOfAlice, alice, hashOf(1));
			const row = (await t.pool.query("SELECT created_at, rotated_at, signing_secret, secret_set_at FROM webhooks WHERE workflow_id = $1", [workflowOfAlice])).rows[0];
			expect(row.created_at).toBeInstanceOf(Date);
			expect(row.rotated_at).toEqual(row.created_at);
			expect(row).toMatchObject({ signing_secret: null, secret_set_at: null });

			await expect(insert(workflowOfAlice, alice, hashOf(2))).rejects.toMatchObject({ code: UNIQUE_VIOLATION, constraint: "webhooks_pkey" });
			await expect(insert(workflowOfBob, bob, hashOf(1))).rejects.toMatchObject({ code: UNIQUE_VIOLATION, constraint: "webhooks_token_hash_key" });
			await expect(t.pool.query("UPDATE webhooks SET signing_secret = 's' WHERE workflow_id = $1", [workflowOfAlice])).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "webhooks_secret_dated" });
			await expect(t.pool.query("UPDATE webhooks SET secret_set_at = NOW() WHERE workflow_id = $1", [workflowOfAlice])).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "webhooks_secret_dated" });

			await t.pool.query("DELETE FROM webhooks");
		});

		it("refuses a row with another owner than its workflow's, and goes with its workflow", async () => {
			await expect(insert(workflowOfAlice, bob, hashOf(3))).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION, constraint: "webhooks_same_owner" });

			const doomed = (await t.pool.query<{ id: string }>("INSERT INTO workflows (owner_id, name) VALUES ($1, 'doomed') RETURNING id", [bob])).rows[0].id;
			await insert(doomed, bob, hashOf(4));
			await t.pool.query("DELETE FROM workflows WHERE id = $1", [doomed]);
			expect((await t.pool.query("SELECT count(*)::int AS n FROM webhooks")).rows[0].n).toBe(0);
		});

		it("has row-level security and the API's policy, and no policy for the worker", async () => {
			const table = await t.pool.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'webhooks'::regclass");
			const policies = await t.pool.query("SELECT policyname, roles::text[] AS roles, cmd FROM pg_policies WHERE schemaname = $1 AND tablename = 'webhooks'", [t.schema]);

			expect(table.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: false }]);
			expect(policies.rows).toEqual([{ policyname: "api_own_rows", roles: [API_ROLE], cmd: "ALL" }]);
		});

		it("gives the API's role INSERT, UPDATE, and DELETE on the table, SELECT on every column but the two secrets, and the worker's role nothing", async () => {
			const table = await t.pool.query<{ grantee: string; privilege_type: string }>(
				"SELECT grantee, privilege_type FROM information_schema.table_privileges WHERE table_schema = $1 AND table_name = 'webhooks' AND grantee = ANY($2) ORDER BY privilege_type",
				[t.schema, [API_ROLE, WORKER_ROLE]],
			);
			expect(table.rows).toEqual([
				{ grantee: API_ROLE, privilege_type: "DELETE" },
				{ grantee: API_ROLE, privilege_type: "INSERT" },
				{ grantee: API_ROLE, privilege_type: "UPDATE" },
			]);

			const columns = await t.pool.query<{ grantee: string; privilege_type: string; column_name: string }>(
				"SELECT grantee, privilege_type, column_name FROM information_schema.column_privileges WHERE table_schema = $1 AND table_name = 'webhooks' AND grantee = ANY($2) AND privilege_type = 'SELECT' ORDER BY column_name",
				[t.schema, [API_ROLE, WORKER_ROLE]],
			);
			expect(columns.rows.map((row) => `${row.grantee}:${row.column_name}`)).toEqual([...READABLE].sort().map((column) => `${API_ROLE}:${column}`));
		});

		describe("as the API's role", () => {
			beforeAll(async () => {
				await insert(workflowOfAlice, alice, hashOf(5), "a secret of alice");
				await insert(workflowOfBob, bob, hashOf(6));
			});

			afterAll(async () => {
				await t.pool.query("DELETE FROM webhooks");
			});

			it("reads the readable columns of the stated user's row and no other, and sees whether a secret is set", async () => {
				const own = await stated(alice, (client) => client.query(`SELECT ${READABLE.join(", ")} FROM webhooks`));
				expect(own.rows).toHaveLength(1);
				expect(own.rows[0]).toMatchObject({ workflow_id: workflowOfAlice, owner_id: alice });
				expect(own.rows[0].secret_set_at).toBeInstanceOf(Date);

				expect((await stated(bob, (client) => client.query("SELECT workflow_id, secret_set_at FROM webhooks"))).rows).toEqual([{ workflow_id: workflowOfBob, secret_set_at: null }]);
				expect((await t.api.pool.query("SELECT workflow_id FROM webhooks")).rows).toEqual([]);
			});

			it.each([
				["SELECT *", "SELECT * FROM webhooks"],
				["the hash of the token", "SELECT token_hash FROM webhooks"],
				["the signing secret", "SELECT signing_secret FROM webhooks"],
				["the hash in a condition", `SELECT workflow_id FROM webhooks WHERE token_hash = '${hashOf(5)}'`],
				["the secret through a function", "SELECT length(signing_secret) FROM webhooks"],
				["the whole row as one value", "SELECT to_jsonb(h) FROM webhooks h"],
				["the secret given back by an UPDATE", "UPDATE webhooks SET rotated_at = NOW() RETURNING signing_secret"],
				["every column given back by an UPDATE", "UPDATE webhooks SET rotated_at = NOW() RETURNING *"],
				["the hash given back by a DELETE", "DELETE FROM webhooks RETURNING token_hash"],
			])("is refused %s", async (_what, sql) => {
				await expect(stated(alice, (client) => client.query(sql))).rejects.toMatchObject(TABLE_DENIED);
			});

			it("adds a row for the stated user's workflow, changes it, and removes it; and reaches no other user's", async () => {
				const workflow = (await t.pool.query<{ id: string }>("INSERT INTO workflows (owner_id, name) VALUES ($1, 'fresh') RETURNING id", [alice])).rows[0].id;
				try {
					await stated(alice, async (client) => {
						const added = await client.query("INSERT INTO webhooks (workflow_id, owner_id, token_hash) VALUES ($1, $2, $3) RETURNING workflow_id, created_at", [workflow, alice, hashOf(7)]);
						expect(added.rows[0].workflow_id).toBe(workflow);

						// clock_timestamp(): NOW() is the time the transaction began, the same for the row that was added a moment ago.
						const changed = await client.query("UPDATE webhooks SET token_hash = $2, rotated_at = clock_timestamp(), signing_secret = 'new', secret_set_at = NOW() WHERE workflow_id = $1 RETURNING rotated_at > created_at AS later", [workflow, hashOf(8)]);
						expect(changed.rows).toEqual([{ later: true }]);

						expect((await client.query("UPDATE webhooks SET rotated_at = NOW() WHERE workflow_id = $1", [workflowOfBob])).rowCount).toBe(0);
						expect((await client.query("DELETE FROM webhooks WHERE workflow_id = $1", [workflowOfBob])).rowCount).toBe(0);
						expect((await client.query("DELETE FROM webhooks WHERE workflow_id = $1", [workflow])).rowCount).toBe(1);
					});
					await expect(stated(alice, (client) => client.query("INSERT INTO webhooks (workflow_id, owner_id, token_hash) VALUES ($1, $2, $3)", [workflowOfBob, bob, hashOf(9)]))).rejects.toMatchObject(REFUSED_BY_POLICY);
					await expect(stated(null, (client) => client.query("INSERT INTO webhooks (workflow_id, owner_id, token_hash) VALUES ($1, $2, $3)", [workflow, alice, hashOf(9)]))).rejects.toMatchObject(REFUSED_BY_POLICY);
				} finally {
					await t.pool.query("DELETE FROM workflows WHERE id = $1", [workflow]);
				}
			});

			it("finds the workflow of a token through the function, with its owner and its secret, with and without a stated user", async () => {
				expect(await lookup(t.api.pool, hashOf(5))).toEqual([{ workflow_id: workflowOfAlice, owner_id: alice, signing_secret: "a secret of alice" }]);
				expect(await stated(bob, (client) => lookup(client, hashOf(5)))).toEqual([{ workflow_id: workflowOfAlice, owner_id: alice, signing_secret: "a secret of alice" }]);
				expect(await lookup(t.api.pool, hashOf(6))).toEqual([{ workflow_id: workflowOfBob, owner_id: bob, signing_secret: null }]);
			});

			it("finds nothing for a hash nobody has, one of another length, or one that is no hash", async () => {
				expect(await lookup(t.api.pool, hashOf(999))).toEqual([]);
				expect(await lookup(t.api.pool, hashOf(5).slice(1))).toEqual([]);
				expect(await lookup(t.api.pool, `${hashOf(5)}0`)).toEqual([]);
				expect(await lookup(t.api.pool, "")).toEqual([]);
				expect(await lookup(t.api.pool, "' OR 1=1 --")).toEqual([]);
			});
		});

		it("refuses the worker's role every statement on the table and the function", async () => {
			for (const sql of ["SELECT workflow_id FROM webhooks", "SELECT count(*) FROM webhooks", "UPDATE webhooks SET rotated_at = now()", "DELETE FROM webhooks", "INSERT INTO webhooks (workflow_id, owner_id, token_hash) SELECT id, owner_id, 'x' FROM workflows"]) {
				await expect(t.worker.pool.query(sql), sql).rejects.toMatchObject(TABLE_DENIED);
			}
			await expect(lookup(t.worker.pool, hashOf(5))).rejects.toMatchObject(FUNCTION_DENIED);
		});

		it("gives the function the three properties of the others: the owner's rights, this schema's tables, EXECUTE for the API's role alone", async () => {
			const row = (
				await t.pool.query<{ owner: string; table_owner: string; security_definer: boolean; settings: string[]; api: boolean; worker: boolean }>(
					`
					SELECT pg_get_userbyid(p.proowner) AS owner,
						(SELECT tableowner::text FROM pg_tables WHERE schemaname = $1 AND tablename = 'webhooks') AS table_owner,
						p.prosecdef AS security_definer,
						p.proconfig AS settings,
						has_function_privilege($2, p.oid, 'EXECUTE') AS api,
						has_function_privilege($3, p.oid, 'EXECUTE') AS worker
					FROM pg_proc p
					WHERE p.pronamespace = $1::regnamespace AND p.proname = 'webhook_lookup'
					`,
					[t.schema, API_ROLE, WORKER_ROLE],
				)
			).rows[0];

			expect(row.owner).toBe(row.table_owner);
			expect(row.security_definer).toBe(true);
			expect(row.settings).toEqual([`search_path=${t.schema}, pg_temp`]);
			expect(row).toMatchObject({ api: true, worker: false });
		});
	});

	it("changes nothing when it is run again", async () => {
		expect((await runMigrations(t.pool)).applied).toEqual([]);
	});
});
