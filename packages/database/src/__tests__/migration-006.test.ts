import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { defaultMigrationsDir, runMigrations } from "../migrator.js";
import { USER_ID_SETTING, type Job } from "../queries.js";
import { API_ROLE, WORKER_ROLE, setRoleLogin } from "../roles.js";
import { TEST_ROLE_PASSWORD, createTestDatabase, seedUser, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const PHASE_2_MIGRATIONS = ["001_initial.sql", "002_sessions.sql", "003_step_durability.sql", "004_http_api.sql", "005_access_hardening.sql"];

const NODE = {
	trigger: "00000000-0000-4000-8000-000000000001",
	next: "00000000-0000-4000-8000-000000000002",
	untaken: "00000000-0000-4000-8000-000000000003",
};
const definition = JSON.stringify({ schemaVersion: 1, label: "stored as given" });

/** The eight tables that got an owner with migration 006, each with the table its rows hang off and the column that names the row there. */
const OWNED = [
	{ table: "workflow_drafts", parent: "workflows", key: "workflow_id" },
	{ table: "workflow_versions", parent: "workflows", key: "workflow_id" },
	{ table: "draft_snapshots", parent: "workflows", key: "workflow_id" },
	{ table: "trigger_deliveries", parent: "workflows", key: "workflow_id" },
	{ table: "runs", parent: "workflows", key: "workflow_id" },
	{ table: "step_executions", parent: "runs", key: "run_id" },
	{ table: "step_attempts", parent: "step_executions", key: "step_execution_id" },
	{ table: "jobs", parent: "step_executions", key: "step_execution_id" },
] as const;

type OwnedTable = (typeof OWNED)[number]["table"];

/**
 * Migration 006 changes tables that already hold data. The database here is
 * built the way Phase 2 left one: migrations 001–005, then rows of two users
 * written with the columns that existed at that point, and only then
 * migration 006.
 */
describe.skipIf(!url)("migration 006 on a database that holds Phase 2 data", () => {
	let t: TestDatabase;
	let phase2Dir: string;
	let applied: string[];

	interface History {
		user: string;
		/** A run of the published version, started with an idempotency key and not yet picked up by a worker. */
		queuedRun: string;
		/** A test run that is over. */
		finishedRun: string;
	}
	let alice: History;
	let bob: History;

	const rows = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await t.pool.query(sql, params)).rows as T[];
	const insertId = async (sql: string, params: unknown[]) => (await rows<{ id: string }>(`${sql} RETURNING id`, params))[0].id;

	/** One row in each of the eight tables, and a second run with its step, as Phase 2 wrote them. */
	async function history(username: string): Promise<History> {
		const user = await insertId("INSERT INTO users (username, password_hash) VALUES ($1, 'not-a-real-hash')", [username]);
		const workflow = await insertId("INSERT INTO workflows (owner_id, name) VALUES ($1, $2)", [user, `workflow of ${username}`]);
		await t.pool.query("INSERT INTO workflow_drafts (workflow_id, definition_json) VALUES ($1, $2::jsonb)", [workflow, definition]);
		const version = await insertId("INSERT INTO workflow_versions (workflow_id, version, definition_json) VALUES ($1, 1, $2::jsonb)", [workflow, definition]);
		const snapshot = await insertId("INSERT INTO draft_snapshots (workflow_id, definition_json) VALUES ($1, $2::jsonb)", [workflow, definition]);

		const finishedRun = await insertId(
			"INSERT INTO runs (workflow_id, draft_snapshot_id, status, started_at, finished_at) VALUES ($1, $2, 'succeeded', NOW(), NOW())",
			[workflow, snapshot],
		);
		const finishedStep = await insertId("INSERT INTO step_executions (run_id, node_id, status) VALUES ($1, $2, 'succeeded')", [finishedRun, NODE.trigger]);
		await t.pool.query("INSERT INTO step_attempts (step_execution_id, attempt_no, status) VALUES ($1, 1, 'succeeded')", [finishedStep]);

		const queuedRun = await insertId("INSERT INTO runs (workflow_id, workflow_version_id, trigger_payload_json, status) VALUES ($1, $2, '{\"n\": 1}'::jsonb, 'queued')", [
			workflow,
			version,
		]);
		await t.pool.query("INSERT INTO trigger_deliveries (workflow_id, source, delivery_id, run_id) VALUES ($1, 'api', 'key-1', $2)", [workflow, queuedRun]);
		const queuedStep = await insertId("INSERT INTO step_executions (run_id, node_id, status, input_json) VALUES ($1, $2, 'pending', '{\"n\": 1}'::jsonb)", [
			queuedRun,
			NODE.trigger,
		]);
		await t.pool.query("INSERT INTO jobs (step_execution_id) VALUES ($1)", [queuedStep]);

		return { user, queuedRun, finishedRun };
	}

	beforeAll(async () => {
		phase2Dir = await mkdtemp(join(tmpdir(), "tinyflow-phase2-"));
		for (const file of PHASE_2_MIGRATIONS) {
			await copyFile(join(defaultMigrationsDir(), file), join(phase2Dir, file));
		}
		t = await createTestDatabase(url as string, { migrationsDir: phase2Dir });

		alice = await history("alice");
		bob = await history("bob");

		applied = (await runMigrations(t.pool)).applied;

		// On a new server createTestDatabase may have looked for the roles before
		// migration 005 of any test database had created them.
		await setRoleLogin(t.pool, API_ROLE, TEST_ROLE_PASSWORD);
		await setRoleLogin(t.pool, WORKER_ROLE, TEST_ROLE_PASSWORD);
	});

	afterAll(async () => {
		await t?.destroy();
		if (phase2Dir) await rm(phase2Dir, { recursive: true, force: true });
	});

	it("applies as the first pending migration, and the ones after it apply on top", () => {
		expect(applied[0]).toBe("006_owner_columns.sql");
		expect(applied).toEqual([...applied].sort());
	});

	it.each([
		{ table: "workflow_drafts", each: 1 },
		{ table: "workflow_versions", each: 1 },
		{ table: "draft_snapshots", each: 1 },
		{ table: "trigger_deliveries", each: 1 },
		{ table: "runs", each: 2 },
		{ table: "step_executions", each: 2 },
		{ table: "step_attempts", each: 1 },
		{ table: "jobs", each: 1 },
	])("gives every existing row of $table the owner of its workflow", async ({ table, each }) => {
		const { parent, key } = OWNED.find((owned) => owned.table === table) as (typeof OWNED)[number];

		// The owner of the row it hangs off is the workflow's: workflows had theirs
		// before, and each table is checked against the one above it.
		const owners = await rows<{ owner_id: string; parent_owner_id: string; n: number }>(
			`
			SELECT c.owner_id, p.owner_id AS parent_owner_id, count(*)::int AS n
			FROM ${table} c JOIN ${parent} p ON p.id = c.${key}
			GROUP BY c.owner_id, p.owner_id
			`,
		);

		expect(owners).toHaveLength(2);
		expect(owners).toEqual(
			expect.arrayContaining([
				{ owner_id: alice.user, parent_owner_id: alice.user, n: each },
				{ owner_id: bob.user, parent_owner_id: bob.user, n: each },
			]),
		);
	});

	it("makes the owner mandatory on the eight tables", async () => {
		const columns = await rows<{ table_name: string; is_nullable: string }>(
			"SELECT table_name, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'owner_id' AND table_name = ANY($2) ORDER BY table_name",
			[t.schema, OWNED.map((owned) => owned.table)],
		);

		expect(columns).toEqual(OWNED.map((owned) => ({ table_name: owned.table, is_nullable: "NO" })).sort((a, b) => a.table_name.localeCompare(b.table_name)));
	});

	it("shows each user the runs they had before the migration, and nobody else's", async () => {
		const listed = async (user: string) => (await t.api.db.listRuns(user, { limit: 50 })).runs.map((run) => run.id).sort();

		expect(await listed(alice.user)).toEqual([alice.queuedRun, alice.finishedRun].sort());
		expect(await listed(bob.user)).toEqual([bob.queuedRun, bob.finishedRun].sort());
	});

	it("lets a worker carry on a run that was queued before the migration, and what it writes belongs to the run's owner", async () => {
		const job = (await t.worker.db.claimJob("w1", 30)) as Job;
		const lease = { jobId: job.id, workerId: "w1", leaseToken: job.lease_token, stepExecutionId: job.step_execution_id };
		const attempt = await t.worker.db.beginAttempt(lease);
		await t.worker.db.completeStep({
			...lease,
			attemptNo: attempt?.attemptNo as number,
			output: { n: 1 },
			next: [{ nodeId: NODE.next, input: { n: 1 } }],
			skippedNodeIds: [NODE.untaken],
		});

		const [run] = await rows<{ id: string; owner_id: string }>("SELECT r.id, r.owner_id FROM runs r JOIN step_executions s ON s.run_id = r.id WHERE s.id = $1", [
			job.step_execution_id,
		]);
		expect([alice.queuedRun, bob.queuedRun]).toContain(run.id);

		// The trigger step from before, the step that follows it, and the branch that was not taken.
		const steps = await rows<{ node_id: string; owner_id: string }>("SELECT node_id, owner_id FROM step_executions WHERE run_id = $1 ORDER BY node_id", [run.id]);
		expect(steps).toEqual([NODE.trigger, NODE.next, NODE.untaken].map((nodeId) => ({ node_id: nodeId, owner_id: run.owner_id })));

		const attempts = await rows("SELECT a.owner_id FROM step_attempts a JOIN step_executions s ON s.id = a.step_execution_id WHERE s.run_id = $1", [run.id]);
		expect(attempts).toEqual([{ owner_id: run.owner_id }]);

		const jobs = await rows("SELECT s.node_id, j.owner_id FROM jobs j JOIN step_executions s ON s.id = j.step_execution_id WHERE s.run_id = $1", [run.id]);
		expect(jobs).toEqual([{ node_id: NODE.next, owner_id: run.owner_id }]);
	});
});

