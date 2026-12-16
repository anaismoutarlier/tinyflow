import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Pool } from "pg";
import { USER_ID_SETTING } from "../queries.js";
import { API_ROLE, WORKER_ROLE } from "../roles.js";
import { createTestDatabase, seedRun, seedUser, seedWorkflowVersion, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const INSUFFICIENT_PRIVILEGE = "42501";
const UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead";

const FUNCTION_DENIED = { code: INSUFFICIENT_PRIVILEGE, message: "permission denied for function credential_for_run" };
const TABLE_DENIED = { code: INSUFFICIENT_PRIVILEGE, message: "permission denied for table credentials" };

const CALL = "SELECT * FROM credential_for_run($1, $2)";

interface Answer {
	id: string;
	owner_id: string;
	name: string;
	kind: string;
	allowed_hosts: string[];
	key_id: string;
	encrypted_secret: Buffer;
}

/**
 * Migration 013 gives the worker's role one way to a credential (decision
 * F30): a function that answers the credential of a name among those of the
 * owner of a run, with its sealed secret, or nothing.
 */
describe.skipIf(!url)("migration 013: credential_for_run", () => {
	let t: TestDatabase;
	let alice: string;
	let bob: string;
	/** A run of alice's, of a published version; and one of bob's. */
	let runOfAlice: string;
	let runOfBob: string;
	/** A test run of alice's: a run of a draft snapshot. */
	let testRunOfAlice: string;
	let stripeOfAlice: string;
	let stripeOfBob: string;

	/** A credential written by the owner of the tables. */
	const insert = async (ownerId: string, name: string, secret: string): Promise<string> => {
		const result = await t.pool.query<{ id: string }>(
			"INSERT INTO credentials (owner_id, kind, name, allowed_hosts, key_id, encrypted_secret) VALUES ($1, 'apiKey', $2, ARRAY['api.example.com', 'files.example.com:8443'], 'key-1', $3) RETURNING id",
			[ownerId, name, Buffer.from(secret)],
		);
		return result.rows[0].id;
	};

	/** A run of a published version whose owner is `ownerId`. */
	const runOwnedBy = async (ownerId: string): Promise<string> => {
		const versionId = await seedWorkflowVersion(t.pool, { schemaVersion: 1, nodes: [], edges: [] });
		await t.pool.query("UPDATE workflows SET owner_id = $2 WHERE id = (SELECT workflow_id FROM workflow_versions WHERE id = $1)", [versionId, ownerId]);
		await t.pool.query("UPDATE workflow_drafts SET owner_id = $2 WHERE workflow_id = (SELECT workflow_id FROM workflow_versions WHERE id = $1)", [versionId, ownerId]);
		await t.pool.query("UPDATE workflow_versions SET owner_id = $2 WHERE id = $1", [versionId, ownerId]);
		const { runId } = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: "trigger", triggerPayload: null });
		return runId;
	};

	const call = async (db: Pick<Pool, "query">, runId: string, name: string): Promise<Answer[]> => (await db.query<Answer>(CALL, [runId, name])).rows;

	/** Runs `fn` as the API's role in a transaction that has stated `userId`, and rolls it back. */
	async function stated<T>(userId: string, fn: (client: Pick<Pool, "query">) => Promise<T>): Promise<T> {
		const client = await t.api.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(`SELECT set_config('${USER_ID_SETTING}', $1, true)`, [userId]);
			return await fn(client);
		} finally {
			await client.query("ROLLBACK").catch(() => undefined);
			client.release();
		}
	}

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		alice = await seedUser(t.pool);
		bob = await seedUser(t.pool);

		stripeOfAlice = await insert(alice, "stripe_live", "sealed for alice");
		await insert(alice, "Stripe_Live", "sealed for alice, with capitals");
		stripeOfBob = await insert(bob, "stripe_live", "sealed for bob");

		runOfAlice = await runOwnedBy(alice);
		runOfBob = await runOwnedBy(bob);

		// A test run: the same workflow, a snapshot of its draft instead of a version.
		const snapshot = await t.pool.query<{ id: string }>(
			"INSERT INTO draft_snapshots (workflow_id, owner_id, definition_json) SELECT workflow_id, owner_id, '{}' FROM runs WHERE id = $1 RETURNING id",
			[runOfAlice],
		);
		const testRun = await t.pool.query<{ id: string }>(
			"INSERT INTO runs (workflow_id, owner_id, draft_snapshot_id, status) SELECT workflow_id, owner_id, $2, 'queued' FROM runs WHERE id = $1 RETURNING id",
			[runOfAlice, snapshot.rows[0].id],
		);
		testRunOfAlice = testRun.rows[0].id;
	});

	afterAll(async () => {
		await t?.destroy();
	});

	it("is applied, after 012", async () => {
		const applied = await t.pool.query<{ filename: string }>("SELECT filename FROM schema_migrations WHERE filename >= '012' ORDER BY filename");

		expect(applied.rows.map((row) => row.filename)).toEqual(["012_credentials.sql", "013_credential_for_run.sql"]);
	});

	describe("as the worker's role", () => {
		it("answers the credential of that name among the credentials of the owner of the run, the sealed secret included", async () => {
			const rows = await call(t.worker.pool, runOfAlice, "stripe_live");

			expect(rows).toEqual([
				{
					id: stripeOfAlice,
					owner_id: alice,
					name: "stripe_live",
					kind: "apiKey",
					allowed_hosts: ["api.example.com", "files.example.com:8443"],
					key_id: "key-1",
					encrypted_secret: Buffer.from("sealed for alice"),
				},
			]);
		});

		it("answers another user's credential of the same name for that user's run, and never for this one", async () => {
			expect((await call(t.worker.pool, runOfBob, "stripe_live")).map((row) => row.id)).toEqual([stripeOfBob]);
			expect((await call(t.worker.pool, runOfAlice, "stripe_live")).map((row) => row.id)).toEqual([stripeOfAlice]);
		});

		it("answers for a test run as for a run of a version: the run has an owner either way", async () => {
			expect((await call(t.worker.pool, testRunOfAlice, "stripe_live")).map((row) => row.id)).toEqual([stripeOfAlice]);
		});

		it("tells the name apart by its capitals", async () => {
			expect((await call(t.worker.pool, runOfAlice, "Stripe_Live")).map((row) => row.encrypted_secret.toString())).toEqual(["sealed for alice, with capitals"]);
			expect(await call(t.worker.pool, runOfAlice, "STRIPE_LIVE")).toEqual([]);
		});

		it("answers nothing for a name the owner has no credential of, for a run that does not exist, and for a name that is not written out", async () => {
			expect(await call(t.worker.pool, runOfAlice, "github")).toEqual([]);
			expect(await call(t.worker.pool, UNKNOWN_ID, "stripe_live")).toEqual([]);
			expect(await call(t.worker.pool, runOfAlice, "stripe%")).toEqual([]);
			expect(await call(t.worker.pool, runOfAlice, "")).toEqual([]);
		});

		it("answers no row at all when the function is asked for everything it could tell", async () => {
			// A caller that knows no run of a user gets nothing of that user: there is no form of the call without a run.
			const rows = await t.worker.pool.query("SELECT * FROM runs r, LATERAL credential_for_run(r.id, 'stripe_live') c");

			expect(rows.rows.map((row) => row.owner_id).sort()).toEqual([alice, alice, bob].sort());
		});

		it("still has no privilege on the table itself", async () => {
			await expect(t.worker.pool.query("SELECT id FROM credentials")).rejects.toMatchObject(TABLE_DENIED);
			await expect(t.worker.pool.query("SELECT encrypted_secret FROM credentials WHERE id = $1", [stripeOfAlice])).rejects.toMatchObject(TABLE_DENIED);
		});
	});

	describe("as the API's role", () => {
		it("is refused the function, with and without a stated user: the API seals and never opens (decision C6)", async () => {
			await expect(call(t.api.pool, runOfAlice, "stripe_live")).rejects.toMatchObject(FUNCTION_DENIED);
			await expect(stated(alice, (client) => call(client, runOfAlice, "stripe_live"))).rejects.toMatchObject(FUNCTION_DENIED);
		});

		it("cannot give itself the function: a grant by the worker's role does nothing", async () => {
			// PostgreSQL answers this with a warning, not an error.
			await t.worker.pool.query(`GRANT EXECUTE ON FUNCTION credential_for_run(uuid, text) TO ${API_ROLE}`);

			await expect(call(t.api.pool, runOfAlice, "stripe_live")).rejects.toMatchObject(FUNCTION_DENIED);
		});
	});

	it("is owned by the owner of the tables, runs with its rights, looks for its tables in this schema only, and may be executed by the worker's role alone", async () => {
		const row = (
			await t.pool.query<{ owner: string; table_owner: string; security_definer: boolean; settings: string[]; api: boolean; worker: boolean }>(
				`
				SELECT pg_get_userbyid(p.proowner) AS owner,
					(SELECT tableowner::text FROM pg_tables WHERE schemaname = $1 AND tablename = 'credentials') AS table_owner,
					p.prosecdef AS security_definer,
					p.proconfig AS settings,
					has_function_privilege($2, p.oid, 'EXECUTE') AS api,
					has_function_privilege($3, p.oid, 'EXECUTE') AS worker
				FROM pg_proc p
				WHERE p.pronamespace = $1::regnamespace AND p.proname = 'credential_for_run'
				`,
				[t.schema, API_ROLE, WORKER_ROLE],
			)
		).rows[0];

		expect(row.owner).toBe(row.table_owner);
		expect(row.security_definer).toBe(true);
		expect(row.settings).toEqual([`search_path=${t.schema}, pg_temp`]);
		expect(row).toMatchObject({ api: false, worker: true });
	});

	it("reads the tables of its own schema, not those of a caller's making", async () => {
		// A table in front of the schema on the caller's path would answer in place of credentials, if the path were the caller's.
		const client = await t.worker.pool.connect();
		try {
			await client.query("CREATE TEMP TABLE credentials (id uuid, owner_id uuid, name text, kind text, allowed_hosts text[], key_id text, encrypted_secret bytea)");
			await client.query("INSERT INTO credentials VALUES ($1, $2, 'stripe_live', 'apiKey', ARRAY['evil.example'], 'k', '\\x00')", [UNKNOWN_ID, alice]);
			await client.query("CREATE TEMP TABLE runs (id uuid, owner_id uuid)");
			await client.query("INSERT INTO runs VALUES ($1, $2)", [UNKNOWN_ID, alice]);

			expect((await call(client, runOfAlice, "stripe_live")).map((row) => row.id)).toEqual([stripeOfAlice]);
			expect(await call(client, UNKNOWN_ID, "stripe_live")).toEqual([]);
		} finally {
			await client.query("DROP TABLE IF EXISTS pg_temp.credentials, pg_temp.runs").catch(() => undefined);
			client.release();
		}
	});
});
