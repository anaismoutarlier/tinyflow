import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultMigrationsDir, runMigrations } from "../migrator.js";
import { createTestDatabase, seedRun, seedWorkflowVersion, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const BEFORE_015 = [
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
	"014_webhooks.sql",
];

const CHECK_VIOLATION = "23514";

/**
 * Migration 015 adds the three columns a retry needs (decisions F34, F55) and
 * nothing else: no table, no key, no index, no grant, no policy. The database
 * here is built the way migration 014 left one, with a run and its step, and
 * only then migrated.
 */
describe.skipIf(!url)("migration 015: retrying a step", () => {
	let t: TestDatabase;
	let before015Dir: string;
	let applied: string[];
	let runId: string;
	let stepId: string;
	/** What the catalog held before the migration: the migration adds none of these. */
	let before: Record<string, number>;

	const catalogCounts = async (): Promise<Record<string, number>> => {
		const count = async (sql: string): Promise<number> => (await t.pool.query<{ n: number }>(sql, [t.schema])).rows[0].n;
		return {
			tables: await count("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = $1"),
			policies: await count("SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = $1"),
			privileges: await count("SELECT count(*)::int AS n FROM information_schema.table_privileges WHERE table_schema = $1 AND grantee IN ('tinyflow_api', 'tinyflow_worker')"),
			indexes: await count("SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = $1"),
			constraints: await count("SELECT count(*)::int AS n FROM information_schema.table_constraints WHERE table_schema = $1 AND constraint_type IN ('FOREIGN KEY', 'UNIQUE', 'PRIMARY KEY')"),
		};
	};

	beforeAll(async () => {
		before015Dir = await mkdtemp(join(tmpdir(), "tinyflow-before-015-"));
		for (const file of BEFORE_015) {
			await copyFile(join(defaultMigrationsDir(), file), join(before015Dir, file));
		}
		t = await createTestDatabase(url as string, { migrationsDir: before015Dir });

		const versionId = await seedWorkflowVersion(t.pool, { schemaVersion: 1, nodes: [], edges: [] });
		({ runId, stepExecutionId: stepId } = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: "trigger", triggerPayload: null }));
		await t.pool.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [runId]);
		await t.pool.query("UPDATE step_executions SET status = 'failed_terminal' WHERE id = $1", [stepId]);
		before = await catalogCounts();

		applied = (await runMigrations(t.pool)).applied;
	});

	afterAll(async () => {
		await t?.destroy();
		if (before015Dir) await rm(before015Dir, { recursive: true, force: true });
	});

	it("applies as the first pending migration", () => {
		expect(applied).toEqual(["015_retry_step.sql"]);
	});

	it("adds reopened_at to runs, empty for every run from before", async () => {
		const columns = await t.pool.query("SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'runs' AND column_name = 'reopened_at'", [t.schema]);
		expect(columns.rows).toEqual([{ column_name: "reopened_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null }]);

		expect((await t.pool.query("SELECT reopened_at, status, finished_at FROM runs WHERE id = $1", [runId])).rows[0]).toMatchObject({ reopened_at: null, status: "failed" });
	});

	it("adds closed_from and attempts_before_retry to step_executions: no mark and a count of zero for every step from before", async () => {
		const columns = await t.pool.query(
			"SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'step_executions' AND column_name IN ('closed_from', 'attempts_before_retry') ORDER BY column_name",
			[t.schema],
		);
		expect(columns.rows).toEqual([
			{ column_name: "attempts_before_retry", data_type: "integer", is_nullable: "NO", column_default: "0" },
			{ column_name: "closed_from", data_type: "character varying", is_nullable: "YES", column_default: null },
		]);

		expect((await t.pool.query("SELECT closed_from, attempts_before_retry, status FROM step_executions WHERE id = $1", [stepId])).rows[0]).toEqual({ closed_from: null, attempts_before_retry: 0, status: "failed_terminal" });
	});

	it("takes for closed_from the four statuses a run's end can close, and nothing else", async () => {
		for (const status of ["pending", "running", "waiting", "failed_retryable"]) {
			await t.pool.query("UPDATE step_executions SET closed_from = $2 WHERE id = $1", [stepId, status]);
		}
		await expect(t.pool.query("UPDATE step_executions SET closed_from = 'skipped' WHERE id = $1", [stepId])).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "step_executions_closed_from_check" });
		await expect(t.pool.query("UPDATE step_executions SET closed_from = 'failed_terminal' WHERE id = $1", [stepId])).rejects.toMatchObject({ code: CHECK_VIOLATION });
		await t.pool.query("UPDATE step_executions SET closed_from = NULL WHERE id = $1", [stepId]);
	});

	it("refuses a count of attempts below zero", async () => {
		await expect(t.pool.query("UPDATE step_executions SET attempts_before_retry = -1 WHERE id = $1", [stepId])).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "step_executions_attempts_before_retry_check" });
	});

	it("adds no table, no key, no index, no grant, and no policy", async () => {
		expect(await catalogCounts()).toEqual(before);
	});

	it("lets the API's role read and change the three columns, and the worker's role the two of a step", async () => {
		await t.worker.pool.query("UPDATE step_executions SET closed_from = NULL, attempts_before_retry = 0 WHERE id = $1", [stepId]);
		expect((await t.worker.pool.query("SELECT closed_from, attempts_before_retry FROM step_executions WHERE id = $1", [stepId])).rows).toHaveLength(1);
		expect((await t.worker.pool.query("SELECT reopened_at FROM runs WHERE id = $1", [runId])).rows).toHaveLength(1);
	});

	it("changes nothing when it is run again", async () => {
		expect((await runMigrations(t.pool)).applied).toEqual([]);
	});
});