/**
 * What migration 006 guarantees from then on: a row in one of the eight
 * tables has an owner, and it is the owner of the row it hangs off, whoever
 * writes it.
 */
describe.skipIf(!url)("the owner of a row (migration 006)", () => {
	let t: TestDatabase;
	let alice: string;
	let bob: string;

	/** Rows of one user that others can hang off. */
	interface Parents {
		workflow: string;
		version: string;
		run: string;
		step: string;
	}
	/** Alice's, with nothing below them: the workflow has no draft, the step no attempt and no job. */
	let bare: Parents;
	/** Alice's, with a row in each of the eight tables. */
	let full: Parents;

	const rows = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await t.pool.query(sql, params)).rows as T[];
	const insertId = async (sql: string, params: unknown[]) => (await rows<{ id: string }>(`${sql} RETURNING id`, params))[0].id;
	const count = async (table: string, where: string, params: unknown[]) => (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, params))[0].n;

	async function parentsOf(owner: string): Promise<Parents> {
		const workflow = await insertId("INSERT INTO workflows (owner_id, name) VALUES ($1, 'owned')", [owner]);
		const version = await insertId("INSERT INTO workflow_versions (workflow_id, owner_id, version, definition_json) VALUES ($1, $2, 1, $3::jsonb)", [workflow, owner, definition]);
		const run = await insertId("INSERT INTO runs (workflow_id, owner_id, workflow_version_id) VALUES ($1, $2, $3)", [workflow, owner, version]);
		const step = await insertId("INSERT INTO step_executions (run_id, owner_id, node_id) VALUES ($1, $2, $3)", [run, owner, NODE.trigger]);
		return { workflow, version, run, step };
	}

	/** What is missing below `parents` for a row in each of the eight tables. */
	async function fill(parents: Parents, owner: string): Promise<void> {
		await t.pool.query("INSERT INTO workflow_drafts (workflow_id, owner_id, definition_json) VALUES ($1, $2, $3::jsonb)", [parents.workflow, owner, definition]);
		await t.pool.query("INSERT INTO draft_snapshots (workflow_id, owner_id, definition_json) VALUES ($1, $2, $3::jsonb)", [parents.workflow, owner, definition]);
		await t.pool.query("INSERT INTO trigger_deliveries (workflow_id, owner_id, source, delivery_id) VALUES ($1, $2, 'api', 'key-1')", [parents.workflow, owner]);
		await t.pool.query("INSERT INTO step_attempts (step_execution_id, owner_id, attempt_no) VALUES ($1, $2, 1)", [parents.step, owner]);
		await t.pool.query("INSERT INTO jobs (step_execution_id, owner_id) VALUES ($1, $2)", [parents.step, owner]);
	}

	/**
	 * Runs one statement and takes it back. Returns the error it failed with,
	 * or null if the database accepted it. With `user`, the transaction states
	 * that user first, as the API does for every statement (migration 008).
	 */
	async function attempt(pool: Pool, sql: string, params: unknown[], user?: string): Promise<string | null> {
		const client = await pool.connect();
		try {
			await client.query("BEGIN");
			if (user) await client.query("SELECT set_config($1, $2, true)", [USER_ID_SETTING, user]);
			await client.query(sql, params);
			return null;
		} catch (error) {
			return (error as Error).message;
		} finally {
			await client.query("ROLLBACK").catch(() => undefined);
			client.release();
		}
	}

	/**
	 * An insert into each of the eight tables, below one of alice's `bare`
	 * rows: $1 is that row, $2 the owner the new row claims, $3 a second row
	 * of `bare` where the new row names two.
	 */
	const INSERTS: Record<OwnedTable, { below: keyof Parents; also?: keyof Parents; sql: string }> = {
		workflow_drafts: { below: "workflow", sql: "INSERT INTO workflow_drafts (workflow_id, owner_id, definition_json) VALUES ($1, $2, '{}'::jsonb)" },
		workflow_versions: { below: "workflow", sql: "INSERT INTO workflow_versions (workflow_id, owner_id, version, definition_json) VALUES ($1, $2, 2, '{}'::jsonb)" },
		draft_snapshots: { below: "workflow", sql: "INSERT INTO draft_snapshots (workflow_id, owner_id, definition_json) VALUES ($1, $2, '{}'::jsonb)" },
		trigger_deliveries: { below: "workflow", sql: "INSERT INTO trigger_deliveries (workflow_id, owner_id, source, delivery_id) VALUES ($1, $2, 'api', 'key-2')" },
		runs: { below: "version", also: "workflow", sql: "INSERT INTO runs (workflow_id, owner_id, workflow_version_id) VALUES ($3, $2, $1)" },
		step_executions: { below: "run", sql: "INSERT INTO step_executions (run_id, owner_id, node_id) VALUES ($1, $2, 'another-node')" },
		step_attempts: { below: "step", sql: "INSERT INTO step_attempts (step_execution_id, owner_id, attempt_no) VALUES ($1, $2, 1)" },
		jobs: { below: "step", sql: "INSERT INTO jobs (step_execution_id, owner_id) VALUES ($1, $2)" },
	};

	const TABLES = OWNED.map((owned) => owned.table);
	/** The tables each service may insert into (migration 005). */
	const WRITERS: Array<{ role: "the role that owns the tables" | "the API" | "a worker"; tables: OwnedTable[] }> = [
		{ role: "the role that owns the tables", tables: TABLES },
		{ role: "the API", tables: TABLES.filter((table) => table !== "step_attempts") },
		{ role: "a worker", tables: ["step_executions", "step_attempts", "jobs"] },
	];
	const poolOf = (role: (typeof WRITERS)[number]["role"]): Pool => (role === "the API" ? t.api.pool : role === "a worker" ? t.worker.pool : t.pool);
	const paramsOf = (table: OwnedTable, owner: string | null): unknown[] => {
		const { below, also } = INSERTS[table];
		return also ? [bare[below], owner, bare[also]] : [bare[below], owner];
	};

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		alice = await seedUser(t.pool);
		bob = await seedUser(t.pool);
		bare = await parentsOf(alice);
		full = await parentsOf(alice);
		await fill(full, alice);
	});

	afterAll(async () => {
		await t?.destroy();
	});

	describe.each(WRITERS)("written by $role", ({ role, tables }) => {
		it.each(tables)("a row of %s is accepted with the owner of the row it hangs off, and refused with another user", async (table) => {
			const { sql } = INSERTS[table];
			// The API states the user the row is for: the policy of migration 008
			// lets a row of that user through, and it is the key that refuses it
			// below a row of somebody else.
			const statedBy = (owner: string): string | undefined => (role === "the API" ? owner : undefined);

			expect(await attempt(poolOf(role), sql, paramsOf(table, alice), statedBy(alice))).toBeNull();
			expect(await attempt(poolOf(role), sql, paramsOf(table, bob), statedBy(bob))).toMatch(new RegExp(`violates foreign key constraint "${table}_same_owner"`));
		});
	});

	it.each(TABLES)("a row of %s without an owner is refused", async (table) => {
		const { sql } = INSERTS[table];

		expect(await attempt(t.pool, sql, paramsOf(table, null))).toMatch(/null value in column "owner_id"/);
	});

	it.each(OWNED)("a row of $table cannot be handed to another user", async ({ table, key }) => {
		const parent = { workflow_id: full.workflow, run_id: full.run, step_execution_id: full.step }[key];

		expect(await count(table, `${key} = $1 AND owner_id = $2`, [parent, alice])).toBeGreaterThan(0);
		expect(await attempt(t.pool, `UPDATE ${table} SET owner_id = $2 WHERE ${key} = $1`, [parent, bob])).toMatch(/violates foreign key constraint "\w+_same_owner"/);
	});

	it("a workflow cannot be handed to another user while rows hang off it", async () => {
		expect(await attempt(t.pool, "UPDATE workflows SET owner_id = $2 WHERE id = $1", [full.workflow, bob])).toMatch(/violates foreign key constraint "\w+_same_owner"/);
	});

	it("each new key deletes as the key beside it does", async () => {
		const keys = await rows<{ table: string; name: string; on_delete: string }>(
			`
			SELECT rel.relname AS "table", con.conname AS name, con.confdeltype AS on_delete
			FROM pg_constraint con
			JOIN pg_class rel ON rel.oid = con.conrelid
			JOIN pg_namespace ns ON ns.oid = rel.relnamespace
			WHERE ns.nspname = $1 AND con.contype = 'f' AND con.conname LIKE '%\\_same\\_owner'
			ORDER BY rel.relname
			`,
			[t.schema],
		);

		// The eight keys of this migration, and the one of the log of a step
		// (migration 011), made the same way.
		// "c": the row goes with the one it hangs off. "a": the row stands in the
		// way, as a run does for its workflow since migration 004.
		expect(keys).toEqual(
			[...TABLES, "step_logs", "webhooks"].sort().map((table) => ({ table, name: `${table}_same_owner`, on_delete: table === "runs" ? "a" : "c" })),
		);
	});

	it("removes a run with its steps, attempts, and jobs, as before", async () => {
		const parents = await parentsOf(alice);
		await t.pool.query("INSERT INTO step_attempts (step_execution_id, owner_id, attempt_no) VALUES ($1, $2, 1)", [parents.step, alice]);
		await t.pool.query("INSERT INTO jobs (step_execution_id, owner_id) VALUES ($1, $2)", [parents.step, alice]);

		await t.pool.query("DELETE FROM runs WHERE id = $1", [parents.run]);

		expect(await count("step_executions", "run_id = $1", [parents.run])).toBe(0);
		expect(await count("step_attempts", "step_execution_id = $1", [parents.step])).toBe(0);
		expect(await count("jobs", "step_execution_id = $1", [parents.step])).toBe(0);
	});

	it("removes a workflow with its draft, versions, snapshots, and idempotency keys once it has no run, as before", async () => {
		const parents = await parentsOf(alice);
		await fill(parents, alice);

		expect(await attempt(t.pool, "DELETE FROM workflows WHERE id = $1", [parents.workflow])).toMatch(/violates foreign key constraint/);

		await t.pool.query("DELETE FROM runs WHERE id = $1", [parents.run]);
		await t.pool.query("DELETE FROM workflows WHERE id = $1", [parents.workflow]);

		for (const table of ["workflow_drafts", "workflow_versions", "draft_snapshots", "trigger_deliveries"]) {
			expect(await count(table, "workflow_id = $1", [parents.workflow])).toBe(0);
		}
	});

	it("has an index in the order of a user's run list", async () => {
		const [index] = await rows<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'idx_runs_owner_created'", [t.schema]);

		expect(index?.indexdef).toMatch(/ON \S*runs USING btree \(owner_id, created_at DESC, id DESC\)$/);
	});
});
