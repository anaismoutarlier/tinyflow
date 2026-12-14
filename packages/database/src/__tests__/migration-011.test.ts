import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultMigrationsDir, runMigrations } from "../migrator.js";
import { USER_ID_SETTING } from "../queries.js";
import { createTestDatabase, seedRun, seedWorkflowVersion, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const BEFORE_011 = [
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
];

const TRIGGER = "00000000-0000-4000-8000-000000000001";

const FOREIGN_KEY_VIOLATION = "23503";
const CHECK_VIOLATION = "23514";
const INSUFFICIENT_PRIVILEGE = "42501";

/**
 * Migration 011 creates the table of the step logs (decision F22). The
 * database here is built the way migration 010 left one, with a run and its
 * step, and only then migrated: a step from before has no log, and can be
 * given one.
 */
describe.skipIf(!url)("migration 011: the log of a step", () => {
	let t: TestDatabase;
	let before011Dir: string;
	let applied: string[];
	let runId: string;
	let stepExecutionId: string;
	let ownerId: string;

	/** A record of the step's log, written by the owner of the tables. Columns that are not given take their default. */
	const insert = (columns: Record<string, unknown> = {}) => {
		const row = { owner_id: ownerId, run_id: runId, step_execution_id: stepExecutionId, attempt_no: 1, source: "node", level: "info", message: "a record", ...columns };
		const names = Object.keys(row);
		return t.pool.query(`INSERT INTO step_logs (${names.join(", ")}) VALUES (${names.map((_name, i) => `$${i + 1}`).join(", ")}) RETURNING *`, Object.values(row));
	};

	beforeAll(async () => {
		before011Dir = await mkdtemp(join(tmpdir(), "tinyflow-before-011-"));
		for (const file of BEFORE_011) {
			await copyFile(join(defaultMigrationsDir(), file), join(before011Dir, file));
		}
		t = await createTestDatabase(url as string, { migrationsDir: before011Dir });

		const versionId = await seedWorkflowVersion(t.pool, { schemaVersion: 1, nodes: [TRIGGER] });
		({ runId, stepExecutionId } = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: TRIGGER, triggerPayload: {} }));
		ownerId = (await t.pool.query("SELECT owner_id FROM runs WHERE id = $1", [runId])).rows[0].owner_id;

		applied = (await runMigrations(t.pool)).applied;
	});

	afterAll(async () => {
		await t?.destroy();
		if (before011Dir) await rm(before011Dir, { recursive: true, force: true });
	});

	it("applies as the first pending migration, and the ones after it apply on top", () => {
		expect(applied[0]).toBe("011_step_logs.sql");
		expect(applied).toEqual([...applied].sort());
	});

	it("creates the table with the columns of decision F22", async () => {
		const columns = await t.pool.query(
			`
			SELECT column_name, data_type, is_nullable
			FROM information_schema.columns
			WHERE table_schema = $1 AND table_name = 'step_logs'
			ORDER BY ordinal_position
			`,
			[t.schema],
		);

		expect(columns.rows).toEqual([
			{ column_name: "id", data_type: "bigint", is_nullable: "NO" },
			{ column_name: "owner_id", data_type: "uuid", is_nullable: "NO" },
			{ column_name: "run_id", data_type: "uuid", is_nullable: "NO" },
			{ column_name: "step_execution_id", data_type: "uuid", is_nullable: "NO" },
			{ column_name: "attempt_no", data_type: "integer", is_nullable: "NO" },
			{ column_name: "source", data_type: "character varying", is_nullable: "NO" },
			{ column_name: "level", data_type: "character varying", is_nullable: "NO" },
			{ column_name: "message", data_type: "text", is_nullable: "NO" },
			{ column_name: "data", data_type: "jsonb", is_nullable: "YES" },
			{ column_name: "created_at", data_type: "timestamp with time zone", is_nullable: "NO" },
		]);
	});

	it("gives a step from before no log", async () => {
		expect((await t.pool.query("SELECT count(*)::int AS n FROM step_logs")).rows).toEqual([{ n: 0 }]);
	});

	it("numbers the records in the order they are written, and dates them itself", async () => {
		const first = (await insert({ message: "first" })).rows[0];
		const second = (await insert({ message: "second", data: JSON.stringify({ order: 7 }) })).rows[0];

		// A BIGINT comes back as text.
		expect(BigInt(second.id)).toBeGreaterThan(BigInt(first.id));
		expect(first).toMatchObject({ owner_id: ownerId, run_id: runId, step_execution_id: stepExecutionId, attempt_no: 1, source: "node", level: "info", message: "first", data: null });
		expect(first.created_at).toBeInstanceOf(Date);
		expect(second.data).toEqual({ order: 7 });
	});

	it("takes the two sources and the four levels, and no other", async () => {
		for (const source of ["node", "worker"]) await expect(insert({ source })).resolves.toMatchObject({ rowCount: 1 });
		for (const level of ["debug", "info", "warn", "error"]) await expect(insert({ level })).resolves.toMatchObject({ rowCount: 1 });

		await expect(insert({ source: "api" })).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "step_logs_source_check" });
		await expect(insert({ level: "fatal" })).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "step_logs_level_check" });
	});

	it("refuses a record of a step that does not exist, and one whose owner is not the step's", async () => {
		const other = (await t.pool.query("INSERT INTO users (username, password_hash) VALUES ('someone else', 'x') RETURNING id")).rows[0].id;

		await expect(insert({ step_execution_id: "00000000-0000-4000-8000-00000000dead" })).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION, constraint: "step_logs_same_owner" });
		await expect(insert({ owner_id: other })).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION, constraint: "step_logs_same_owner" });
	});

	it("has an index for reading the log of a run in the order it was written", async () => {
		const indexes = await t.pool.query("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'step_logs' ORDER BY indexname", [t.schema]);

		expect(indexes.rows.map((row) => row.indexname)).toEqual(["idx_step_logs_run", "step_logs_pkey"]);
		expect(indexes.rows[0].indexdef).toMatch(/\(run_id, id\)$/);
	});

	it("lets the worker's role write records for any user and read none", async () => {
		const written = await t.worker.pool.query(
			"INSERT INTO step_logs (owner_id, run_id, step_execution_id, attempt_no, source, level, message) SELECT owner_id, run_id, id, 1, 'worker', 'warn', 'from the worker' FROM step_executions",
		);
		expect(written.rowCount).toBe(1);

		await expect(t.worker.pool.query("SELECT * FROM step_logs")).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE, message: "permission denied for table step_logs" });
		await expect(t.worker.pool.query("UPDATE step_logs SET message = 'changed'")).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
		await expect(t.worker.pool.query("DELETE FROM step_logs")).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
	});

	it("lets the API's role read the records of the user it has stated, and write none", async () => {
		expect((await t.api.pool.query("SELECT * FROM step_logs")).rows).toEqual([]);

		const client = await t.api.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(`SELECT set_config('${USER_ID_SETTING}', $1, true)`, [ownerId]);
			const read = await client.query("SELECT DISTINCT owner_id FROM step_logs");
			expect(read.rows).toEqual([{ owner_id: ownerId }]);
			await client.query("ROLLBACK");
		} finally {
			client.release();
		}

		await expect(
			t.api.pool.query("INSERT INTO step_logs (owner_id, run_id, step_execution_id, attempt_no, source, level, message) VALUES ($1, $2, $3, 1, 'node', 'info', 'from the API')", [
				ownerId,
				runId,
				stepExecutionId,
			]),
		).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE, message: "permission denied for table step_logs" });
		await expect(t.api.pool.query("UPDATE step_logs SET message = 'changed'")).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
		await expect(t.api.pool.query("DELETE FROM step_logs")).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
	});

	it("removes the log with its step", async () => {
		const versionId = await seedWorkflowVersion(t.pool, { schemaVersion: 1, nodes: [TRIGGER] });
		const gone = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: TRIGGER, triggerPayload: {} });
		const owner = (await t.pool.query("SELECT owner_id FROM runs WHERE id = $1", [gone.runId])).rows[0].owner_id;
		await insert({ owner_id: owner, run_id: gone.runId, step_execution_id: gone.stepExecutionId });
		const logsOf = async (run: string) => (await t.pool.query("SELECT count(*)::int AS n FROM step_logs WHERE run_id = $1", [run])).rows[0].n;
		const kept = await logsOf(runId);

		await t.pool.query("DELETE FROM runs WHERE id = $1", [gone.runId]);

		expect(await logsOf(gone.runId)).toBe(0);
		expect(await logsOf(runId)).toBe(kept);
	});

	it("changes nothing when it is run again", async () => {
		const before = (await t.pool.query("SELECT * FROM step_logs ORDER BY id")).rows;

		expect((await runMigrations(t.pool)).applied).toEqual([]);
		expect((await t.pool.query("SELECT * FROM step_logs ORDER BY id")).rows).toEqual(before);
	});
});
