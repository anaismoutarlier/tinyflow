import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowDefinitionSchema } from "@tinyflow/schemas";
import { defaultMigrationsDir, runMigrations } from "../migrator.js";
import type { Job } from "../queries.js";
import { WORKER_ROLE, setRoleLogin } from "../roles.js";
import { TEST_ROLE_PASSWORD, createTestDatabase, type TestDatabase } from "../testing.js";

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const PHASE_1_MIGRATIONS = ["001_initial.sql", "002_sessions.sql", "003_step_durability.sql"];

const TRIGGER = "00000000-0000-4000-8000-000000000001";
const v1 = { schemaVersion: 1, label: "published v1" };
const v2 = { schemaVersion: 1, label: "published v2" };
const edited = { schemaVersion: 1, label: "edited after publishing" };

/**
 * Migration 004 changes tables that already hold data. The database here is
 * built the way Phase 1 left one: migrations 001–003, then rows written with
 * the columns that existed at that point, and only then migration 004.
 */
describe.skipIf(!url)("migration 004 on a database that holds Phase 1 data", () => {
	let t: TestDatabase;
	let phase1Dir: string;
	let applied: string[];

	// Workflows as Phase 1 could leave them.
	let published: string; // two versions, no draft row
	let drafted: string; // one version and a draft that was edited afterwards
	let blank: string; // neither a version nor a draft
	let queuedRun: string; // on version 2 of `published`, not yet picked up by a worker
	let finishedRun: string; // on version 1 of `drafted`

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await t.pool.query(sql, params)).rows[0] as T;
	const insertId = async (sql: string, params: unknown[]) => (await one<{ id: string }>(`${sql} RETURNING id`, params)).id;
	const draft = (workflowId: string) => one<{ definition_json: unknown; revision: number } | undefined>("SELECT * FROM workflow_drafts WHERE workflow_id = $1", [workflowId]);

	beforeAll(async () => {
		phase1Dir = await mkdtemp(join(tmpdir(), "tinyflow-phase1-"));
		for (const file of PHASE_1_MIGRATIONS) {
			await copyFile(join(defaultMigrationsDir(), file), join(phase1Dir, file));
		}
		t = await createTestDatabase(url as string, { migrationsDir: phase1Dir });

		const user = await insertId("INSERT INTO users (username, password_hash) VALUES ('phase1', 'not-a-real-hash')", []);
		const workflow = (name: string) => insertId("INSERT INTO workflows (owner_id, name) VALUES ($1, $2)", [user, name]);
		const version = (workflowId: string, number: number, definition: unknown) =>
			insertId("INSERT INTO workflow_versions (workflow_id, version, definition_json) VALUES ($1, $2, $3::jsonb)", [workflowId, number, JSON.stringify(definition)]);

		published = await workflow("published twice");
		await version(published, 1, v1);
		const publishedV2 = await version(published, 2, v2);

		drafted = await workflow("published, then edited");
		const draftedV1 = await version(drafted, 1, v1);
		await t.pool.query("INSERT INTO workflow_drafts (workflow_id, definition_json) VALUES ($1, $2::jsonb)", [drafted, JSON.stringify(edited)]);

		// Nothing in Phase 1 wrote a row without a creation time, but the columns allowed it.
		blank = await insertId("INSERT INTO workflows (owner_id, name, created_at) VALUES ($1, 'never saved', NULL)", [user]);

		queuedRun = await insertId("INSERT INTO runs (workflow_version_id, trigger_payload_json, status) VALUES ($1, '{\"n\": 1}'::jsonb, 'queued')", [publishedV2]);
		const step = await insertId("INSERT INTO step_executions (run_id, node_id, status, input_json) VALUES ($1, $2, 'pending', '{\"n\": 1}'::jsonb)", [queuedRun, TRIGGER]);
		await t.pool.query("INSERT INTO jobs (step_execution_id) VALUES ($1)", [step]);

		finishedRun = await insertId(
			"INSERT INTO runs (workflow_version_id, status, created_at, started_at, finished_at) VALUES ($1, 'succeeded', NULL, '2026-11-20T10:00:00Z', '2026-11-20T10:00:05Z')",
			[draftedV1],
		);

		applied = (await runMigrations(t.pool)).applied;

		// The worker's role came with migration 005 just now. createTestDatabase
		// looked for it before that, and on a new server found none to let log in.
		await setRoleLogin(t.pool, WORKER_ROLE, TEST_ROLE_PASSWORD);
	});

	afterAll(async () => {
		await t?.destroy();
		if (phase1Dir) await rm(phase1Dir, { recursive: true, force: true });
	});

	it("applies as the first pending migration, and the ones after it apply on top", () => {
		expect(applied[0]).toBe("004_http_api.sql");
		expect(applied).toEqual([...applied].sort());
		expect(applied).toContain("005_access_hardening.sql");
	});

	it("fills in the workflow of every existing run from its version", async () => {
		expect(await one("SELECT workflow_id FROM runs WHERE id = $1", [queuedRun])).toEqual({ workflow_id: published });
		expect(await one("SELECT workflow_id FROM runs WHERE id = $1", [finishedRun])).toEqual({ workflow_id: drafted });
	});

	it("leaves existing runs bound to their version, with no snapshot and no rerun link", async () => {
		const rows = (await t.pool.query("SELECT workflow_version_id, draft_snapshot_id, rerun_of_run_id FROM runs")).rows;

		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.workflow_version_id).toEqual(expect.any(String));
			expect(row).toMatchObject({ draft_snapshot_id: null, rerun_of_run_id: null });
		}
	});

	it("gives a workflow without a draft one that is a copy of its latest version", async () => {
		expect(await draft(published)).toMatchObject({ definition_json: v2, revision: 1 });
	});

	it("leaves an existing draft as it was, at revision 1", async () => {
		expect(await draft(drafted)).toMatchObject({ definition_json: edited, revision: 1 });
	});

	it("gives a workflow that was never published an empty draft that is a well-formed definition", async () => {
		const row = await draft(blank);

		expect(row).toMatchObject({ definition_json: { schemaVersion: 1, id: blank, version: 0, nodes: [], edges: [] }, revision: 1 });
		expect(WorkflowDefinitionSchema.safeParse(row?.definition_json).success).toBe(true);
	});

	it("leaves every workflow with exactly one draft", async () => {
		const missing = await one<{ n: number }>("SELECT count(*)::int AS n FROM workflows w WHERE NOT EXISTS (SELECT 1 FROM workflow_drafts d WHERE d.workflow_id = w.id)");
		expect(missing.n).toBe(0);
	});

	it("leaves existing workflows unarchived", async () => {
		const archived = await one<{ n: number }>("SELECT count(*)::int AS n FROM workflows WHERE archived_at IS NOT NULL");
		expect(archived.n).toBe(0);
	});

	it("dates a run and a workflow that had no creation time, so that they appear in paged lists", async () => {
		const run = await one<{ created_at: Date }>("SELECT created_at FROM runs WHERE id = $1", [finishedRun]);
		expect(run.created_at.toISOString()).toBe("2026-11-20T10:00:00.000Z");

		const workflow = await one<{ created_at: Date; updated_at: Date }>("SELECT created_at, updated_at FROM workflows WHERE id = $1", [blank]);
		expect(workflow.created_at).toEqual(workflow.updated_at);
	});

	it("lets a worker finish a run that was queued before the migration", async () => {
		const job = (await t.worker.db.claimJob("w1", 30)) as Job;
		const lease = { jobId: job.id, workerId: "w1", leaseToken: job.lease_token, stepExecutionId: job.step_execution_id };
		const attempt = await t.worker.db.beginAttempt(lease);

		const context = await t.worker.db.loadStepContext(job.step_execution_id);
		expect(context).toMatchObject({ runId: queuedRun, nodeId: TRIGGER, triggerPayload: { n: 1 }, definition: v2 });

		await t.worker.db.completeStep({ ...lease, attemptNo: attempt?.attemptNo as number, output: { n: 1 }, next: [], skippedNodeIds: [] });
		expect(await one("SELECT status FROM runs WHERE id = $1", [queuedRun])).toEqual({ status: "succeeded" });
	});
});
