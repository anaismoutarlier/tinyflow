import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Lease, RetryStepResult, StartedRun } from "../queries.js";
import { createTestDatabase, expireLease, seedUser, type TestDatabase } from "../testing.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead";
const nodeId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// The database does not read edges: the tests below decide what follows a step.
const NODE = { trigger: nodeId(1), a: nodeId(2), b: nodeId(3), c: nodeId(4), d: nodeId(5), e: nodeId(6) };
const position = { x: 0, y: 0 };
const DAY_MS = 24 * 60 * 60 * 1000;

const graph = (id: string) => ({
	schemaVersion: 1,
	id,
	version: 0,
	nodes: [NODE.trigger, NODE.a, NODE.b, NODE.c, NODE.d, NODE.e].map((node, n) => ({ id: node, kind: n === 0 ? "manualTrigger" : "log", config: {}, position })),
	edges: [],
});

const noProblems = (): never[] => [];
const findTrigger = (): string => NODE.trigger;

function runOf(result: { status: string; run?: StartedRun }): StartedRun {
	if (result.status !== "started" || !result.run) throw new Error(`Expected a run to be started, got ${result.status}`);
	return result.run;
}

type Held = Lease & { attemptNo: number };

interface StepRow {
	id: string;
	node_id: string;
	status: string;
	closed_from: string | null;
	attempts_before_retry: number;
	input_json: unknown;
	output_json: unknown;
	resume_at: Date | null;
}

/**
 * Step 10 of Phase 4 (decisions F3, F34, F54 to F56): a failed run is reopened
 * at a step that failed for good, and the steps its end had closed come back.
 */
