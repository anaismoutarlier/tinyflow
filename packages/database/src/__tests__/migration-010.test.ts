import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultMigrationsDir, runMigrations } from "../migrator.js";
import { createTestDatabase, seedRun, seedWorkflowVersion, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const BEFORE_010 = [
	"001_initial.sql",
	"002_sessions.sql",
	"003_step_durability.sql",
	"004_http_api.sql",
	"005_access_hardening.sql",
	"006_owner_columns.sql",
	"007_login_functions.sql",
	"008_row_level_security.sql",
	"009_retry_policies.sql",
];

const TRIGGER = "00000000-0000-4000-8000-000000000001";

/**
 * Migration 010 gives a step the time it continues after a wait (decision
 * F21). The database here is built the way migration 009 left one, with a
 * run and its step, and only then migrated: a step from before never waited,
 * so it has no time.
 */
describe.skipIf(!url)("migration 010: the time a waiting step continues", () => {
	let t: TestDatabase;
	let before010Dir: string;
	let applied: string[];
	let stepExecutionId: string;

	const step = async () => (await t.pool.query("SELECT status, resume_at FROM step_executions WHERE id = $1", [stepExecutionId])).rows[0];

	beforeAll(async () => {
		before010Dir = await mkdtemp(join(tmpdir(), "tinyflow-before-010-"));
		for (const file of BEFORE_010) {
			await copyFile(join(defaultMigrationsDir(), file), join(before010Dir, file));
		}
		t = await createTestDatabase(url as string, { migrationsDir: before010Dir });

		const versionId = await seedWorkflowVersion(t.pool, { schemaVersion: 1, nodes: [TRIGGER] });
		({ stepExecutionId } = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: TRIGGER, triggerPayload: {} }));

		applied = (await runMigrations(t.pool)).applied;
	});

	afterAll(async () => {
		await t?.destroy();
		if (before010Dir) await rm(before010Dir, { recursive: true, force: true });
	});

	it("applies as the first pending migration, and the ones after it apply on top", () => {
		expect(applied[0]).toBe("010_waiting_steps.sql");
		expect(applied).toEqual([...applied].sort());
	});

	it("adds the column, which may be empty", async () => {
		const columns = await t.pool.query(
			`
			SELECT column_name, data_type, is_nullable, column_default
			FROM information_schema.columns
			WHERE table_schema = $1 AND table_name = 'step_executions' AND column_name = 'resume_at'
			`,
			[t.schema],
		);

		expect(columns.rows).toEqual([{ column_name: "resume_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null }]);
	});

	it("gives a step from before no time: it never waited", async () => {
		expect(await step()).toEqual({ status: "pending", resume_at: null });
	});

	it("takes the status of a step that waits, with its time", async () => {
		const at = new Date("2026-12-24T18:00:00Z");

		await t.pool.query("UPDATE step_executions SET status = 'waiting', resume_at = $2 WHERE id = $1", [stepExecutionId, at]);

		expect(await step()).toEqual({ status: "waiting", resume_at: at });
	});

	it("leaves the column to the privileges the two roles have on the table", async () => {
		// The privileges of migration 005 are on the table, so they reach a column that is added later.
		await expect(t.worker.pool.query("UPDATE step_executions SET resume_at = resume_at")).resolves.toMatchObject({ rowCount: 1 });
		await expect(t.api.pool.query("SELECT resume_at FROM step_executions")).resolves.toMatchObject({ rowCount: 0 });
	});

	it("changes nothing when it is run again", async () => {
		const before = await step();

		expect((await runMigrations(t.pool)).applied).toEqual([]);
		expect(await step()).toEqual(before);
	});
});
