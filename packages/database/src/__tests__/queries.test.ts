import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { FencingError, type Job, type Lease } from "../queries.js";
import { createTestDatabase, expireLease, seedRun, seedWorkflowVersion, type TestDatabase } from "../testing.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const NODE = {
	trigger: "00000000-0000-4000-8000-000000000001",
	a: "00000000-0000-4000-8000-000000000002",
	b: "00000000-0000-4000-8000-000000000003",
};
const definition = { schemaVersion: 1, nodes: [NODE.trigger, NODE.a, NODE.b] };

describe.skipIf(!url)("DatabaseClient job queue", () => {
	let t: TestDatabase;
	let versionId: string;
	let workflowId: string;

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		versionId = await seedWorkflowVersion(t.pool, definition);
		workflowId = await workflowOf(versionId);
	});

	afterAll(async () => {
		await t?.destroy();
	});

	beforeEach(async () => {
		await t.pool.query("TRUNCATE runs CASCADE");
	});

	const startRun = (payload: unknown = { n: 1 }) => seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: NODE.trigger, triggerPayload: payload });

	const leaseOf = (job: Job, workerId: string): Lease => ({
		jobId: job.id,
		workerId,
		leaseToken: job.lease_token,
		stepExecutionId: job.step_execution_id,
	});

	/** Claims the next job and starts an attempt on it. */
	async function begin(workerId = "w1"): Promise<{ lease: Lease; attemptNo: number }> {
		const job = await t.worker.db.claimJob(workerId, 30);
		if (!job) throw new Error("Expected a job to claim");
		const lease = leaseOf(job, workerId);
		const attempt = await t.worker.db.beginAttempt(lease);
		if (!attempt) throw new Error("Expected the attempt to start");
		return { lease, attemptNo: attempt.attemptNo };
	}

	/** Runs the trigger step to completion, fanning out to nodes a and b. */
	async function completeTrigger(next: string[] = [NODE.a, NODE.b]): Promise<void> {
		const { lease, attemptNo } = await begin();
		await t.worker.db.completeStep({ ...lease, attemptNo, output: { from: "trigger" }, next: next.map((nodeId) => ({ nodeId, input: { from: "trigger" } })), skippedNodeIds: [] });
	}

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await t.pool.query(sql, params)).rows[0] as T;
	const run = (runId: string) => one<{ status: string; started_at: Date | null; finished_at: Date | null }>("SELECT * FROM runs WHERE id = $1", [runId]);
	const step = (runId: string, nodeId: string) =>
		one<{ id: string; status: string; input_json: unknown; output_json: unknown } | undefined>("SELECT * FROM step_executions WHERE run_id = $1 AND node_id = $2", [runId, nodeId]);
	const attempts = async (stepExecutionId: string) =>
		(await t.pool.query("SELECT attempt_no, status, error, error_code, finished_at FROM step_attempts WHERE step_execution_id = $1 ORDER BY attempt_no", [stepExecutionId])).rows;
	const jobCount = async () => (await one<{ n: number }>("SELECT count(*)::int AS n FROM jobs")).n;
	const workflowOf = async (version: string) => (await one<{ workflow_id: string }>("SELECT workflow_id FROM workflow_versions WHERE id = $1", [version])).workflow_id;
	/** Stores the copy of a draft that a test run executes. */
	const snapshot = async (snapshotDefinition: unknown, workflow: string = workflowId) =>
		(await one<{ id: string }>("INSERT INTO draft_snapshots (workflow_id, owner_id, definition_json) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), $2::jsonb) RETURNING id", [workflow, JSON.stringify(snapshotDefinition)])).id;
	/** Inserts a run with the owner of its workflow, so that the only thing the database can refuse is what the test is about. */
	const insertRun = (columns: { workflow: string | null; version: string | null; snapshot: string | null }) =>
		one<{ id: string }>(
			"INSERT INTO runs (workflow_id, owner_id, workflow_version_id, draft_snapshot_id) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $4), $2, $3) RETURNING id",
			[columns.workflow, columns.version, columns.snapshot, columns.workflow ?? workflowId],
		);

	describe("seedRun", () => {
		it("creates a queued run, a pending trigger step, and one job, atomically", async () => {
			const { runId, stepExecutionId } = await startRun({ user: "ada" });

			expect(await run(runId)).toMatchObject({ status: "queued", started_at: null, finished_at: null });
			expect(await step(runId, NODE.trigger)).toMatchObject({ id: stepExecutionId, status: "pending", input_json: { user: "ada" } });
			expect(await jobCount()).toBe(1);
		});

		it("binds the run to the version and to the workflow the version belongs to", async () => {
			const { runId } = await startRun();

			expect(await run(runId)).toMatchObject({ workflow_id: workflowId, workflow_version_id: versionId, draft_snapshot_id: null, rerun_of_run_id: null });
		});

		it.each([
			["an array", [1, "two", null]],
			["a string", "plain"],
			["a number", 0],
			["false", false],
			["null", null],
		])("stores %s as the payload without changing it", async (_label, payload) => {
			const { runId, stepExecutionId } = await startRun(payload);

			expect((await step(runId, NODE.trigger))?.input_json).toEqual(payload);
			expect((await t.worker.db.loadStepContext(stepExecutionId)).triggerPayload).toEqual(payload);
		});

		it("creates nothing when the workflow version does not exist", async () => {
			await expect(seedRun(t.pool, { workflowVersionId: "00000000-0000-4000-8000-00000000dead", triggerNodeId: NODE.trigger, triggerPayload: {} })).rejects.toThrow(/not found/);
			expect(await jobCount()).toBe(0);
			expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM runs")).n).toBe(0);
		});
	});

	describe("claimJob", () => {
		it("leases the job to the worker and bumps the fencing token", async () => {
			const { stepExecutionId } = await startRun();
			const job = await t.worker.db.claimJob("w1", 30);

			expect(job).toMatchObject({ step_execution_id: stepExecutionId, claimed_by: "w1", lease_token: 1 });
			const seconds = ((job?.lease_expires_at as Date).getTime() - Date.now()) / 1000;
			expect(seconds).toBeGreaterThan(20);
			expect(seconds).toBeLessThan(40);
		});

		it("returns null when there is nothing to claim", async () => {
			expect(await t.worker.db.claimJob("w1", 30)).toBeNull();

			await startRun();
			await t.worker.db.claimJob("w1", 30);
			expect(await t.worker.db.claimJob("w2", 30)).toBeNull();
		});

		it("does not claim a job before it is available", async () => {
			await startRun();
			await t.pool.query("UPDATE jobs SET available_at = NOW() + INTERVAL '1 hour'");
			expect(await t.worker.db.claimJob("w1", 30)).toBeNull();
		});

		it("lets another worker take over once the lease has expired, with a higher token", async () => {
			await startRun();
			const first = await t.worker.db.claimJob("w1", 30);
			await expireLease(t.pool, (first as Job).id);

			const second = await t.worker.db.claimJob("w2", 30);
			expect(second).toMatchObject({ id: first?.id, claimed_by: "w2", lease_token: 2 });
		});

		it("gives each job to exactly one of many concurrent claimers", async () => {
			for (let i = 0; i < 5; i++) await startRun();

			const claimed = await Promise.all(Array.from({ length: 20 }, (_, i) => t.worker.db.claimJob(`w${i}`, 30)));
			const ids = claimed.filter((job): job is Job => job !== null).map((job) => job.id);

			expect(ids).toHaveLength(5);
			expect(new Set(ids).size).toBe(5);
		});
	});

	describe("beginAttempt", () => {
		it("records attempt 1 as running and marks the step and the run as running", async () => {
			const { runId, stepExecutionId } = await startRun();
			const { attemptNo } = await begin();

			expect(attemptNo).toBe(1);
			expect(await attempts(stepExecutionId)).toMatchObject([{ attempt_no: 1, status: "running", finished_at: null }]);
			expect((await step(runId, NODE.trigger))?.status).toBe("running");
			const current = await run(runId);
			expect(current.status).toBe("running");
			expect(current.started_at).toBeInstanceOf(Date);
		});

		it("rejects a worker that no longer holds the lease, and records nothing", async () => {
			const { stepExecutionId } = await startRun();
			const job = (await t.worker.db.claimJob("w1", 30)) as Job;
			await expireLease(t.pool, job.id);
			await t.worker.db.claimJob("w2", 30);

			await expect(t.worker.db.beginAttempt(leaseOf(job, "w1"))).rejects.toBeInstanceOf(FencingError);
			expect(await attempts(stepExecutionId)).toEqual([]);
		});

		it("marks the attempt of a crashed worker as abandoned and numbers the next one after it", async () => {
			const { stepExecutionId } = await startRun();
			const crashed = await begin("w1");
			await expireLease(t.pool, crashed.lease.jobId);

			const recovered = await begin("w2");

			expect(recovered.attemptNo).toBe(2);
			expect(await attempts(stepExecutionId)).toMatchObject([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED" },
				{ attempt_no: 2, status: "running", error_code: null },
			]);
			expect((await attempts(stepExecutionId))[0].finished_at).toBeInstanceOf(Date);
		});

		it("does not start work for a run that has already finished", async () => {
			const { runId } = await startRun();
			const job = (await t.worker.db.claimJob("w1", 30)) as Job;
			await t.pool.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [runId]);

			expect(await t.worker.db.beginAttempt(leaseOf(job, "w1"))).toBeNull();
			expect(await jobCount()).toBe(0);
			expect((await step(runId, NODE.trigger))?.status).toBe("skipped");
		});
	});

	describe("completeStep", () => {
		it("stores the output, finishes the attempt, and schedules the next steps in one transaction", async () => {
			const { runId, stepExecutionId } = await startRun();
			const { lease, attemptNo } = await begin();

			await t.worker.db.completeStep({ ...lease, attemptNo, output: { total: 5 }, next: [{ nodeId: NODE.a, input: { total: 5 } }], skippedNodeIds: [NODE.b] });

			expect(await step(runId, NODE.trigger)).toMatchObject({ status: "succeeded", output_json: { total: 5 } });
			expect(await attempts(stepExecutionId)).toMatchObject([{ attempt_no: 1, status: "succeeded" }]);
			expect(await step(runId, NODE.a)).toMatchObject({ status: "pending", input_json: { total: 5 } });
			expect((await step(runId, NODE.b))?.status).toBe("skipped");
			expect((await run(runId)).status).toBe("running");

			// The finished step's job is gone; the only job left is the one for node a.
			const next = await t.worker.db.claimJob("w1", 30);
			expect(next?.step_execution_id).toBe((await step(runId, NODE.a))?.id);
			expect(await jobCount()).toBe(1);
		});

		it("marks the run as succeeded when the last step finishes", async () => {
			const { runId } = await startRun();
			await completeTrigger([NODE.a]);
			expect((await run(runId)).status).toBe("running");

			const { lease, attemptNo } = await begin();
			await t.worker.db.completeStep({ ...lease, attemptNo, output: "done", next: [], skippedNodeIds: [] });

			const finished = await run(runId);
			expect(finished.status).toBe("succeeded");
			expect(finished.finished_at).toBeInstanceOf(Date);
			expect(await jobCount()).toBe(0);
		});

		it("keeps the run open while a sibling branch is still unfinished", async () => {
			const { runId } = await startRun();
			await completeTrigger([NODE.a, NODE.b]);

			const { lease, attemptNo } = await begin();
			await t.worker.db.completeStep({ ...lease, attemptNo, output: 1, next: [], skippedNodeIds: [] });

			expect((await run(runId)).status).toBe("running");
		});

		it("can record a step as skipped", async () => {
			const { runId } = await startRun();
			const { lease, attemptNo } = await begin();
			await t.worker.db.completeStep({ ...lease, attemptNo, status: "skipped", output: null, next: [], skippedNodeIds: [NODE.a] });

			expect((await step(runId, NODE.trigger))?.status).toBe("skipped");
			expect((await step(runId, NODE.a))?.status).toBe("skipped");
			expect((await run(runId)).status).toBe("succeeded");
		});

		it("rejects a stale worker and leaves everything as the current worker has it", async () => {
			const { runId, stepExecutionId } = await startRun();
			const stale = await begin("w1");
			await expireLease(t.pool, stale.lease.jobId);
			const current = await begin("w2");

			await expect(t.worker.db.completeStep({ ...stale.lease, attemptNo: stale.attemptNo, output: { from: "stale" }, next: [{ nodeId: NODE.a, input: 1 }], skippedNodeIds: [] })).rejects.toBeInstanceOf(
				FencingError,
			);

			expect(await step(runId, NODE.trigger)).toMatchObject({ status: "running", output_json: null });
			expect(await step(runId, NODE.a)).toBeUndefined();
			expect(await jobCount()).toBe(1);

			await t.worker.db.completeStep({ ...current.lease, attemptNo: current.attemptNo, output: { from: "current" }, next: [], skippedNodeIds: [] });
			expect(await step(runId, NODE.trigger)).toMatchObject({ status: "succeeded", output_json: { from: "current" } });
			expect(await attempts(stepExecutionId)).toMatchObject([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED" },
				{ attempt_no: 2, status: "succeeded" },
			]);
		});

		it("rejects a second completion of the same step", async () => {
			await startRun();
			const { lease, attemptNo } = await begin();
			const params = { ...lease, attemptNo, output: 1, next: [{ nodeId: NODE.a, input: 1 }], skippedNodeIds: [] };

			await t.worker.db.completeStep(params);
			await expect(t.worker.db.completeStep(params)).rejects.toBeInstanceOf(FencingError);
			expect(await jobCount()).toBe(1);
		});

		it("never creates a second step for the same node of a run", async () => {
			const { runId } = await startRun();
			const { lease, attemptNo } = await begin();
			const twice = [
				{ nodeId: NODE.a, input: 1 },
				{ nodeId: NODE.a, input: 2 },
			];
			await t.worker.db.completeStep({ ...lease, attemptNo, output: 1, next: twice, skippedNodeIds: [NODE.a] });

			const rows = await t.pool.query("SELECT status, input_json FROM step_executions WHERE run_id = $1 AND node_id = $2", [runId, NODE.a]);
			expect(rows.rows).toEqual([{ status: "pending", input_json: 1 }]);
			expect(await jobCount()).toBe(1);
		});

		it("records the result but schedules nothing once the run has failed", async () => {
			const { runId } = await startRun();
			const { lease, attemptNo } = await begin();
			await t.pool.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [runId]);

			await t.worker.db.completeStep({ ...lease, attemptNo, output: 1, next: [{ nodeId: NODE.a, input: 1 }], skippedNodeIds: [] });

			expect((await step(runId, NODE.trigger))?.status).toBe("succeeded");
			expect(await step(runId, NODE.a)).toBeUndefined();
			expect(await jobCount()).toBe(0);
			expect((await run(runId)).status).toBe("failed");
		});
	});

	describe("failStep", () => {
		it("schedules a retry: the job is released for later and the run stays open", async () => {
			const { runId, stepExecutionId } = await startRun();
			const { lease, attemptNo } = await begin();
			const retryAt = new Date(Date.now() + 60_000);

			await t.worker.db.failStep({ ...lease, attemptNo, error: "connection reset", errorCode: "UNKNOWN_ERROR", retryAt });

			expect(await attempts(stepExecutionId)).toMatchObject([{ attempt_no: 1, status: "failed_retryable", error: "connection reset", error_code: "UNKNOWN_ERROR" }]);
			expect((await step(runId, NODE.trigger))?.status).toBe("failed_retryable");
			expect((await run(runId)).status).toBe("running");

			const job = await one<Job>("SELECT * FROM jobs");
			expect(job).toMatchObject({ claimed_by: null, lease_expires_at: null });
			expect(job.available_at.getTime()).toBe(retryAt.getTime());
			expect(await t.worker.db.claimJob("w2", 30)).toBeNull();
		});

		it("numbers the retry as the next attempt", async () => {
			const { stepExecutionId } = await startRun();
			const first = await begin();
			await t.worker.db.failStep({ ...first.lease, attemptNo: first.attemptNo, error: "flaky", errorCode: "UNKNOWN_ERROR", retryAt: new Date() });

			const second = await begin();
			expect(second.attemptNo).toBe(2);
			expect(second.lease.leaseToken).toBe(2);
			expect(await attempts(stepExecutionId)).toMatchObject([
				{ attempt_no: 1, status: "failed_retryable" },
				{ attempt_no: 2, status: "running" },
			]);
		});

		it("fails the run on a terminal failure and settles the steps that will never run", async () => {
			const { runId } = await startRun();
			await completeTrigger([NODE.a, NODE.b]);

			const { lease, attemptNo } = await begin();
			const failedStep = await one<{ node_id: string }>("SELECT node_id FROM step_executions WHERE id = $1", [lease.stepExecutionId]);
			const sibling = failedStep.node_id === NODE.a ? NODE.b : NODE.a;

			await t.worker.db.failStep({ ...lease, attemptNo, error: "bad config", errorCode: "NODE_CONFIG_INVALID" });

			expect((await step(runId, failedStep.node_id))?.status).toBe("failed_terminal");
			expect((await step(runId, sibling))?.status).toBe("skipped");
			expect(await jobCount()).toBe(0);
			const failed = await run(runId);
			expect(failed.status).toBe("failed");
			expect(failed.finished_at).toBeInstanceOf(Date);
		});

		it("leaves a sibling that another worker is on alone; that worker is told to stop when it begins", async () => {
			const { runId } = await startRun();
			await completeTrigger([NODE.a, NODE.b]);

			const failing = await begin("w1");
			const siblingJob = (await t.worker.db.claimJob("w2", 30)) as Job;
			await t.worker.db.failStep({ ...failing.lease, attemptNo: failing.attemptNo, error: "boom", errorCode: "NODE_INPUT_INVALID" });

			expect(await jobCount()).toBe(1);
			expect(await t.worker.db.beginAttempt(leaseOf(siblingJob, "w2"))).toBeNull();
			expect(await jobCount()).toBe(0);
			const statuses = (await t.pool.query("SELECT status FROM step_executions WHERE run_id = $1 AND node_id IN ($2, $3) ORDER BY status", [runId, NODE.a, NODE.b])).rows;
			expect(statuses).toEqual([{ status: "failed_terminal" }, { status: "skipped" }]);
		});

		it("gives up on a sibling that was waiting for a retry", async () => {
			const { runId } = await startRun();
			await completeTrigger([NODE.a, NODE.b]);

			const first = await begin("w1");
			await t.worker.db.failStep({ ...first.lease, attemptNo: first.attemptNo, error: "flaky", errorCode: "UNKNOWN_ERROR", retryAt: new Date(Date.now() + 60_000) });
			const second = await begin("w1");
			await t.worker.db.failStep({ ...second.lease, attemptNo: second.attemptNo, error: "bad", errorCode: "NODE_INPUT_INVALID" });

			const statuses = (await t.pool.query("SELECT status FROM step_executions WHERE run_id = $1 AND node_id IN ($2, $3)", [runId, NODE.a, NODE.b])).rows;
			expect(statuses).toEqual([{ status: "failed_terminal" }, { status: "failed_terminal" }]);
			expect(await jobCount()).toBe(0);
			expect((await run(runId)).status).toBe("failed");
		});

		it("truncates an error that is longer than the column", async () => {
			const { stepExecutionId } = await startRun();
			const { lease, attemptNo } = await begin();
			await t.worker.db.failStep({ ...lease, attemptNo, error: "x".repeat(5000), errorCode: "UNKNOWN_ERROR" });

			expect((await attempts(stepExecutionId))[0].error).toHaveLength(1000);
		});

		it("rejects a stale worker and changes nothing", async () => {
			const { runId, stepExecutionId } = await startRun();
			const stale = await begin("w1");
			await expireLease(t.pool, stale.lease.jobId);
			await begin("w2");

			await expect(t.worker.db.failStep({ ...stale.lease, attemptNo: stale.attemptNo, error: "late", errorCode: "UNKNOWN_ERROR" })).rejects.toBeInstanceOf(FencingError);

			expect((await run(runId)).status).toBe("running");
			expect((await step(runId, NODE.trigger))?.status).toBe("running");
			expect((await attempts(stepExecutionId)).map((attempt) => attempt.status)).toEqual(["failed_retryable", "running"]);
		});
	});

	describe("loadStepContext", () => {
		it("returns the step, the trigger payload, the definition, and the outputs of succeeded steps", async () => {
			const { runId } = await startRun({ user: "ada" });
			await completeTrigger([NODE.a, NODE.b]);
			const stepA = await step(runId, NODE.a);

			const context = await t.worker.db.loadStepContext(stepA?.id as string);

			expect(context).toEqual({
				stepExecutionId: stepA?.id,
				runId,
				nodeId: NODE.a,
				input: { from: "trigger" },
				triggerPayload: { user: "ada" },
				definition,
				outputs: [{ nodeId: NODE.trigger, output: { from: "trigger" } }],
			});
		});

		it("reads the definition of a test run from its draft snapshot", async () => {
			const snapshotDefinition = { schemaVersion: 1, nodes: [NODE.trigger], note: "draft as it was when the test run started" };
			const testRun = await insertRun({ workflow: workflowId, version: null, snapshot: await snapshot(snapshotDefinition) });
			const trigger = await one<{ id: string }>("INSERT INTO step_executions (run_id, owner_id, node_id, input_json) VALUES ($1, (SELECT owner_id FROM runs WHERE id = $1), $2, '{\"n\": 1}'::jsonb) RETURNING id", [testRun.id, NODE.trigger]);

			const context = await t.worker.db.loadStepContext(trigger.id);

			expect(context).toMatchObject({ runId: testRun.id, nodeId: NODE.trigger, input: { n: 1 }, definition: snapshotDefinition, outputs: [] });
		});

		it("fails for a step that does not exist", async () => {
			await expect(t.worker.db.loadStepContext("00000000-0000-4000-8000-00000000dead")).rejects.toThrow(/not found/);
		});
	});

	describe("schema guarantees (migration 003)", () => {
		it("refuses a second step for the same node of a run", async () => {
			const { runId } = await startRun();
			await expect(t.pool.query("INSERT INTO step_executions (run_id, owner_id, node_id) VALUES ($1, (SELECT owner_id FROM runs WHERE id = $1), $2)", [runId, NODE.trigger])).rejects.toThrow(/duplicate key/);
		});

		it("refuses a second job for the same step", async () => {
			const { stepExecutionId } = await startRun();
			await expect(t.pool.query("INSERT INTO jobs (step_execution_id, owner_id) VALUES ($1, (SELECT owner_id FROM step_executions WHERE id = $1))", [stepExecutionId])).rejects.toThrow(/duplicate key/);
		});

		it("refuses two attempts with the same number", async () => {
			const { stepExecutionId } = await startRun();
			await begin();
			await expect(t.pool.query("INSERT INTO step_attempts (step_execution_id, owner_id, attempt_no) VALUES ($1, (SELECT owner_id FROM step_executions WHERE id = $1), 1)", [stepExecutionId])).rejects.toThrow(/duplicate key/);
		});
	});

	describe("schema guarantees (migration 004)", () => {
		let otherVersionId: string;
		let otherWorkflowId: string;

		beforeAll(async () => {
			otherVersionId = await seedWorkflowVersion(t.pool, definition);
			otherWorkflowId = await workflowOf(otherVersionId);
		});

		it("accepts a run on a version and a run on a draft snapshot", async () => {
			await expect(insertRun({ workflow: workflowId, version: versionId, snapshot: null })).resolves.toMatchObject({ id: expect.any(String) });
			await expect(insertRun({ workflow: workflowId, version: null, snapshot: await snapshot(definition) })).resolves.toMatchObject({ id: expect.any(String) });
		});

		it("refuses a run that has both a version and a draft snapshot", async () => {
			await expect(insertRun({ workflow: workflowId, version: versionId, snapshot: await snapshot(definition) })).rejects.toThrow(/runs_version_xor_snapshot/);
		});

		it("refuses a run that has neither a version nor a draft snapshot", async () => {
			await expect(insertRun({ workflow: workflowId, version: null, snapshot: null })).rejects.toThrow(/runs_version_xor_snapshot/);
		});

		it("refuses a run without a workflow", async () => {
			await expect(insertRun({ workflow: null, version: versionId, snapshot: null })).rejects.toThrow(/null value in column "workflow_id"/);
		});

		it("refuses a run whose workflow is not the one its version belongs to", async () => {
			await expect(insertRun({ workflow: otherWorkflowId, version: versionId, snapshot: null })).rejects.toThrow(/runs_version_same_workflow/);
		});

		it("refuses a run whose workflow is not the one its draft snapshot belongs to", async () => {
			await expect(insertRun({ workflow: otherWorkflowId, version: null, snapshot: await snapshot(definition) })).rejects.toThrow(/runs_snapshot_same_workflow/);
		});

		it("links a rerun to the run it repeats, and drops the link when that run is deleted", async () => {
			const original = await insertRun({ workflow: workflowId, version: versionId, snapshot: null });
			const rerun = await insertRun({ workflow: workflowId, version: versionId, snapshot: null });
			await t.pool.query("UPDATE runs SET rerun_of_run_id = $2 WHERE id = $1", [rerun.id, original.id]);

			await t.pool.query("DELETE FROM runs WHERE id = $1", [original.id]);

			expect(await run(rerun.id)).toMatchObject({ rerun_of_run_id: null });
		});

		it("refuses a workflow or a run without a creation time, since lists are paged by it", async () => {
			await expect(t.pool.query("INSERT INTO workflows (owner_id, name, created_at) SELECT owner_id, 'undated', NULL FROM workflows WHERE id = $1", [workflowId])).rejects.toThrow(
				/null value in column "created_at"/,
			);
			await expect(t.pool.query("INSERT INTO runs (workflow_id, owner_id, workflow_version_id, created_at) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), $2, NULL)", [workflowId, versionId])).rejects.toThrow(
				/null value in column "created_at"/,
			);
		});

		it("starts a draft at revision 1", async () => {
			expect(await one("SELECT revision, definition_json FROM workflow_drafts WHERE workflow_id = $1", [workflowId])).toEqual({ revision: 1, definition_json: definition });
		});
	});
});