describe.skipIf(!url)("DatabaseClient retrying a step", () => {
	let t: TestDatabase;
	let alice: string;
	let bob: string;

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		alice = await seedUser(t.pool);
		bob = await seedUser(t.pool);
	});

	afterAll(async () => {
		await t?.destroy();
	});

	beforeEach(async () => {
		await t.pool.query("TRUNCATE workflows CASCADE");
	});

	const rows = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await t.pool.query(sql, params)).rows as T[];
	const runRow = async (runId: string) => (await rows<{ status: string; reopened_at: Date | null; finished_at: Date | null; created_at: Date }>("SELECT status, reopened_at, finished_at, created_at FROM runs WHERE id = $1", [runId]))[0];
	const stepRow = async (runId: string, node: string) => (await rows<StepRow>("SELECT * FROM step_executions WHERE run_id = $1 AND node_id = $2", [runId, node]))[0];
	const stepStatuses = async (runId: string): Promise<Record<string, string>> =>
		Object.fromEntries((await rows<StepRow>("SELECT node_id, status FROM step_executions WHERE run_id = $1", [runId])).map((step) => [step.node_id, step.status]));
	const marks = async (runId: string): Promise<Record<string, string | null>> =>
		Object.fromEntries((await rows<StepRow>("SELECT node_id, closed_from FROM step_executions WHERE run_id = $1", [runId])).map((step) => [step.node_id, step.closed_from]));
	const jobsOf = (runId: string) =>
		rows<{ node_id: string; available_at: Date; claimed_by: string | null }>(
			"SELECT s.node_id, j.available_at, j.claimed_by FROM jobs j JOIN step_executions s ON s.id = j.step_execution_id WHERE s.run_id = $1 ORDER BY s.node_id",
			[runId],
		);
	const attemptRows = (runId: string, node: string) =>
		rows<{ attempt_no: number; status: string; error_code: string | null }>(
			"SELECT a.attempt_no, a.status, a.error_code FROM step_attempts a JOIN step_executions s ON s.id = a.step_execution_id WHERE s.run_id = $1 AND s.node_id = $2 ORDER BY a.attempt_no",
			[runId, node],
		);

	async function publishedWorkflow(owner = alice): Promise<string> {
		const { id } = await t.api.db.createWorkflow(owner, { name: "Invoices", definition: graph(UNKNOWN_ID) });
		const result = await t.api.db.publishDraft(owner, id, { validate: noProblems });
		if (result.status !== "published") throw new Error(`Expected the draft to be published, got ${result.status}`);
		return id;
	}
	const newRun = async (owner = alice) => runOf(await t.api.db.startRun(owner, await publishedWorkflow(owner), { payload: { n: 1 }, findTrigger })).id;

	/** Claims the job of one step, as `claimJob` does for the job that is due first. */
	async function claim(runId: string, node: string): Promise<Lease> {
		const [job] = await rows<{ id: string; step_execution_id: string; lease_token: number; claimed_by: string }>(
			`
			UPDATE jobs j
			SET claimed_by = 'worker-' || j.id, lease_expires_at = NOW() + INTERVAL '30 seconds', lease_token = j.lease_token + 1
			FROM step_executions s
			WHERE s.id = j.step_execution_id AND s.run_id = $1 AND s.node_id = $2
			RETURNING j.id, j.step_execution_id, j.lease_token, j.claimed_by
			`,
			[runId, node],
		);
		if (!job) throw new Error(`Node ${node} of run ${runId} has no job`);
		return { jobId: job.id, workerId: job.claimed_by, leaseToken: job.lease_token, stepExecutionId: job.step_execution_id };
	}

	async function begin(runId: string, node: string, runLifetimeMs?: number): Promise<Held & { abandonedAttempts: number; attemptsBeforeRetry: number; runExpired: boolean }> {
		const lease = await claim(runId, node);
		const attempt = await t.worker.db.beginAttempt(lease, { runLifetimeMs });
		if (!attempt) throw new Error(`Node ${node} of run ${runId} has nothing to execute`);
		return { ...lease, attemptNo: attempt.attemptNo, abandonedAttempts: attempt.abandonedAttempts, attemptsBeforeRetry: attempt.attemptsBeforeRetry, runExpired: attempt.runExpired };
	}

	const complete = (held: Held, result: { output?: unknown; next?: string[]; skipped?: string[] } = {}) =>
		t.worker.db.completeStep({
			...held,
			output: "output" in result ? result.output : { done: true },
			next: (result.next ?? []).map((next) => ({ nodeId: next, input: { to: next } })),
			skippedNodeIds: result.skipped ?? [],
		});

	const fail = (held: Held, failure: { retryInMs?: number; code?: string } = {}) =>
		t.worker.db.failStep({ ...held, error: "Connection reset", errorCode: failure.code ?? "ECONNRESET", errorCategory: "network", retryDelayMs: failure.retryInMs });

	const park = (held: Held, delayMs: number) => t.worker.db.parkStep({ ...held, output: { parked: true }, delayMs });

	/** A run whose trigger step succeeded and was followed by these nodes. */
	async function runAfterTrigger(next: string[]): Promise<string> {
		const runId = await newRun();
		await complete(await begin(runId, NODE.trigger), { output: { n: 1 }, next });
		return runId;
	}

	/** A run that failed at node `a` for good, with `b` pending beside it. */
	async function failedRun(): Promise<{ runId: string; a: string }> {
		const runId = await runAfterTrigger([NODE.a, NODE.b]);
		await fail(await begin(runId, NODE.a));
		expect((await runRow(runId)).status).toBe("failed");
		return { runId, a: (await stepRow(runId, NODE.a)).id };
	}

	async function retried(runId: string, stepId: string, owner = alice): Promise<Extract<RetryStepResult, { status: "retried" }>> {
		const result = await t.api.db.retryStep(owner, runId, stepId);
		if (result.status !== "retried") throw new Error(`Expected the step to be retried, got ${result.status}`);
		return result;
	}

	describe("reopening the run", () => {
		it("sets the run running again, dates the reopening, and gives the failed step a job for a new attempt in the same trace", async () => {
			const { runId, a } = await failedRun();
			const failedAt = (await runRow(runId)).finished_at;

			const result = await retried(runId, a);

			expect(result.run).toMatchObject({ id: runId, status: "running", finishedAt: null });
			const run = await runRow(runId);
			expect(run.status).toBe("running");
			expect(run.reopened_at).toBeInstanceOf(Date);
			expect(run.reopened_at!.getTime()).toBeGreaterThanOrEqual(failedAt!.getTime());
			expect(run.finished_at).toBeNull();

			const step = await stepRow(runId, NODE.a);
			expect(step).toMatchObject({ status: "pending", closed_from: null, attempts_before_retry: 1, input_json: { to: NODE.a } });
			expect((await jobsOf(runId)).filter((job) => job.node_id === NODE.a)).toEqual([{ node_id: NODE.a, available_at: expect.any(Date), claimed_by: null }]);

			const next = await begin(runId, NODE.a);
			expect(next.attemptNo).toBe(2);
			expect(next.attemptsBeforeRetry).toBe(1);
			expect((await attemptRows(runId, NODE.a)).map((attempt) => [attempt.attempt_no, attempt.status])).toEqual([
				[1, "failed_terminal"],
				[2, "running"],
			]);
		});

		it("counts the attempts the policy sees from the retry: the ones before it, lost or failed, are over", async () => {
			const runId = await runAfterTrigger([NODE.a]);
			const lost = await begin(runId, NODE.a);
			await expireLease(t.pool, lost.jobId);
			await fail(await begin(runId, NODE.a)); // attempt 2, for good; attempt 1 is abandoned
			const { id: a } = await stepRow(runId, NODE.a);

			await retried(runId, a);
			const next = await begin(runId, NODE.a);

			expect(next).toMatchObject({ attemptNo: 3, attemptsBeforeRetry: 2, abandonedAttempts: 0 });
			await expireLease(t.pool, next.jobId);
			const after = await begin(runId, NODE.a);
			expect(after).toMatchObject({ attemptNo: 4, attemptsBeforeRetry: 2, abandonedAttempts: 1 });
		});

		it("counts the life of the run from the reopening (decision F19)", async () => {
			const { runId, a } = await failedRun();
			await t.pool.query("UPDATE runs SET created_at = created_at - interval '31 days' WHERE id = $1", [runId]);

			await retried(runId, a);

			expect((await begin(runId, NODE.a, 30 * DAY_MS)).runExpired).toBe(false);
		});

		it("gives two retries at the same moment one job: the second finds the run running", async () => {
			const { runId, a } = await failedRun();

			const results = await Promise.all(Array.from({ length: 6 }, () => t.api.db.retryStep(alice, runId, a)));

			expect(results.filter((result) => result.status === "retried")).toHaveLength(1);
			expect(results.filter((result) => result.status === "run_not_failed")).toHaveLength(5);
			expect((await jobsOf(runId)).filter((job) => job.node_id === NODE.a)).toHaveLength(1);
		});

		it("lets the reopened run succeed when the retried step does", async () => {
			const { runId, a } = await failedRun();
			await retried(runId, a);
			// b was pending beside a and came back too; it ends first.
			await complete(await begin(runId, NODE.b));

			await complete(await begin(runId, NODE.a), { output: { second: true } });

			expect(await runRow(runId)).toMatchObject({ status: "succeeded", finished_at: expect.any(Date) });
			expect((await stepRow(runId, NODE.a)).output_json).toEqual({ second: true });
		});

		it("fails the run again when the retried step fails again, and the step can be retried once more", async () => {
			const { runId, a } = await failedRun();
			await retried(runId, a);
			await complete(await begin(runId, NODE.b));

			await fail(await begin(runId, NODE.a));

			expect((await runRow(runId)).status).toBe("failed");
			expect((await retried(runId, a)).run.status).toBe("running");
			expect((await begin(runId, NODE.a)).attemptNo).toBe(3);
		});
	});

	describe("the steps the end of the run closed (decision F55)", () => {
		it("marks each with the status it had, and leaves a step a branch skipped without a mark", async () => {
			const runId = await runAfterTrigger([NODE.a, NODE.b, NODE.c, NODE.d, NODE.e]);
			await fail(await begin(runId, NODE.b), { retryInMs: 60_000 }); // waits for a retry
			await park(await begin(runId, NODE.c), 60_000); // waits for its time
			const lost = await begin(runId, NODE.d); // its worker dies
			await expireLease(t.pool, lost.jobId);
			await complete(await begin(runId, NODE.e), { skipped: [nodeId(7)] }); // skips a branch of its own

			await fail(await begin(runId, NODE.a));

			expect(await stepStatuses(runId)).toMatchObject({ [NODE.a]: "failed_terminal", [NODE.b]: "failed_terminal", [NODE.c]: "failed_terminal", [NODE.d]: "failed_terminal", [NODE.e]: "succeeded", [nodeId(7)]: "skipped" });
			expect(await marks(runId)).toEqual({ [NODE.trigger]: null, [NODE.a]: null, [NODE.b]: "failed_retryable", [NODE.c]: "waiting", [NODE.d]: "running", [NODE.e]: null, [nodeId(7)]: null });
		});

		it("marks a step that never ran as pending", async () => {
			const { runId } = await failedRun();

			expect(await marks(runId)).toMatchObject({ [NODE.b]: "pending" });
			expect((await stepRow(runId, NODE.b)).status).toBe("skipped");
		});

		it("sets them back: pending, running, and a dropped retry as pending with a job due now; a wait as waiting with its job at its time", async () => {
			const runId = await runAfterTrigger([NODE.a, NODE.b, NODE.c, NODE.d]);
			await fail(await begin(runId, NODE.b), { retryInMs: 60_000 });
			await park(await begin(runId, NODE.c), 60_000);
			const lost = await begin(runId, NODE.d);
			await expireLease(t.pool, lost.jobId);
			await fail(await begin(runId, NODE.a));
			const { id: a } = await stepRow(runId, NODE.a);
			const resumeAt = (await stepRow(runId, NODE.c)).resume_at;

			await retried(runId, a);

			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.a]: "pending", [NODE.b]: "pending", [NODE.c]: "waiting", [NODE.d]: "pending" });
			expect(await marks(runId)).toEqual({ [NODE.trigger]: null, [NODE.a]: null, [NODE.b]: null, [NODE.c]: null, [NODE.d]: null });
			const jobs = await jobsOf(runId);
			expect(jobs.map((job) => job.node_id)).toEqual([NODE.a, NODE.b, NODE.c, NODE.d]);
			expect(jobs.find((job) => job.node_id === NODE.c)?.available_at).toEqual(resumeAt);
			expect(jobs.find((job) => job.node_id === NODE.b)!.available_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
			// The wait keeps what it had: its output, its time, and the attempt that asked for it.
			expect(await stepRow(runId, NODE.c)).toMatchObject({ output_json: { parked: true }, resume_at: resumeAt, attempts_before_retry: 0 });
			expect((await begin(runId, NODE.c)).attemptNo).toBe(1);
			// The dropped retry and the lost attempt count from the retry.
			expect(await stepRow(runId, NODE.b)).toMatchObject({ attempts_before_retry: 1 });
			expect(await stepRow(runId, NODE.d)).toMatchObject({ attempts_before_retry: 1 });
		});

		it("gives a wait whose time has passed a job due now", async () => {
			const runId = await runAfterTrigger([NODE.a, NODE.c]);
			await park(await begin(runId, NODE.c), 1);
			await fail(await begin(runId, NODE.a));
			const { id: a } = await stepRow(runId, NODE.a);
			await new Promise((resolve) => setTimeout(resolve, 20));

			await retried(runId, a);

			const job = (await jobsOf(runId)).find((candidate) => candidate.node_id === NODE.c);
			expect(job!.available_at.getTime()).toBeGreaterThanOrEqual((await stepRow(runId, NODE.c)).resume_at!.getTime());
			expect(await t.worker.db.claimJob("w1", 30)).toMatchObject({ step_execution_id: expect.any(String) });
		});

		it("leaves a step that a Filter or an If / Else skipped as it is", async () => {
			const runId = await runAfterTrigger([NODE.a, NODE.b]);
			await complete(await begin(runId, NODE.b), { skipped: [NODE.c, NODE.d] });
			await fail(await begin(runId, NODE.a));
			const { id: a } = await stepRow(runId, NODE.a);

			await retried(runId, a);

			expect(await stepStatuses(runId)).toMatchObject({ [NODE.c]: "skipped", [NODE.d]: "skipped" });
			expect((await jobsOf(runId)).map((job) => job.node_id)).toEqual([NODE.a]);
		});

		it("reopens only the named step in a run that failed before the marks existed", async () => {
			const { runId, a } = await failedRun();
			await t.pool.query("UPDATE step_executions SET closed_from = NULL WHERE run_id = $1", [runId]);

			await retried(runId, a);

			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.a]: "pending", [NODE.b]: "skipped" });
		});
	});

	describe("a step that completed after the run had failed (decision F54)", () => {
		it("records its plan as rows born closed, with their input and without a job, and the untaken branch as skipped", async () => {
			const runId = await runAfterTrigger([NODE.a, NODE.b]);
			const b = await begin(runId, NODE.b);
			await fail(await begin(runId, NODE.a));

			await complete(b, { output: { late: true }, next: [NODE.c, NODE.d], skipped: [NODE.e] });

			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.a]: "failed_terminal", [NODE.b]: "succeeded", [NODE.c]: "skipped", [NODE.d]: "skipped", [NODE.e]: "skipped" });
			expect(await marks(runId)).toMatchObject({ [NODE.c]: "pending", [NODE.d]: "pending", [NODE.e]: null });
			expect((await stepRow(runId, NODE.c)).input_json).toEqual({ to: NODE.c });
			expect(await jobsOf(runId)).toEqual([]);
			expect((await runRow(runId)).status).toBe("failed");
		});

		it("revives them with the rest when the run is retried", async () => {
			const runId = await runAfterTrigger([NODE.a, NODE.b]);
			const b = await begin(runId, NODE.b);
			await fail(await begin(runId, NODE.a));
			await complete(b, { next: [NODE.c], skipped: [NODE.e] });
			const { id: a } = await stepRow(runId, NODE.a);

			await retried(runId, a);

			expect(await stepStatuses(runId)).toMatchObject({ [NODE.a]: "pending", [NODE.c]: "pending", [NODE.e]: "skipped" });
			expect((await jobsOf(runId)).map((job) => job.node_id).sort()).toEqual([NODE.a, NODE.c].sort());
			expect((await begin(runId, NODE.c)).attemptNo).toBe(1);
		});

		it("marks a retry that was dropped because the run was over, and not a failure of the step's own", async () => {
			const runId = await runAfterTrigger([NODE.a, NODE.b, NODE.c]);
			const b = await begin(runId, NODE.b);
			const c = await begin(runId, NODE.c);
			await fail(await begin(runId, NODE.a));

			await fail(b, { retryInMs: 1000 });
			await fail(c, { code: "HTTP_ERROR_STATUS" });

			expect(await stepStatuses(runId)).toMatchObject({ [NODE.b]: "failed_terminal", [NODE.c]: "failed_terminal" });
			expect(await marks(runId)).toMatchObject({ [NODE.b]: "failed_retryable", [NODE.c]: null });
		});

		it("creates no row below a step that completes after a cancel, as before", async () => {
			const runId = await runAfterTrigger([NODE.a]);
			const a = await begin(runId, NODE.a);
			await t.api.db.cancelRun(alice, runId);

			await complete(a, { next: [NODE.b], skipped: [NODE.c] });

			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.a]: "succeeded" });
			expect((await runRow(runId)).status).toBe("canceled");
		});
	});

	describe("a second failed step (decision F56)", () => {
		it("fails the run again when the reopened work ends while another step stands failed, and that one can be retried in its turn", async () => {
			const runId = await runAfterTrigger([NODE.a, NODE.b]);
			const b = await begin(runId, NODE.b);
			await fail(await begin(runId, NODE.a));
			await fail(b, { code: "HTTP_ERROR_STATUS" });
			const { id: a } = await stepRow(runId, NODE.a);
			const { id: bId } = await stepRow(runId, NODE.b);

			await retried(runId, a);
			await complete(await begin(runId, NODE.a));

			expect(await runRow(runId)).toMatchObject({ status: "failed", finished_at: expect.any(Date) });
			expect(await stepStatuses(runId)).toMatchObject({ [NODE.a]: "succeeded", [NODE.b]: "failed_terminal" });

			await retried(runId, bId);
			await complete(await begin(runId, NODE.b));
			expect((await runRow(runId)).status).toBe("succeeded");
		});
	});

	describe("refusals", () => {
		it("reports not_found for a run that does not exist or is another user's, and step_not_found for a step that is not the run's", async () => {
			const { runId, a } = await failedRun();
			const other = await failedRun();

			expect(await t.api.db.retryStep(alice, UNKNOWN_ID, a)).toEqual({ status: "not_found" });
			expect(await t.api.db.retryStep(bob, runId, a)).toEqual({ status: "not_found" });
			expect(await t.api.db.retryStep(alice, runId, other.a)).toEqual({ status: "step_not_found" });
			expect(await t.api.db.retryStep(alice, runId, UNKNOWN_ID)).toEqual({ status: "step_not_found" });
			expect((await runRow(runId)).status).toBe("failed");
		});

		it("reports run_not_failed for a run that is queued, running, succeeded, or canceled", async () => {
			const queued = await newRun();
			const { id: trigger } = await stepRow(queued, NODE.trigger);
			expect(await t.api.db.retryStep(alice, queued, trigger)).toEqual({ status: "run_not_failed", runStatus: "queued" });

			const succeeded = await newRun();
			await complete(await begin(succeeded, NODE.trigger));
			expect(await t.api.db.retryStep(alice, succeeded, (await stepRow(succeeded, NODE.trigger)).id)).toEqual({ status: "run_not_failed", runStatus: "succeeded" });

			const canceled = await runAfterTrigger([NODE.a]);
			await fail(await begin(canceled, NODE.a), { retryInMs: 60_000 });
			await t.api.db.cancelRun(alice, canceled);
			expect(await stepStatuses(canceled)).toMatchObject({ [NODE.a]: "failed_terminal" });
			expect(await t.api.db.retryStep(alice, canceled, (await stepRow(canceled, NODE.a)).id)).toEqual({ status: "run_not_failed", runStatus: "canceled" });
		});

		it("reports step_not_failed for a step that succeeded or was skipped", async () => {
			const { runId } = await failedRun();

			expect(await t.api.db.retryStep(alice, runId, (await stepRow(runId, NODE.trigger)).id)).toEqual({ status: "step_not_failed", stepStatus: "succeeded" });
			expect(await t.api.db.retryStep(alice, runId, (await stepRow(runId, NODE.b)).id)).toEqual({ status: "step_not_failed", stepStatus: "skipped" });
		});

		it("writes nothing for a refused retry", async () => {
			const { runId, a } = await failedRun();
			const before = { run: await runRow(runId), marks: await marks(runId), jobs: await jobsOf(runId) };

			await t.api.db.retryStep(alice, runId, UNKNOWN_ID);
			await t.api.db.retryStep(bob, runId, a);

			expect({ run: await runRow(runId), marks: await marks(runId), jobs: await jobsOf(runId) }).toEqual(before);
		});
	});
});
