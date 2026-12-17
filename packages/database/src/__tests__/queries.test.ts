import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { FencingError, type BegunAttempt, type Job, type Lease } from "../queries.js";
import { createTestDatabase, expireLease, seedRun, seedWorkflowVersion, type TestDatabase } from "../testing.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const NODE = {
	trigger: "00000000-0000-4000-8000-000000000001",
	a: "00000000-0000-4000-8000-000000000002",
	b: "00000000-0000-4000-8000-000000000003",
	c: "00000000-0000-4000-8000-000000000004",
};
const definition = { schemaVersion: 1, nodes: [NODE.trigger, NODE.a, NODE.b] };

const DAY_MS = 24 * 60 * 60 * 1000;
/** The life the worker gives a run unless it is told another (decision F19). */
const THIRTY_DAYS_MS = 30 * DAY_MS;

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
	async function begin(workerId = "w1", options: { runLifetimeMs?: number } = {}): Promise<BegunAttempt & { lease: Lease }> {
		const job = await t.worker.db.claimJob(workerId, 30);
		if (!job) throw new Error("Expected a job to claim");
		const lease = leaseOf(job, workerId);
		const attempt = await t.worker.db.beginAttempt(lease, options);
		if (!attempt) throw new Error("Expected the attempt to start");
		return { lease, ...attempt };
	}

	/** Fails the attempt with an error its policy retries, after the delay. */
	const failForNow = (held: { lease: Lease; attemptNo: number }, retryDelayMs: number, runLifetimeMs?: number) =>
		t.worker.db.failStep({ ...held.lease, attemptNo: held.attemptNo, error: "connection reset", errorCode: "HTTP_503", errorCategory: "server_error", retryDelayMs, runLifetimeMs });

	/** Fails the attempt with an error that is not retried. */
	const failForGood = (held: { lease: Lease; attemptNo: number }) =>
		t.worker.db.failStep({ ...held.lease, attemptNo: held.attemptNo, error: "bad input", errorCode: "NODE_INPUT_INVALID", errorCategory: "validation" });

	/** Makes every retry that is waiting due, as the passing of time would. */
	const makeDue = () => t.pool.query("UPDATE jobs SET available_at = NOW() WHERE available_at > NOW()");

	/** Runs the trigger step to completion, fanning out to nodes a and b. */
	async function completeTrigger(next: string[] = [NODE.a, NODE.b]): Promise<void> {
		const { lease, attemptNo } = await begin();
		await t.worker.db.completeStep({ ...lease, attemptNo, output: { from: "trigger" }, next: next.map((nodeId) => ({ nodeId, input: { from: "trigger" } })), skippedNodeIds: [] });
	}

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await t.pool.query(sql, params)).rows[0] as T;
	const run = (runId: string) => one<{ status: string; started_at: Date | null; finished_at: Date | null }>("SELECT * FROM runs WHERE id = $1", [runId]);
	const step = (runId: string, nodeId: string) =>
		one<{ id: string; status: string; input_json: unknown; output_json: unknown; resume_at: Date | null; updated_at: Date } | undefined>("SELECT * FROM step_executions WHERE run_id = $1 AND node_id = $2", [runId, nodeId]);
	const attempts = async (stepExecutionId: string) =>
		(await t.pool.query("SELECT attempt_no, status, error, error_code, error_category, finished_at, retry_at FROM step_attempts WHERE step_execution_id = $1 ORDER BY attempt_no", [stepExecutionId])).rows;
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
			const job = (await t.worker.db.claimJob("w1", 30)) as Job;

			expect(await t.worker.db.beginAttempt(leaseOf(job, "w1"))).toEqual({ attemptNo: 1, abandonedAttempts: 0, attemptsBeforeRetry: 0, runExpired: false, resume: null });
			expect(await attempts(stepExecutionId)).toMatchObject([{ attempt_no: 1, status: "running", finished_at: null, error_category: null, retry_at: null }]);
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

			expect(recovered).toMatchObject({ attemptNo: 2, abandonedAttempts: 1 });
			expect(await attempts(stepExecutionId)).toMatchObject([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned", retry_at: null },
				{ attempt_no: 2, status: "running", error_code: null, error_category: null },
			]);
			expect((await attempts(stepExecutionId))[0].finished_at).toBeInstanceOf(Date);
		});

		it("counts the attempts that were lost with their worker apart from the ones that failed (decision F18)", async () => {
			await startRun();
			await failForNow(await begin("w1"), 0);
			expect(await begin("w1")).toMatchObject({ attemptNo: 2, abandonedAttempts: 0 });

			await t.pool.query("UPDATE jobs SET lease_expires_at = NOW() - INTERVAL '1 second'");
			const third = await begin("w2");
			expect(third).toMatchObject({ attemptNo: 3, abandonedAttempts: 1 });

			await failForNow(third, 0);
			expect(await begin("w2")).toMatchObject({ attemptNo: 4, abandonedAttempts: 1 });

			await t.pool.query("UPDATE jobs SET lease_expires_at = NOW() - INTERVAL '1 second'");
			expect(await begin("w3")).toMatchObject({ attemptNo: 5, abandonedAttempts: 2 });
		});

		it("does not start work for a run that has already finished", async () => {
			const { runId } = await startRun();
			const job = (await t.worker.db.claimJob("w1", 30)) as Job;
			await t.pool.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [runId]);

			expect(await t.worker.db.beginAttempt(leaseOf(job, "w1"))).toBeNull();
			expect(await jobCount()).toBe(0);
			expect((await step(runId, NODE.trigger))?.status).toBe("skipped");
		});

		it("takes a job that is gone with its run for a lost lease", async () => {
			const { runId } = await startRun();
			const job = (await t.worker.db.claimJob("w1", 30)) as Job;
			await t.pool.query("DELETE FROM runs WHERE id = $1", [runId]);

			await expect(t.worker.db.beginAttempt(leaseOf(job, "w1"))).rejects.toMatchObject({ code: "FENCING_VIOLATION", message: expect.stringContaining("no longer exists") });
		});
	});

	describe("renewLease (decision F20)", () => {
		/** How many seconds of its lease the job has left, on the database's clock. */
		const secondsLeft = async (jobId: string): Promise<number> =>
			(await one<{ left: number }>("SELECT EXTRACT(EPOCH FROM lease_expires_at - NOW())::float8 AS left FROM jobs WHERE id = $1", [jobId])).left;
		const jobRow = (jobId: string) => one<{ claimed_by: string | null; lease_token: number; available_at: Date } | undefined>("SELECT * FROM jobs WHERE id = $1", [jobId]);
		const ownerOf = async (runId: string) => (await one<{ owner_id: string }>("SELECT owner_id FROM runs WHERE id = $1", [runId])).owner_id;

		it("extends the lease from now on the database's clock, and leaves the worker and the token as they are", async () => {
			await startRun();
			const { lease } = await begin("w1");
			await t.pool.query("UPDATE jobs SET lease_expires_at = NOW() + INTERVAL '1 second' WHERE id = $1", [lease.jobId]);
			const before = await jobRow(lease.jobId);

			expect(await t.worker.db.renewLease(lease, 30)).toEqual({ cancelRequested: false });

			const left = await secondsLeft(lease.jobId);
			expect(left).toBeGreaterThan(29);
			expect(left).toBeLessThanOrEqual(30);
			expect(await jobRow(lease.jobId)).toMatchObject({ claimed_by: "w1", lease_token: lease.leaseToken, available_at: before?.available_at });
		});

		it("counts from now, not from the end of the lease it had: renewing twice adds nothing", async () => {
			await startRun();
			const { lease } = await begin("w1");

			await t.worker.db.renewLease(lease, 30);
			await t.worker.db.renewLease(lease, 30);

			expect(await secondsLeft(lease.jobId)).toBeLessThanOrEqual(30);
		});

		it("takes the length of the lease it is given, parts of a second too", async () => {
			await startRun();
			const { lease } = await begin("w1");

			expect(await t.worker.db.renewLease(lease, 0.5)).toEqual({ cancelRequested: false });

			const left = await secondsLeft(lease.jobId);
			expect(left).toBeGreaterThan(0);
			expect(left).toBeLessThanOrEqual(0.5);
		});

		it("keeps the job from other workers for as long as it is renewed", async () => {
			await startRun();
			const { lease } = await begin("w1");
			await t.pool.query("UPDATE jobs SET lease_expires_at = NOW() + INTERVAL '10 milliseconds' WHERE id = $1", [lease.jobId]);

			await t.worker.db.renewLease(lease, 30);
			await new Promise((resolve) => setTimeout(resolve, 30));

			expect(await t.worker.db.claimJob("w2", 30)).toBeNull();
		});

		it("answers null once another worker has taken the job, and leaves that worker's lease alone", async () => {
			await startRun();
			const { lease } = await begin("w1");
			await expireLease(t.pool, lease.jobId);
			const taken = (await t.worker.db.claimJob("w2", 30)) as Job;
			await t.pool.query("UPDATE jobs SET lease_expires_at = NOW() + INTERVAL '5 seconds' WHERE id = $1", [lease.jobId]);

			expect(await t.worker.db.renewLease(lease, 30)).toBeNull();

			expect(await jobRow(lease.jobId)).toMatchObject({ claimed_by: "w2", lease_token: taken.lease_token });
			expect(await secondsLeft(lease.jobId)).toBeLessThanOrEqual(5);
		});

		it.each([
			["another worker", (lease: Lease): Lease => ({ ...lease, workerId: "w2" })],
			["another token", (lease: Lease): Lease => ({ ...lease, leaseToken: lease.leaseToken + 1 })],
		])("answers null for a lease with %s", async (_name, change) => {
			await startRun();
			const { lease } = await begin("w1");
			await t.pool.query("UPDATE jobs SET lease_expires_at = NOW() + INTERVAL '5 seconds' WHERE id = $1", [lease.jobId]);

			expect(await t.worker.db.renewLease(change(lease), 30)).toBeNull();
			expect(await secondsLeft(lease.jobId)).toBeLessThanOrEqual(5);
		});

		it("answers null for a job that is gone: its step was finished", async () => {
			await startRun();
			const { lease, attemptNo } = await begin("w1");
			await t.worker.db.completeStep({ ...lease, attemptNo, output: null, next: [], skippedNodeIds: [] });

			expect(await t.worker.db.renewLease(lease, 30)).toBeNull();
		});

		it("renews a lease that has ended and that nobody else took: the token decides, as for a result", async () => {
			await startRun();
			const { lease } = await begin("w1");
			await expireLease(t.pool, lease.jobId);

			expect(await t.worker.db.renewLease(lease, 30)).toEqual({ cancelRequested: false });
			expect(await t.worker.db.claimJob("w2", 30)).toBeNull();
		});

		it("says that a cancel was requested for the run, and renews the lease all the same", async () => {
			const { runId } = await startRun();
			const { lease } = await begin("w1");
			expect(await t.worker.db.renewLease(lease, 30)).toEqual({ cancelRequested: false });

			expect((await t.api.db.cancelRun(await ownerOf(runId), runId)).status).toBe("accepted");
			await t.pool.query("UPDATE jobs SET lease_expires_at = NOW() + INTERVAL '1 second' WHERE id = $1", [lease.jobId]);

			// Said for as long as the worker asks: until its result closes the step.
			expect(await t.worker.db.renewLease(lease, 30)).toEqual({ cancelRequested: true });
			expect(await t.worker.db.renewLease(lease, 30)).toEqual({ cancelRequested: true });
			expect(await secondsLeft(lease.jobId)).toBeGreaterThan(29);
		});

		it("says nothing of a cancel for a run that failed while the step was executing", async () => {
			const { runId } = await startRun();
			const { lease } = await begin("w1");
			await t.pool.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [runId]);

			expect(await t.worker.db.renewLease(lease, 30)).toEqual({ cancelRequested: false });
		});

		it("writes nothing but the end of the lease", async () => {
			const { runId, stepExecutionId } = await startRun();
			const { lease } = await begin("w1");
			const before = { run: await run(runId), step: await step(runId, NODE.trigger), attempts: await attempts(stepExecutionId) };

			await t.worker.db.renewLease(lease, 30);

			expect({ run: await run(runId), step: await step(runId, NODE.trigger), attempts: await attempts(stepExecutionId) }).toEqual(before);
		});

		it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("refuses a lease of %s seconds, and changes nothing", async (leaseSeconds) => {
			await startRun();
			const { lease } = await begin("w1");
			await t.pool.query("UPDATE jobs SET lease_expires_at = NOW() + INTERVAL '5 seconds' WHERE id = $1", [lease.jobId]);

			await expect(t.worker.db.renewLease(lease, leaseSeconds)).rejects.toThrow(/leaseSeconds/);
			expect(await secondsLeft(lease.jobId)).toBeLessThanOrEqual(5);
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

		// Decision F54: the plan is recorded all the same, as rows born closed, so that a retry of the run can revive them.
		it("records the result and its plan as closed rows once the run has failed, and schedules nothing", async () => {
			const { runId } = await startRun();
			const { lease, attemptNo } = await begin();
			await t.pool.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [runId]);

			await t.worker.db.completeStep({ ...lease, attemptNo, output: 1, next: [{ nodeId: NODE.a, input: 1 }], skippedNodeIds: [] });

			expect((await step(runId, NODE.trigger))?.status).toBe("succeeded");
			expect(await step(runId, NODE.a)).toMatchObject({ status: "skipped", closed_from: "pending", input_json: 1 });
			expect(await jobCount()).toBe(0);
			expect((await run(runId)).status).toBe("failed");
		});
	});

	describe("failStep", () => {
		it("schedules a retry: the attempt keeps its category, and the job is released until the time of the retry", async () => {
			const { runId, stepExecutionId } = await startRun();
			const { lease, attemptNo } = await begin();

			const result = await t.worker.db.failStep({ ...lease, attemptNo, error: "connection reset", errorCode: "HTTP_503", errorCategory: "server_error", retryDelayMs: 60_000 });

			const [attempt] = await attempts(stepExecutionId);
			expect(attempt).toMatchObject({ attempt_no: 1, status: "failed_retryable", error: "connection reset", error_code: "HTTP_503", error_category: "server_error" });
			expect(result).toEqual({ retryAt: attempt.retry_at });
			expect((await step(runId, NODE.trigger))?.status).toBe("failed_retryable");

			const job = await one<Job>("SELECT * FROM jobs");
			expect(job).toMatchObject({ claimed_by: null, lease_expires_at: null });
			expect(await t.worker.db.claimJob("w2", 30)).toBeNull();
		});

		it("sets the time of the retry itself: the end of the attempt on its own clock, and the delay (decision F19)", async () => {
			const { stepExecutionId } = await startRun();
			const before = await one<{ now: Date }>("SELECT clock_timestamp() AS now");

			await failForNow(await begin(), 60_000);

			// Compared in the database, to the microsecond: the worker handed over a delay and no time.
			const times = await one<{ exact: boolean; same: boolean; finished_at: Date; retry_at: Date }>(
				`
				SELECT a.retry_at - a.finished_at = INTERVAL '60 seconds' AS exact, j.available_at = a.retry_at AS same, a.finished_at, a.retry_at
				FROM step_attempts a JOIN jobs j ON j.step_execution_id = a.step_execution_id
				WHERE a.step_execution_id = $1
				`,
				[stepExecutionId],
			);
			const after = await one<{ now: Date }>("SELECT clock_timestamp() AS now");
			expect(times).toMatchObject({ exact: true, same: true });
			expect(times.finished_at.getTime()).toBeGreaterThanOrEqual(before.now.getTime());
			expect(times.finished_at.getTime()).toBeLessThanOrEqual(after.now.getTime());
			expect(times.retry_at.getTime() - times.finished_at.getTime()).toBe(60_000);
		});

		it("keeps a part of a millisecond of a delay", async () => {
			const { stepExecutionId } = await startRun();

			await failForNow(await begin(), 1500.5);

			expect(await one("SELECT retry_at - finished_at = INTERVAL '1.5005 seconds' AS exact FROM step_attempts WHERE step_execution_id = $1", [stepExecutionId])).toEqual({ exact: true });
		});

		it("releases the job at once for a delay of nothing", async () => {
			const { runId, stepExecutionId } = await startRun();

			const result = await failForNow(await begin(), 0);

			const [attempt] = await attempts(stepExecutionId);
			expect(attempt).toMatchObject({ status: "failed_retryable", retry_at: attempt.finished_at });
			expect(result).toEqual({ retryAt: attempt.finished_at });
			expect((await run(runId)).status).toBe("running");
			expect(await t.worker.db.claimJob("w2", 30)).toMatchObject({ step_execution_id: stepExecutionId, lease_token: 2 });
		});

		it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("refuses a delay of %s, and changes nothing", async (retryDelayMs) => {
			const { runId, stepExecutionId } = await startRun();

			await expect(failForNow(await begin(), retryDelayMs)).rejects.toBeInstanceOf(RangeError);

			expect(await attempts(stepExecutionId)).toMatchObject([{ status: "running", error_category: null }]);
			expect((await run(runId)).status).toBe("running");
			expect(await one<Job>("SELECT * FROM jobs")).toMatchObject({ claimed_by: "w1" });
		});

		it("numbers the retry as the next attempt", async () => {
			const { stepExecutionId } = await startRun();
			await failForNow(await begin(), 0);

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

			const result = await t.worker.db.failStep({ ...lease, attemptNo, error: "bad config", errorCode: "NODE_CONFIG_INVALID", errorCategory: "configuration" });

			expect(result).toEqual({ retryAt: null });
			expect(await attempts(lease.stepExecutionId)).toMatchObject([
				{ attempt_no: 1, status: "failed_terminal", error: "bad config", error_code: "NODE_CONFIG_INVALID", error_category: "configuration", retry_at: null },
			]);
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
			await failForGood(failing);

			expect(await jobCount()).toBe(1);
			expect(await t.worker.db.beginAttempt(leaseOf(siblingJob, "w2"))).toBeNull();
			expect(await jobCount()).toBe(0);
			const statuses = (await t.pool.query("SELECT status FROM step_executions WHERE run_id = $1 AND node_id IN ($2, $3) ORDER BY status", [runId, NODE.a, NODE.b])).rows;
			expect(statuses).toEqual([{ status: "failed_terminal" }, { status: "skipped" }]);
		});

		it("gives up on a sibling that was waiting for a retry", async () => {
			const { runId } = await startRun();
			await completeTrigger([NODE.a, NODE.b]);

			await failForNow(await begin("w1"), 60_000);
			await failForGood(await begin("w1"));

			const statuses = (await t.pool.query("SELECT status FROM step_executions WHERE run_id = $1 AND node_id IN ($2, $3)", [runId, NODE.a, NODE.b])).rows;
			expect(statuses).toEqual([{ status: "failed_terminal" }, { status: "failed_terminal" }]);
			expect(await jobCount()).toBe(0);
			expect((await run(runId)).status).toBe("failed");
		});

		it("truncates an error that is longer than the column", async () => {
			const { stepExecutionId } = await startRun();
			const { lease, attemptNo } = await begin();
			await t.worker.db.failStep({ ...lease, attemptNo, error: "x".repeat(5000), errorCode: "UNKNOWN_ERROR", errorCategory: "unknown" });

			expect((await attempts(stepExecutionId))[0].error).toHaveLength(1000);
		});

		it("rejects a stale worker and changes nothing", async () => {
			const { runId, stepExecutionId } = await startRun();
			const stale = await begin("w1");
			await expireLease(t.pool, stale.lease.jobId);
			await begin("w2");

			await expect(failForGood(stale)).rejects.toBeInstanceOf(FencingError);
			await expect(failForNow(stale, 60_000)).rejects.toBeInstanceOf(FencingError);

			expect((await run(runId)).status).toBe("running");
			expect((await step(runId, NODE.trigger))?.status).toBe("running");
			expect((await attempts(stepExecutionId)).map((attempt) => attempt.status)).toEqual(["failed_retryable", "running"]);
		});
	});

	describe("a run that waits (decision F16)", () => {
		it("waits when its only unfinished step is to be tried again later", async () => {
			const { runId } = await startRun();

			await failForNow(await begin(), 60_000);

			expect(await run(runId)).toMatchObject({ status: "waiting", finished_at: null });
		});

		it("is running again when a worker begins the next attempt, and keeps the time it first started", async () => {
			const { runId } = await startRun();
			await failForNow(await begin(), 60_000);
			const { started_at: startedAt } = await run(runId);
			await makeDue();

			// A retry that is due and not taken yet does not change the run: nothing wrote to it.
			expect((await run(runId)).status).toBe("waiting");
			await begin("w2");

			expect(await run(runId)).toEqual(expect.objectContaining({ status: "running", started_at: startedAt }));
		});

		it("stays running while another step is running, and waits once that step is done", async () => {
			const { runId } = await startRun();
			await completeTrigger([NODE.a, NODE.b]);
			const first = await begin("w1");
			const second = await begin("w2");

			await failForNow(first, 60_000);

			expect((await run(runId)).status).toBe("running");

			// Nothing follows the other step, so only the retry is left.
			await t.worker.db.completeStep({ ...second.lease, attemptNo: second.attemptNo, output: 1, next: [], skippedNodeIds: [] });
			expect(await run(runId)).toMatchObject({ status: "waiting", finished_at: null });
		});

		it("stays running while another step is due and not taken yet", async () => {
			const { runId } = await startRun();
			await completeTrigger([NODE.a, NODE.b]);

			await failForNow(await begin("w1"), 60_000);

			expect((await run(runId)).status).toBe("running");
		});

		it("stays running when the step that completes next to a waiting retry schedules another step", async () => {
			const { runId } = await startRun();
			await completeTrigger([NODE.a, NODE.b]);
			const first = await begin("w1");
			const second = await begin("w2");
			await failForNow(first, 60_000);

			await t.worker.db.completeStep({ ...second.lease, attemptNo: second.attemptNo, output: 1, next: [{ nodeId: NODE.c, input: 1 }], skippedNodeIds: [] });

			expect((await run(runId)).status).toBe("running");
		});

		it("waits again when the next attempt fails and is to be tried again later", async () => {
			const { runId } = await startRun();
			await failForNow(await begin(), 60_000);
			await makeDue();

			await failForNow(await begin(), 120_000);

			expect((await run(runId)).status).toBe("waiting");
		});

		it("fails when the next attempt fails for good", async () => {
			const { runId } = await startRun();
			await failForNow(await begin(), 60_000);
			await makeDue();

			await failForGood(await begin());

			expect(await run(runId)).toMatchObject({ status: "failed", finished_at: expect.any(Date) });
			expect(await jobCount()).toBe(0);
		});

		it("succeeds when the next attempt is the last thing it had to do", async () => {
			const { runId } = await startRun();
			await failForNow(await begin(), 60_000);
			await makeDue();

			const { lease, attemptNo } = await begin();
			await t.worker.db.completeStep({ ...lease, attemptNo, output: "done", next: [], skippedNodeIds: [] });

			expect(await run(runId)).toMatchObject({ status: "succeeded", finished_at: expect.any(Date) });
		});

		it("schedules no retry for a run that is over", async () => {
			const { runId } = await startRun();
			const held = await begin();
			await t.pool.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [runId]);

			expect(await failForNow(held, 60_000)).toEqual({ retryAt: null });

			expect((await run(runId)).status).toBe("failed");
			expect((await step(runId, NODE.trigger))?.status).toBe("failed_terminal");
			expect(await attempts(held.lease.stepExecutionId)).toMatchObject([{ status: "failed_terminal", error_code: "HTTP_503", error_category: "server_error", retry_at: null }]);
			expect(await jobCount()).toBe(0);
		});
	});

	describe("the life of a run (decision F19)", () => {
		/** Makes the run as old as the interval says, on the database's clock. */
		const age = (runId: string, interval: string) => t.pool.query("UPDATE runs SET created_at = NOW() - $2::interval WHERE id = $1", [runId, interval]);

		it("tells the worker that begins an attempt that the run has outlived its life", async () => {
			const { runId, stepExecutionId } = await startRun();
			await age(runId, "30 days 1 second");

			const begun = await begin("w1", { runLifetimeMs: THIRTY_DAYS_MS });

			// The attempt is on record as running: the worker closes it with the code of the refusal.
			expect(begun).toMatchObject({ attemptNo: 1, abandonedAttempts: 0, runExpired: true });
			expect(await attempts(stepExecutionId)).toMatchObject([{ attempt_no: 1, status: "running" }]);
		});

		it("lets an attempt begin within the life of the run", async () => {
			const { runId } = await startRun();
			await age(runId, "29 days 23 hours");

			expect(await begin("w1", { runLifetimeMs: THIRTY_DAYS_MS })).toMatchObject({ runExpired: false });
		});

		it("measures the life from the creation of the run, not from its start", async () => {
			const { runId } = await startRun();
			await age(runId, "2 days");
			await t.pool.query("UPDATE runs SET started_at = NOW() WHERE id = $1", [runId]);

			expect(await begin("w1", { runLifetimeMs: DAY_MS })).toMatchObject({ runExpired: true });
		});

		it("knows no end of a run when it is told no lifetime", async () => {
			const { runId } = await startRun();
			await age(runId, "10 years");

			const begun = await begin();
			expect(begun).toMatchObject({ runExpired: false });
			expect(await failForNow(begun, 3_600_000)).toEqual({ retryAt: expect.any(Date) });
			expect((await run(runId)).status).toBe("waiting");
		});

		it("does not schedule a retry whose wait would end after the life of the run: the step fails with RUN_LIFETIME_EXCEEDED", async () => {
			const { runId, stepExecutionId } = await startRun();
			const begun = await begin("w1", { runLifetimeMs: THIRTY_DAYS_MS });
			await age(runId, "29 days 23 hours 59 minutes 30 seconds");

			const result = await failForNow(begun, 60_000, THIRTY_DAYS_MS);

			expect(result).toEqual({ retryAt: null });
			const [attempt] = await attempts(stepExecutionId);
			expect(attempt).toMatchObject({ status: "failed_terminal", error_code: "RUN_LIFETIME_EXCEEDED", error_category: "expired", retry_at: null });
			// What the attempt itself failed with stays readable (decision F43).
			expect(attempt.error).toContain("HTTP_503");
			expect(attempt.error).toContain("connection reset");
			expect((await step(runId, NODE.trigger))?.status).toBe("failed_terminal");
			expect(await run(runId)).toMatchObject({ status: "failed", finished_at: expect.any(Date) });
			expect(await jobCount()).toBe(0);
		});

		it("schedules a retry whose wait ends within the life of the run", async () => {
			const { runId, stepExecutionId } = await startRun();
			const begun = await begin("w1", { runLifetimeMs: THIRTY_DAYS_MS });
			await age(runId, "29 days 23 hours 59 minutes 30 seconds");

			const result = await failForNow(begun, 10_000, THIRTY_DAYS_MS);

			expect(result).toEqual({ retryAt: expect.any(Date) });
			expect(await attempts(stepExecutionId)).toMatchObject([{ status: "failed_retryable", error_code: "HTTP_503", error_category: "server_error" }]);
			expect((await run(runId)).status).toBe("waiting");
		});

		it("does not look at the life of the run for a failure that is not retried", async () => {
			const { runId, stepExecutionId } = await startRun();
			const begun = await begin();
			await age(runId, "31 days");

			await t.worker.db.failStep({ ...begun.lease, attemptNo: begun.attemptNo, error: "bad input", errorCode: "NODE_INPUT_INVALID", errorCategory: "validation", runLifetimeMs: THIRTY_DAYS_MS });

			expect(await attempts(stepExecutionId)).toMatchObject([{ status: "failed_terminal", error_code: "NODE_INPUT_INVALID", error_category: "validation" }]);
		});

		it("keeps the message of a retry it refuses within the column", async () => {
			const { runId, stepExecutionId } = await startRun();
			const { lease, attemptNo } = await begin();
			await age(runId, "30 days");

			await t.worker.db.failStep({ ...lease, attemptNo, error: "x".repeat(5000), errorCode: "HTTP_503", errorCategory: "server_error", retryDelayMs: 1000, runLifetimeMs: THIRTY_DAYS_MS });

			const [attempt] = await attempts(stepExecutionId);
			expect(attempt.error_code).toBe("RUN_LIFETIME_EXCEEDED");
			expect(attempt.error).toHaveLength(1000);
			expect(attempt.error).toContain("HTTP_503");
		});
	});

	describe("a step that waits (decision F21)", () => {
		const OUTPUT = { from: "delay" };

		/** Records that the step in flight asked to wait: for a delay, or until a time. */
		const park = (held: { lease: Lease; attemptNo: number }, wait: { delayMs?: number; resumeAt?: Date }, runLifetimeMs?: number) =>
			t.worker.db.parkStep({ ...held.lease, attemptNo: held.attemptNo, output: OUTPUT, ...wait, runLifetimeMs });

		const jobOf = (stepExecutionId: string) =>
			one<{ claimed_by: string | null; lease_expires_at: Date | null; available_at: Date } | undefined>("SELECT claimed_by, lease_expires_at, available_at FROM jobs WHERE step_execution_id = $1", [stepExecutionId]);

		/** How long the step waits, in seconds, counted from the transaction that parked it: both on the database's clock. */
		const waitOf = async (stepExecutionId: string) =>
			(await one<{ seconds: number }>("SELECT EXTRACT(EPOCH FROM (resume_at - updated_at))::float8 AS seconds FROM step_executions WHERE id = $1", [stepExecutionId])).seconds;

		const age = (runId: string, interval: string) => t.pool.query("UPDATE runs SET created_at = NOW() - $2::interval WHERE id = $1", [runId, interval]);

		describe("parkStep", () => {
			it("closes the attempt as succeeded, stores the output, and moves the job to the end of the delay", async () => {
				const { runId, stepExecutionId } = await startRun();
				const held = await begin();

				const result = await park(held, { delayMs: 90_000 });

				expect(result).toEqual({ status: "waiting", resumeAt: expect.any(Date) });
				const parked = await step(runId, NODE.trigger);
				expect(parked).toMatchObject({ status: "waiting", output_json: OUTPUT, resume_at: (result as { resumeAt: Date }).resumeAt });
				expect(await attempts(stepExecutionId)).toMatchObject([{ attempt_no: 1, status: "succeeded", error: null, error_code: null, error_category: null, finished_at: expect.any(Date), retry_at: null }]);
				// Released, and not due before the time the step was given.
				expect(await jobOf(stepExecutionId)).toEqual({ claimed_by: null, lease_expires_at: null, available_at: parked?.resume_at });
				expect(await jobCount()).toBe(1);
			});

			it("counts the delay on the database's clock, from the moment the step is parked", async () => {
				const { stepExecutionId } = await startRun();

				await park(await begin(), { delayMs: 90_000 });

				expect(await waitOf(stepExecutionId)).toBe(90);
			});

			it("lets nobody claim the job before the time, and anybody after it", async () => {
				await startRun();
				await park(await begin(), { delayMs: 60_000 });

				expect(await t.worker.db.claimJob("w2", 30)).toBeNull();

				await makeDue();
				expect(await t.worker.db.claimJob("w2", 30)).toMatchObject({ claimed_by: "w2", lease_token: 2 });
			});

			it("waits until a time", async () => {
				const { runId, stepExecutionId } = await startRun();
				const until = new Date(Date.now() + 3_600_000);

				const result = await park(await begin(), { resumeAt: until });

				expect(result).toEqual({ status: "waiting", resumeAt: until });
				expect((await step(runId, NODE.trigger))?.resume_at).toEqual(until);
				expect((await jobOf(stepExecutionId))?.available_at).toEqual(until);
				expect((await run(runId)).status).toBe("waiting");
			});

			it.each([
				["a time in the past", { resumeAt: new Date("2001-01-01T00:00:00Z") }],
				["a delay of no time", { delayMs: 0 }],
			])("continues at once after %s: the step waits until now, and its job is due", async (_label, wait) => {
				const { runId, stepExecutionId } = await startRun();

				const result = await park(await begin(), wait);

				expect(result).toMatchObject({ status: "waiting" });
				expect((await step(runId, NODE.trigger))?.status).toBe("waiting");
				// Now, and not the time in the past: the job does not go ahead of the ones that were due before it.
				expect(await waitOf(stepExecutionId)).toBe(0);
				// A run with a job that is due is not waiting.
				expect((await run(runId)).status).toBe("running");
				expect(await t.worker.db.claimJob("w2", 30)).toMatchObject({ step_execution_id: stepExecutionId });
			});

			it("stores an output of any JSON type", async () => {
				for (const output of [[1, "two", null], "plain", 0, false, null]) {
					const { runId } = await startRun();
					const { lease, attemptNo } = await begin();

					await t.worker.db.parkStep({ ...lease, attemptNo, output, delayMs: 1000 });

					expect((await step(runId, NODE.trigger))?.output_json).toEqual(output);
					await t.pool.query("TRUNCATE runs CASCADE");
				}
			});

			it("is refused for a worker that no longer holds the job, and writes nothing", async () => {
				const { runId, stepExecutionId } = await startRun();
				const stale = await begin("w1");
				await expireLease(t.pool, stale.lease.jobId);
				await begin("w2");

				await expect(park(stale, { delayMs: 60_000 })).rejects.toThrow(FencingError);

				expect(await step(runId, NODE.trigger)).toMatchObject({ status: "running", output_json: null, resume_at: null });
				expect((await jobOf(stepExecutionId))?.claimed_by).toBe("w2");
			});

			it.each([
				["neither a delay nor a time", {}],
				["both a delay and a time", { delayMs: 1000, resumeAt: new Date() }],
				["a delay below zero", { delayMs: -1 }],
				["a delay that is not a number", { delayMs: NaN }],
				["a time that is no time", { resumeAt: new Date("never") }],
			])("refuses %s before it asks the database anything", async (_label, wait) => {
				const { runId } = await startRun();
				const held = await begin();

				await expect(park(held, wait)).rejects.toThrow(RangeError);

				expect((await step(runId, NODE.trigger))?.status).toBe("running");
			});

			it("fails when the attempt was never started", async () => {
				const { runId } = await startRun();
				const { lease } = await begin();

				await expect(t.worker.db.parkStep({ ...lease, attemptNo: 7, output: OUTPUT, delayMs: 1000 })).rejects.toThrow(/never started/);

				// Rolled back as a whole.
				expect((await step(runId, NODE.trigger))?.status).toBe("running");
			});
		});

		describe("waking up", () => {
			it("tells the worker that takes the job that the step waited, with its output, and records no attempt", async () => {
				const { runId, stepExecutionId } = await startRun();
				await park(await begin("w1"), { delayMs: 60_000 });
				const [before] = await attempts(stepExecutionId);
				await makeDue();

				const woken = await begin("w2", { runLifetimeMs: THIRTY_DAYS_MS });

				expect(woken).toMatchObject({ attemptNo: 1, abandonedAttempts: 0, runExpired: false, resume: { output: OUTPUT } });
				// Waking up is not an attempt: the one that asked to wait is the only one, and it is untouched.
				expect(await attempts(stepExecutionId)).toEqual([before]);
				expect((await step(runId, NODE.trigger))?.status).toBe("waiting");
			});

			it("tells a worker that begins an attempt that there is nothing to resume", async () => {
				await startRun();

				expect((await begin()).resume).toBeNull();
			});

			it("makes the run running again, and keeps the time it first started", async () => {
				const { runId } = await startRun();
				await park(await begin("w1"), { delayMs: 60_000 });
				const { status, started_at: startedAt } = await run(runId);
				await makeDue();

				await begin("w2");

				expect(status).toBe("waiting");
				expect(await run(runId)).toEqual(expect.objectContaining({ status: "running", started_at: startedAt }));
			});

			it("finishes the step without touching its attempt, and creates the steps that follow", async () => {
				const { runId, stepExecutionId } = await startRun();
				await park(await begin("w1"), { delayMs: 60_000 });
				const [before] = await attempts(stepExecutionId);
				const parked = await step(runId, NODE.trigger);
				await makeDue();
				const woken = await begin("w2");

				await t.worker.db.completeStep({ ...woken.lease, attemptNo: woken.attemptNo, output: woken.resume?.output, next: [{ nodeId: NODE.a, input: woken.resume?.output }], skippedNodeIds: [NODE.b] });

				// The time stays: it is when the step continued, or was to.
				expect(await step(runId, NODE.trigger)).toMatchObject({ status: "succeeded", output_json: OUTPUT, resume_at: parked?.resume_at });
				expect(await attempts(stepExecutionId)).toEqual([before]);
				expect(await step(runId, NODE.a)).toMatchObject({ status: "pending", input_json: OUTPUT });
				expect((await step(runId, NODE.b))?.status).toBe("skipped");
				expect(await jobCount()).toBe(1);
				expect((await run(runId)).status).toBe("running");
			});

			it("ends the run when the step that waited was the last thing it had to do", async () => {
				const { runId } = await startRun();
				await park(await begin("w1"), { delayMs: 60_000 });
				await makeDue();
				const woken = await begin("w2");

				await t.worker.db.completeStep({ ...woken.lease, attemptNo: woken.attemptNo, output: woken.resume?.output, next: [], skippedNodeIds: [] });

				expect(await run(runId)).toMatchObject({ status: "succeeded", finished_at: expect.any(Date) });
				expect(await jobCount()).toBe(0);
			});

			it("is handed to the next worker when the one that took it is lost: nothing counts as abandoned", async () => {
				const { stepExecutionId } = await startRun();
				await park(await begin("w1"), { delayMs: 60_000 });
				await makeDue();
				const lost = await begin("w2");
				await expireLease(t.pool, lost.lease.jobId);

				const woken = await begin("w3");

				expect(woken).toMatchObject({ attemptNo: 1, abandonedAttempts: 0, resume: { output: OUTPUT } });
				expect(await attempts(stepExecutionId)).toMatchObject([{ attempt_no: 1, status: "succeeded", error_code: null }]);
				// The worker that was lost is refused, as for any step.
				await expect(t.worker.db.completeStep({ ...lost.lease, attemptNo: 1, output: OUTPUT, next: [], skippedNodeIds: [] })).rejects.toThrow(FencingError);
			});

			it("does not ask whether the run has outlived its life: waking up is not an attempt", async () => {
				const { runId } = await startRun();
				await park(await begin("w1"), { delayMs: 60_000 }, THIRTY_DAYS_MS);
				await makeDue();
				await age(runId, "31 days");

				expect(await begin("w2", { runLifetimeMs: THIRTY_DAYS_MS })).toMatchObject({ runExpired: false, resume: { output: OUTPUT } });
			});

			it("fails on the attempt that asked to wait, when the step cannot continue", async () => {
				const { runId, stepExecutionId } = await startRun();
				await park(await begin("w1"), { delayMs: 60_000 });
				await makeDue();
				const woken = await begin("w2");

				await t.worker.db.failStep({ ...woken.lease, attemptNo: woken.attemptNo, error: "Node is not part of the workflow", errorCode: "WORKFLOW_INVALID", errorCategory: "configuration" });

				expect(await attempts(stepExecutionId)).toMatchObject([{ attempt_no: 1, status: "failed_terminal", error_code: "WORKFLOW_INVALID", error_category: "configuration" }]);
				expect((await step(runId, NODE.trigger))?.status).toBe("failed_terminal");
				expect((await run(runId)).status).toBe("failed");
				expect(await jobCount()).toBe(0);
			});

			it("does not show the output of a step that waits to the other steps of the run", async () => {
				const { stepExecutionId } = await startRun();
				await park(await begin(), { delayMs: 60_000 });

				expect((await t.worker.db.loadStepContext(stepExecutionId)).outputs).toEqual([]);
			});
		});

		describe("next to other steps", () => {
			it("keeps the run running while another branch runs, and waiting once only the delay is left", async () => {
				const { runId } = await startRun();
				await completeTrigger([NODE.a, NODE.b]);
				const delayed = await begin("w1");
				const other = await begin("w2");

				await park(delayed, { delayMs: 60_000 });
				expect((await run(runId)).status).toBe("running");

				// The last step that runs does not end the run: one step still waits.
				await t.worker.db.completeStep({ ...other.lease, attemptNo: other.attemptNo, output: 1, next: [], skippedNodeIds: [] });
				expect(await run(runId)).toMatchObject({ status: "waiting", finished_at: null });
			});

			it("keeps the run running while another step is due and not taken yet", async () => {
				const { runId } = await startRun();
				await completeTrigger([NODE.a, NODE.b]);

				await park(await begin("w1"), { delayMs: 60_000 });

				expect((await run(runId)).status).toBe("running");
			});

			it("is closed with the run when another step fails for good", async () => {
				const { runId } = await startRun();
				await completeTrigger([NODE.a, NODE.b]);
				const delayed = await begin("w1");
				const other = await begin("w2");
				await park(delayed, { delayMs: 60_000 });

				await failForGood(other);

				expect((await run(runId)).status).toBe("failed");
				const closed = await one<{ status: string; output_json: unknown; resume_at: Date | null }>("SELECT * FROM step_executions WHERE id = $1", [delayed.lease.stepExecutionId]);
				expect(closed).toMatchObject({ status: "failed_terminal", output_json: OUTPUT, resume_at: expect.any(Date) });
				// What the step did is on record as it was: it asked to wait, and that went well.
				expect(await attempts(delayed.lease.stepExecutionId)).toMatchObject([{ attempt_no: 1, status: "succeeded", error_code: null }]);
				expect(await jobCount()).toBe(0);
			});
		});

		describe("and the life of the run (decision F19)", () => {
			it("fails with RUN_LIFETIME_EXCEEDED when the delay would end after the life of the run", async () => {
				const { runId, stepExecutionId } = await startRun();
				const held = await begin("w1", { runLifetimeMs: THIRTY_DAYS_MS });
				await age(runId, "29 days 23 hours");

				const result = await park(held, { delayMs: 2 * 60 * 60 * 1000 }, THIRTY_DAYS_MS);

				expect(result).toEqual({ status: "expired" });
				const [attempt] = await attempts(stepExecutionId);
				expect(attempt).toMatchObject({ attempt_no: 1, status: "failed_terminal", error_code: "RUN_LIFETIME_EXCEEDED", error_category: "expired", retry_at: null });
				expect(attempt.error).toContain("lifetime");
				// The step did not wait, and what it produced is not kept: it failed.
				expect(await step(runId, NODE.trigger)).toMatchObject({ status: "failed_terminal", output_json: null, resume_at: null });
				expect(await run(runId)).toMatchObject({ status: "failed", finished_at: expect.any(Date) });
				expect(await jobCount()).toBe(0);
			});

			it("fails with RUN_LIFETIME_EXCEEDED when the time is after the life of the run", async () => {
				const { runId } = await startRun();

				const result = await park(await begin(), { resumeAt: new Date(Date.now() + 31 * DAY_MS) }, THIRTY_DAYS_MS);

				expect(result).toEqual({ status: "expired" });
				expect((await run(runId)).status).toBe("failed");
			});

			it("settles the other steps of the run it fails", async () => {
				const { runId } = await startRun();
				await completeTrigger([NODE.a, NODE.b]);
				const held = await begin("w1");

				await park(held, { delayMs: 31 * DAY_MS }, THIRTY_DAYS_MS);

				const statuses = (await t.pool.query("SELECT status FROM step_executions WHERE run_id = $1 AND node_id IN ($2, $3) ORDER BY status", [runId, NODE.a, NODE.b])).rows.map((row) => row.status);
				expect(statuses).toEqual(["failed_terminal", "skipped"]);
				expect(await jobCount()).toBe(0);
			});

			it("waits when the delay ends within the life of the run", async () => {
				const { runId } = await startRun();
				const held = await begin();
				await age(runId, "29 days 23 hours");

				expect(await park(held, { delayMs: 30 * 60 * 1000 }, THIRTY_DAYS_MS)).toMatchObject({ status: "waiting" });
				expect((await run(runId)).status).toBe("waiting");
			});

			it("continues at once after a time in the past, however old the time is", async () => {
				const { runId } = await startRun();
				const held = await begin();
				await age(runId, "29 days 23 hours");

				expect(await park(held, { resumeAt: new Date("2001-01-01T00:00:00Z") }, THIRTY_DAYS_MS)).toMatchObject({ status: "waiting" });
				expect((await run(runId)).status).toBe("running");
			});

			it("knows no end of a run when it is told no lifetime", async () => {
				const { runId } = await startRun();

				expect(await park(await begin(), { delayMs: 400 * DAY_MS })).toMatchObject({ status: "waiting" });
				expect((await run(runId)).status).toBe("waiting");
			});

			it("refuses a lifetime that is no time span", async () => {
				await startRun();
				const held = await begin();

				await expect(park(held, { delayMs: 1000 }, -1)).rejects.toThrow(RangeError);
			});
		});

		describe("in a run that is over, or is being canceled", () => {
			it("does not wait in a run with a cancel requested: the output is kept, the step is closed, and the run is canceled", async () => {
				const { runId, stepExecutionId } = await startRun();
				const held = await begin();
				await t.pool.query("UPDATE runs SET cancellation_requested_at = NOW() WHERE id = $1", [runId]);

				const result = await park(held, { delayMs: 60_000 });

				expect(result).toEqual({ status: "closed" });
				expect(await step(runId, NODE.trigger)).toMatchObject({ status: "failed_terminal", output_json: OUTPUT });
				expect(await attempts(stepExecutionId)).toMatchObject([{ attempt_no: 1, status: "succeeded", error_code: null }]);
				expect(await run(runId)).toMatchObject({ status: "canceled", finished_at: expect.any(Date) });
				expect(await jobCount()).toBe(0);
			});

			it("does not wait in a run that failed while the step ran", async () => {
				const { runId, stepExecutionId } = await startRun();
				const held = await begin();
				await t.pool.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [runId]);

				const result = await park(held, { delayMs: 60_000 });

				expect(result).toEqual({ status: "closed" });
				expect((await step(runId, NODE.trigger))?.status).toBe("failed_terminal");
				expect(await attempts(stepExecutionId)).toMatchObject([{ attempt_no: 1, status: "succeeded" }]);
				expect((await run(runId)).status).toBe("failed");
				expect(await jobCount()).toBe(0);
			});

			it("does not look at the life of a run that is being canceled", async () => {
				const { runId, stepExecutionId } = await startRun();
				const held = await begin();
				await t.pool.query("UPDATE runs SET cancellation_requested_at = NOW() WHERE id = $1", [runId]);

				expect(await park(held, { delayMs: 31 * DAY_MS }, THIRTY_DAYS_MS)).toEqual({ status: "closed" });

				expect(await attempts(stepExecutionId)).toMatchObject([{ status: "succeeded", error_code: null }]);
				expect((await run(runId)).status).toBe("canceled");
			});

			it("does not wake a step of a run that failed in the meantime: its job is removed", async () => {
				const { runId } = await startRun();
				await park(await begin("w1"), { delayMs: 0 });
				const job = await t.worker.db.claimJob("w2", 30);
				await t.pool.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [runId]);

				expect(await t.worker.db.beginAttempt(leaseOf(job as Job, "w2"))).toBeNull();

				expect((await step(runId, NODE.trigger))?.status).toBe("failed_terminal");
				expect(await jobCount()).toBe(0);
			});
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
