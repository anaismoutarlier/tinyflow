import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultMigrationsDir, runMigrations } from "../migrator.js";
import { createTestDatabase, seedRun, seedWorkflowVersion, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const BEFORE_009 = [
	"001_initial.sql",
	"002_sessions.sql",
	"003_step_durability.sql",
	"004_http_api.sql",
	"005_access_hardening.sql",
	"006_owner_columns.sql",
	"007_login_functions.sql",
	"008_row_level_security.sql",
];

const TRIGGER = "00000000-0000-4000-8000-000000000001";

/**
 * Migration 009 gives an attempt the category of its error and the time of
 * its retry. The database here is built the way migration 008 left one, with
 * a step that has attempts of every status, and only then migrated: the
 * attempts from before get the category the migration can know (decision
 * F43), and no time of a retry, since none was recorded.
 */
describe.skipIf(!url)("migration 009: the category of an error and the time of a retry", () => {
	let t: TestDatabase;
	let before009Dir: string;
	let applied: string[];
	let stepExecutionId: string;

	const attempts = async () =>
		(await t.pool.query("SELECT attempt_no, status, error_code, error_category, retry_at FROM step_attempts WHERE step_execution_id = $1 ORDER BY attempt_no", [stepExecutionId])).rows;

	beforeAll(async () => {
		before009Dir = await mkdtemp(join(tmpdir(), "tinyflow-before-009-"));
		for (const file of BEFORE_009) {
			await copyFile(join(defaultMigrationsDir(), file), join(before009Dir, file));
		}
		t = await createTestDatabase(url as string, { migrationsDir: before009Dir });

		const versionId = await seedWorkflowVersion(t.pool, { schemaVersion: 1, nodes: [TRIGGER] });
		({ stepExecutionId } = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: TRIGGER, triggerPayload: {} }));

		const attempt = (attemptNo: number, status: string, errorCode: string | null) =>
			t.pool.query(
				`
				INSERT INTO step_attempts (step_execution_id, owner_id, attempt_no, status, error_code, error, started_at, finished_at)
				SELECT id, owner_id, $2, $3, $4, $5, NOW(), CASE WHEN $6::boolean THEN NOW() END
				FROM step_executions WHERE id = $1
				`,
				[stepExecutionId, attemptNo, status, errorCode, errorCode === null ? null : `message of ${errorCode}`, status !== "running"],
			);
		await attempt(1, "failed_retryable", "ATTEMPT_ABANDONED");
		await attempt(2, "failed_retryable", "UNKNOWN_ERROR");
		await attempt(3, "failed_terminal", "NODE_CONFIG_INVALID");
		await attempt(4, "failed_terminal", "ATTEMPT_ABANDONED");
		await attempt(5, "failed_terminal", null);
		await attempt(6, "succeeded", null);
		await attempt(7, "running", null);

		applied = (await runMigrations(t.pool)).applied;
	});

	afterAll(async () => {
		await t?.destroy();
		if (before009Dir) await rm(before009Dir, { recursive: true, force: true });
	});

	it("applies as the first pending migration, and the ones after it apply on top", () => {
		expect(applied[0]).toBe("009_retry_policies.sql");
		expect(applied).toEqual([...applied].sort());
	});

	it("adds the two columns, both of which may be empty", async () => {
		const columns = await t.pool.query(
			`
			SELECT column_name, data_type, is_nullable, column_default
			FROM information_schema.columns
			WHERE table_schema = $1 AND table_name = 'step_attempts' AND column_name IN ('error_category', 'retry_at')
			ORDER BY column_name
			`,
			[t.schema],
		);

		expect(columns.rows).toEqual([
			{ column_name: "error_category", data_type: "character varying", is_nullable: "YES", column_default: null },
			{ column_name: "retry_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
		]);
	});

	it("gives a failed attempt from before the category it can know: abandoned for a lost one, unknown for every other", async () => {
		expect((await attempts()).slice(0, 5)).toEqual([
			{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned", retry_at: null },
			{ attempt_no: 2, status: "failed_retryable", error_code: "UNKNOWN_ERROR", error_category: "unknown", retry_at: null },
			{ attempt_no: 3, status: "failed_terminal", error_code: "NODE_CONFIG_INVALID", error_category: "unknown", retry_at: null },
			{ attempt_no: 4, status: "failed_terminal", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned", retry_at: null },
			{ attempt_no: 5, status: "failed_terminal", error_code: null, error_category: "unknown", retry_at: null },
		]);
	});

	it("gives an attempt that did not fail no category", async () => {
		expect((await attempts()).slice(5)).toEqual([
			{ attempt_no: 6, status: "succeeded", error_code: null, error_category: null, retry_at: null },
			{ attempt_no: 7, status: "running", error_code: null, error_category: null, retry_at: null },
		]);
	});

	it("leaves the columns to the privileges the two roles have on the table", async () => {
		// The privileges of migration 005 are on the table, so they reach a column that is added later.
		await expect(t.worker.pool.query("UPDATE step_attempts SET error_category = error_category, retry_at = retry_at")).resolves.toMatchObject({ rowCount: 7 });
		await expect(t.api.pool.query("SELECT error_category, retry_at FROM step_attempts")).resolves.toMatchObject({ rowCount: 0 });
	});

	it("changes nothing when it is run again", async () => {
		const before = await attempts();

		expect((await runMigrations(t.pool)).applied).toEqual([]);
		expect(await attempts()).toEqual(before);
	});
});
