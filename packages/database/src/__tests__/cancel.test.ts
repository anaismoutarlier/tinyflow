import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { FencingError, type Lease, type RunRecord, type StartedRun } from "../queries.js";
import { createTestDatabase, expireLease, seedUser, type TestDatabase } from "../testing.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead";
const nodeId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// The database does not read edges: the tests below decide what follows a step.
const NODE = { trigger: nodeId(1), check: nodeId(2), yes: nodeId(3), no: nodeId(4), done: nodeId(5), other: nodeId(6) };

const position = { x: 0, y: 0 };

/** The draft of workflow `id`. */
const graph = (id: string) => ({
	schemaVersion: 1,
	id,
	version: 0,
	nodes: [
		{ id: NODE.trigger, name: "start", kind: "manualTrigger", config: {}, position },
		{ id: NODE.check, kind: "ifElse", config: { condition: true }, position },
		{ id: NODE.yes, name: "yes", kind: "log", config: {}, position },
		{ id: NODE.no, name: "no", kind: "log", config: {}, position },
		{ id: NODE.done, name: "done", kind: "end", config: {}, position },
		{ id: NODE.other, kind: "end", config: {}, position },
	],
	edges: [],
});

const noProblems = (): never[] => [];
const findTrigger = (): string => NODE.trigger;

/** The run of a start that went through. Fails the test if the start was refused. */
function runOf(result: { status: string; run?: StartedRun }): StartedRun {
	if (result.status !== "started" || !result.run) throw new Error(`Expected a run to be started, got ${result.status}`);
	return result.run;
}

/** A lease with the attempt that was begun under it. */
type Held = Lease & { attemptNo: number };

interface RunRow {
	status: string;
	created_at: Date;
	started_at: Date | null;
	finished_at: Date | null;
	cancellation_requested_at: Date | null;
}

interface StepRow {
	id: string;
	node_id: string;
	status: string;
	output_json: unknown;
	resume_at: Date | null;
	updated_at: Date;
}

interface AttemptRow {
	attempt_no: number;
	status: string;
	error_code: string | null;
	error_category: string | null;
	error: string | null;
	finished_at: Date | null;
	retry_at: Date | null;
}

const UNFINISHED = ["pending", "running", "waiting", "failed_retryable"];

describe.skipIf(!url)("DatabaseClient canceling runs", () => {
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
	const runRow = async (runId: string) => (await rows<RunRow>("SELECT * FROM runs WHERE id = $1", [runId]))[0];
	const stepRow = async (runId: string, node: string) => (await rows<StepRow>("SELECT * FROM step_executions WHERE run_id = $1 AND node_id = $2", [runId, node]))[0];

	/** The status of every step the run has, by node. */
	const stepStatuses = async (runId: string): Promise<Record<string, string>> =>
		Object.fromEntries((await rows<StepRow>("SELECT node_id, status FROM step_executions WHERE run_id = $1", [runId])).map((step) => [step.node_id, step.status]));

	const attemptRows = (runId: string, node: string) =>
		rows<AttemptRow>(
			`
			SELECT a.attempt_no, a.status, a.error_code, a.error_category, a.error, a.finished_at, a.retry_at
			FROM step_attempts a JOIN step_executions s ON s.id = a.step_execution_id
			WHERE s.run_id = $1 AND s.node_id = $2
			ORDER BY a.attempt_no
			`,
			[runId, node],
		);

	const jobCount = async (runId: string): Promise<number> =>
		(await rows<{ count: number }>("SELECT COUNT(*)::int AS count FROM jobs j JOIN step_executions s ON s.id = j.step_execution_id WHERE s.run_id = $1", [runId]))[0].count;

	/** A workflow whose draft (revision 1) is `graph(id)`. */
	async function workflowWithDraft(owner = alice): Promise<string> {
		const { id } = await t.api.db.createWorkflow(owner, { name: "Invoices", definition: graph(UNKNOWN_ID) });
		return id;
	}

	/** A workflow with its draft published as version 1. */
	async function publishedWorkflow(owner = alice): Promise<string> {
		const id = await workflowWithDraft(owner);
		const result = await t.api.db.publishDraft(owner, id, { validate: noProblems });
		if (result.status !== "published") throw new Error(`Expected the draft to be published, got ${result.status}`);
		return id;
	}

	const start = async (workflowId: string, owner = alice) => runOf(await t.api.db.startRun(owner, workflowId, { payload: { n: 1 }, findTrigger })).id;

	/** A queued run of version 1 of a new workflow. */
	const newRun = async (owner = alice) => start(await publishedWorkflow(owner), owner);

	/** Ends a run without a worker: no job left, and a final status. Its steps are left as they are. */
	async function finish(runId: string, status: string): Promise<void> {
		await t.pool.query("DELETE FROM jobs WHERE step_execution_id IN (SELECT id FROM step_executions WHERE run_id = $1)", [runId]);
		await t.pool.query("UPDATE runs SET status = $2, started_at = NOW(), finished_at = NOW() WHERE id = $1", [runId, status]);
	}

	// --- What a worker does, one call at a time ---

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

	/** Claims the step's job and begins an attempt: the step is in flight. */
	async function begin(runId: string, node: string): Promise<Held> {
		const lease = await claim(runId, node);
		const attempt = await t.worker.db.beginAttempt(lease);
		if (!attempt) throw new Error(`Node ${node} of run ${runId} has nothing to execute`);
		return { ...lease, attemptNo: attempt.attemptNo };
	}

	/** Records that the step in flight succeeded. `next` are the nodes that follow, `skipped` the ones that can no longer run. */
	const complete = (held: Held, result: { output?: unknown; next?: string[]; skipped?: string[]; status?: "succeeded" | "skipped" } = {}) =>
		t.worker.db.completeStep({
			...held,
			status: result.status,
			output: "output" in result ? result.output : { done: true },
			next: (result.next ?? []).map((next) => ({ nodeId: next, input: { to: next } })),
			skippedNodeIds: result.skipped ?? [],
		});

	/** Records that the step in flight failed: for good, or with `retryInMs` to be tried again after that time. */
	const fail = (held: Held, failure: { retryInMs?: number } = {}) =>
		t.worker.db.failStep({
			...held,
			error: "Connection reset",
			errorCode: "UNKNOWN_ERROR",
			errorCategory: "unknown",
			retryDelayMs: failure.retryInMs,
		});

	/** A run whose trigger step succeeded and was followed by these nodes. */
	async function runAfterTrigger(next: string[]): Promise<string> {
		const runId = await newRun();
		await complete(await begin(runId, NODE.trigger), { output: { n: 1 }, next });
		return runId;
	}

	/** The run of a cancel that was accepted. Fails the test if the cancel was refused. */
	async function cancel(runId: string, owner = alice): Promise<RunRecord> {
		const result = await t.api.db.cancelRun(owner, runId);
		if (result.status !== "accepted") throw new Error(`Expected the cancel to be accepted, got ${result.status}`);
		return result.run;
	}

	describe("a run nobody is working on", () => {
		it("cancels a queued run at once: its trigger step never runs", async () => {
			const runId = await newRun();

			const run = await cancel(runId);

			const row = await runRow(runId);
			expect(run).toMatchObject({ id: runId, status: "canceled", startedAt: null });
			expect(run.cancellationRequestedAt).toBeInstanceOf(Date);
			expect(row).toMatchObject({ status: "canceled", started_at: null, finished_at: run.finishedAt, cancellation_requested_at: run.cancellationRequestedAt });
			// One transaction, one clock reading.
			expect(run.finishedAt).toEqual(run.cancellationRequestedAt);
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "skipped" });
			expect(await attemptRows(runId, NODE.trigger)).toEqual([]);
			expect(await jobCount(runId)).toBe(0);
			expect(await t.worker.db.claimJob("late-worker", 30)).toBeNull();
		});

		it("cancels a run between two steps: what ran is kept, what was next is skipped", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			const startedAt = (await runRow(runId)).started_at;

			const run = await cancel(runId);

			expect(run).toMatchObject({ status: "canceled", startedAt, finishedAt: expect.any(Date) });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.check]: "skipped" });
			expect((await stepRow(runId, NODE.trigger)).output_json).toEqual({ n: 1 });
			expect(await attemptRows(runId, NODE.check)).toEqual([]);
			expect(await jobCount(runId)).toBe(0);
		});

		it("skips every step that was waiting for a worker", async () => {
			const runId = await runAfterTrigger([NODE.yes, NODE.no]);

			const run = await cancel(runId);

			expect(run.status).toBe("canceled");
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "skipped", [NODE.no]: "skipped" });
			expect(await jobCount(runId)).toBe(0);
		});

		it.each([
			["is still waiting", 60_000],
			["is due", 0],
		])("ends a step whose retry %s: it is not tried again", async (_label, retryInMs) => {
			const runId = await runAfterTrigger([NODE.yes]);
			await fail(await begin(runId, NODE.yes), { retryInMs });
			const [before] = await attemptRows(runId, NODE.yes);

			const run = await cancel(runId);

			expect(run.status).toBe("canceled");
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "failed_terminal" });
			// The attempt keeps what it recorded, the time of the retry that will not come included.
			expect(before).toMatchObject({ attempt_no: 1, status: "failed_retryable", error_code: "UNKNOWN_ERROR", error_category: "unknown", error: "Connection reset", retry_at: expect.any(Date) });
			expect(await attemptRows(runId, NODE.yes)).toEqual([before]);
			expect(await jobCount(runId)).toBe(0);
			expect(await t.worker.db.claimJob("late-worker", 30)).toBeNull();
		});

		it("returns the run as the run list shows it", async () => {
			const runId = await runAfterTrigger([NODE.check]);

			const run = await cancel(runId);

			expect(run).toEqual((await t.api.db.listRuns(alice, { limit: 10 })).runs[0]);
			expect(Object.keys(run).sort()).toEqual(
				["cancellationRequestedAt", "createdAt", "finishedAt", "id", "mode", "rerunOfRunId", "startedAt", "status", "version", "workflowId", "workflowName"].sort(),
			);
		});

		it("is read back as a canceled run without a failed step", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			await fail(await begin(runId, NODE.yes), { retryInMs: 60_000 });

			const run = await cancel(runId);

			expect(await t.api.db.getRun(alice, runId)).toMatchObject({
				status: "canceled",
				cancellationRequestedAt: run.cancellationRequestedAt,
				finishedAt: run.finishedAt,
				outputs: [],
				failedStep: null,
			});
			expect((await t.api.db.listRuns(alice, { limit: 10, status: "canceled" })).runs.map((listed) => listed.id)).toEqual([runId]);
		});

		it("cancels a run that waits for a retry at once: nobody is working on it (decision F16)", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			await fail(await begin(runId, NODE.yes), { retryInMs: 60_000 });
			const waiting = await runRow(runId);
			expect((await t.api.db.listRuns(alice, { limit: 10, status: "waiting" })).runs.map((listed) => listed.id)).toEqual([runId]);

			const run = await cancel(runId);

			expect(waiting).toMatchObject({ status: "waiting", finished_at: null });
			expect(run).toMatchObject({ status: "canceled", startedAt: waiting.started_at, finishedAt: expect.any(Date) });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "failed_terminal" });
			expect(await jobCount(runId)).toBe(0);
			expect((await t.api.db.listRuns(alice, { limit: 10, status: "waiting" })).runs).toEqual([]);
		});

		it("cancels a test run", async () => {
			const workflowId = await workflowWithDraft();
			const runId = runOf(await t.api.db.createTestRun(alice, workflowId, { payload: null, validate: noProblems, findTrigger })).id;

			expect(await cancel(runId)).toMatchObject({ status: "canceled", mode: "test", version: null });
		});

		it("cancels a run of an archived workflow", async () => {
			const workflowId = await publishedWorkflow();
			const runId = await start(workflowId);
			await t.api.db.updateWorkflow(alice, workflowId, { archived: true });

			expect((await cancel(runId)).status).toBe("canceled");
			expect(await jobCount(runId)).toBe(0);
		});

		it("leaves the other runs of the workflow alone", async () => {
			const workflowId = await publishedWorkflow();
			const canceled = await start(workflowId);
			const other = await start(workflowId);

			await cancel(canceled);

			expect(await runRow(other)).toMatchObject({ status: "queued", cancellation_requested_at: null, finished_at: null });
			expect(await stepStatuses(other)).toEqual({ [NODE.trigger]: "pending" });
			expect(await jobCount(other)).toBe(1);
		});
	});

	describe("a run with a step in flight", () => {
		it("records the request and lets the step finish: the run keeps its status", async () => {
			const runId = await runAfterTrigger([NODE.yes, NODE.no]);
			await begin(runId, NODE.yes);

			const run = await cancel(runId);

			const row = await runRow(runId);
			expect(run).toMatchObject({ status: "running", finishedAt: null });
			expect(run.cancellationRequestedAt).toBeInstanceOf(Date);
			expect(row).toMatchObject({ status: "running", finished_at: null, cancellation_requested_at: run.cancellationRequestedAt });
			// The branch nobody had taken is closed; the one in flight is left to its worker.
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "running", [NODE.no]: "skipped" });
			expect(await attemptRows(runId, NODE.yes)).toEqual([expect.objectContaining({ attempt_no: 1, status: "running" })]);
			expect(await jobCount(runId)).toBe(1);
		});

		it("keeps the result of a step that succeeds after the cancel, and starts nothing after it", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			const held = await begin(runId, NODE.check);
			const requested = await cancel(runId);

			await complete(held, { output: { branch: "true" }, next: [NODE.yes], skipped: [NODE.no, NODE.other] });

			const row = await runRow(runId);
			expect(row).toMatchObject({ status: "canceled", cancellation_requested_at: requested.cancellationRequestedAt });
			expect(row.finished_at!.getTime()).toBeGreaterThanOrEqual(requested.cancellationRequestedAt!.getTime());
			// No row for a node after it: neither the next step nor the branch that was not taken.
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.check]: "succeeded" });
			expect((await stepRow(runId, NODE.check)).output_json).toEqual({ branch: "true" });
			expect(await attemptRows(runId, NODE.check)).toEqual([expect.objectContaining({ attempt_no: 1, status: "succeeded", error_code: null })]);
			expect(await jobCount(runId)).toBe(0);
		});

		it("is canceled, not succeeded, when the step in flight was the last one of the run", async () => {
			const runId = await runAfterTrigger([NODE.done]);
			const held = await begin(runId, NODE.done);
			await cancel(runId);

			await complete(held, { output: { answer: 42 } });

			const run = await t.api.db.getRun(alice, runId);
			expect(run).toMatchObject({ status: "canceled", finishedAt: expect.any(Date), failedStep: null });
			expect(run!.outputs).toEqual([{ nodeId: NODE.done, nodeName: "done", output: { answer: 42 } }]);
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.done]: "succeeded" });
		});

		it("keeps the result of a node that skipped itself after the cancel", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			const held = await begin(runId, NODE.yes);
			await cancel(runId);

			await complete(held, { status: "skipped", output: null, skipped: [NODE.done] });

			expect((await runRow(runId)).status).toBe("canceled");
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "skipped" });
		});

		it.each([
			["that could be retried is not retried", 0],
			["for good", undefined],
		])("records the real error of a step that fails after the cancel; a failure %s, and the run is canceled, not failed", async (_label, retryInMs) => {
			const runId = await runAfterTrigger([NODE.yes]);
			const held = await begin(runId, NODE.yes);
			const requested = await cancel(runId);

			await fail(held, { retryInMs });

			expect(await runRow(runId)).toMatchObject({ status: "canceled", cancellation_requested_at: requested.cancellationRequestedAt, finished_at: expect.any(Date) });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "failed_terminal" });
			expect(await attemptRows(runId, NODE.yes)).toEqual([
				expect.objectContaining({ attempt_no: 1, status: "failed_terminal", error_code: "UNKNOWN_ERROR", error_category: "unknown", error: "Connection reset", retry_at: null }),
			]);
			expect(await jobCount(runId)).toBe(0);
			// The step list shows the error; the run names no failed step, because that failure did not end it.
			expect((await t.api.db.getRun(alice, runId))!.failedStep).toBeNull();
		});

		it("refuses to begin a step whose job was claimed before the cancel: the step is skipped", async () => {
			const runId = await newRun();
			const lease = await claim(runId, NODE.trigger);

			const requested = await cancel(runId);
			const attempt = await t.worker.db.beginAttempt(lease);

			expect(requested).toMatchObject({ status: "queued", startedAt: null, finishedAt: null });
			expect(attempt).toBeNull();
			expect(await runRow(runId)).toMatchObject({ status: "canceled", started_at: null, finished_at: expect.any(Date) });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "skipped" });
			expect(await attemptRows(runId, NODE.trigger)).toEqual([]);
			expect(await jobCount(runId)).toBe(0);
		});

		it("refuses to begin the retry of a step whose job was claimed before the cancel: the step has failed for good", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			await fail(await begin(runId, NODE.yes), { retryInMs: 0 });
			const lease = await claim(runId, NODE.yes);

			const requested = await cancel(runId);
			const attempt = await t.worker.db.beginAttempt(lease);

			expect(requested.status).toBe("running");
			expect(attempt).toBeNull();
			expect((await runRow(runId)).status).toBe("canceled");
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "failed_terminal" });
			expect(await attemptRows(runId, NODE.yes)).toEqual([expect.objectContaining({ attempt_no: 1, status: "failed_retryable", error_code: "UNKNOWN_ERROR" })]);
			expect(await jobCount(runId)).toBe(0);
		});

		it("cancels a waiting run whose retry a worker has just taken, once that worker asks to begin", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			await fail(await begin(runId, NODE.yes), { retryInMs: 60_000 });
			await t.pool.query("UPDATE jobs SET available_at = NOW()");
			const lease = await claim(runId, NODE.yes);

			const requested = await cancel(runId);
			const attempt = await t.worker.db.beginAttempt(lease);

			// The run was never running again: the worker was told to stop before it began.
			expect(requested).toMatchObject({ status: "waiting", finishedAt: null });
			expect(attempt).toBeNull();
			expect((await runRow(runId)).status).toBe("canceled");
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "failed_terminal" });
			expect(await jobCount(runId)).toBe(0);
		});

		it("is canceled when the last of two branches in flight finishes", async () => {
			const runId = await runAfterTrigger([NODE.yes, NODE.no]);
			const yes = await begin(runId, NODE.yes);
			const no = await begin(runId, NODE.no);

			const requested = await cancel(runId);
			await complete(yes, { next: [NODE.done] });
			const between = await runRow(runId);
			await fail(no, { retryInMs: 0 });

			expect(requested.status).toBe("running");
			expect(between).toMatchObject({ status: "running", finished_at: null });
			expect(await runRow(runId)).toMatchObject({ status: "canceled", finished_at: expect.any(Date) });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "succeeded", [NODE.no]: "failed_terminal" });
			expect(await jobCount(runId)).toBe(0);
		});

		it("ends the branch that waits for a retry at once, and waits for the branch in flight", async () => {
			const runId = await runAfterTrigger([NODE.yes, NODE.no]);
			await fail(await begin(runId, NODE.no), { retryInMs: 60_000 });
			const yes = await begin(runId, NODE.yes);

			const requested = await cancel(runId);
			const whileStopping = await stepStatuses(runId);
			await complete(yes, { next: [NODE.done] });

			expect(requested.status).toBe("running");
			expect(whileStopping).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "running", [NODE.no]: "failed_terminal" });
			expect((await runRow(runId)).status).toBe("canceled");
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "succeeded", [NODE.no]: "failed_terminal" });
		});

		it("is not finished for a rerun until the step in flight has ended", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			const held = await begin(runId, NODE.check);
			await cancel(runId);

			const whileStopping = await t.api.db.rerunRun(alice, runId, { version: "same", findTrigger });
			await complete(held);
			const afterwards = await t.api.db.rerunRun(alice, runId, { version: "same", findTrigger });

			expect(whileStopping.status).toBe("not_finished");
			expect(afterwards.status).toBe("started");
		});
	});

	describe("a run with a step that waits (decision F21)", () => {
		/** Records that the step in flight asked to wait. */
		const park = (held: Held, delayMs = 60_000) => t.worker.db.parkStep({ ...held, output: { kept: true }, delayMs });

		it.each([
			["still waits", 60_000],
			["is due", 0],
		])("closes a step that %s, as it closes one that waits for a retry", async (_label, delayMs) => {
			const runId = await runAfterTrigger([NODE.yes]);
			await park(await begin(runId, NODE.yes), delayMs);
			const [before] = await attemptRows(runId, NODE.yes);
			const waiting = await stepRow(runId, NODE.yes);

			const run = await cancel(runId);

			expect(waiting.status).toBe("waiting");
			expect(run).toMatchObject({ status: "canceled", finishedAt: expect.any(Date) });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "failed_terminal" });
			// What the step did stays on record: it asked to wait, with this output, until this time.
			expect(before).toMatchObject({ attempt_no: 1, status: "succeeded", error_code: null });
			expect(await attemptRows(runId, NODE.yes)).toEqual([before]);
			expect(await stepRow(runId, NODE.yes)).toMatchObject({ output_json: { kept: true }, resume_at: waiting.resume_at });
			expect(await jobCount(runId)).toBe(0);
			expect(await t.worker.db.claimJob("late-worker", 30)).toBeNull();
		});

		it("cancels a run that waits for a delay at once: nobody is working on it (decision F16)", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			await park(await begin(runId, NODE.yes));
			const waiting = await runRow(runId);

			const run = await cancel(runId);

			expect(waiting).toMatchObject({ status: "waiting", finished_at: null });
			expect(run).toMatchObject({ status: "canceled", startedAt: waiting.started_at });
			expect((await t.api.db.listRuns(alice, { limit: 10, status: "waiting" })).runs).toEqual([]);
		});

		it("is read back as a canceled run without a failed step, and without the output of the step that waited", async () => {
			const runId = await runAfterTrigger([NODE.done]);
			await park(await begin(runId, NODE.done));

			await cancel(runId);

			expect(await t.api.db.getRun(alice, runId)).toMatchObject({ status: "canceled", outputs: [], failedStep: null });
		});

		it("refuses to wake a step whose job was claimed before the cancel: the step is closed", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			await park(await begin(runId, NODE.yes), 0);
			const lease = await claim(runId, NODE.yes);

			const requested = await cancel(runId);
			const attempt = await t.worker.db.beginAttempt(lease);

			expect(requested).toMatchObject({ status: "running", finishedAt: null });
			expect(attempt).toBeNull();
			expect((await runRow(runId)).status).toBe("canceled");
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "failed_terminal" });
			expect(await attemptRows(runId, NODE.yes)).toEqual([expect.objectContaining({ attempt_no: 1, status: "succeeded" })]);
			expect(await jobCount(runId)).toBe(0);
		});

		it("lets a worker that is waking the step finish it: the result is kept, and nothing is started after it", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			await park(await begin(runId, NODE.yes), 0);
			const woken = await begin(runId, NODE.yes);

			const requested = await cancel(runId);
			await complete(woken, { output: { kept: true }, next: [NODE.done] });

			expect(requested).toMatchObject({ status: "running", finishedAt: null });
			expect((await runRow(runId)).status).toBe("canceled");
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "succeeded" });
			expect(await attemptRows(runId, NODE.yes)).toEqual([expect.objectContaining({ attempt_no: 1, status: "succeeded" })]);
			expect(await jobCount(runId)).toBe(0);
		});

		it("does not let a step in flight begin a wait after the cancel: its output is kept, and the run is canceled", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			const held = await begin(runId, NODE.yes);
			const requested = await cancel(runId);

			const result = await park(held);

			expect(requested.status).toBe("running");
			expect(result).toEqual({ status: "closed" });
			expect(await runRow(runId)).toMatchObject({ status: "canceled", finished_at: expect.any(Date) });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "failed_terminal" });
			expect(await attemptRows(runId, NODE.yes)).toEqual([expect.objectContaining({ attempt_no: 1, status: "succeeded", error_code: null })]);
			expect((await stepRow(runId, NODE.yes)).output_json).toEqual({ kept: true });
			expect(await jobCount(runId)).toBe(0);
		});

		it("closes the branch that waits at once, and waits for the branch in flight", async () => {
			const runId = await runAfterTrigger([NODE.yes, NODE.no]);
			await park(await begin(runId, NODE.no));
			const yes = await begin(runId, NODE.yes);

			const requested = await cancel(runId);
			const whileStopping = await stepStatuses(runId);
			await complete(yes, { next: [NODE.done] });

			expect(requested.status).toBe("running");
			expect(whileStopping).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "running", [NODE.no]: "failed_terminal" });
			expect((await runRow(runId)).status).toBe("canceled");
		});
	});

	describe("a job whose lease has ended", () => {
		it("counts as held by nobody: the step is abandoned and the run canceled at once", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			const held = await begin(runId, NODE.check);
			await expireLease(t.pool, held.jobId);

			const run = await cancel(runId);

			expect(run.status).toBe("canceled");
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.check]: "failed_terminal" });
			expect(await attemptRows(runId, NODE.check)).toEqual([
				expect.objectContaining({ attempt_no: 1, status: "failed_terminal", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned", finished_at: expect.any(Date) }),
			]);
			expect(await jobCount(runId)).toBe(0);
		});

		it("drops the result of a worker that is alive but past its lease", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			const held = await begin(runId, NODE.check);
			await expireLease(t.pool, held.jobId);
			await cancel(runId);
			const before = await stepRow(runId, NODE.check);

			await expect(complete(held, { output: { late: true }, next: [NODE.yes] })).rejects.toBeInstanceOf(FencingError);
			await expect(fail(held)).rejects.toBeInstanceOf(FencingError);

			expect(await stepRow(runId, NODE.check)).toEqual(before);
			expect(before.output_json).toBeNull();
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.check]: "failed_terminal" });
			expect((await runRow(runId)).status).toBe("canceled");
		});

		it("skips a step whose job was claimed and never begun", async () => {
			const runId = await newRun();
			const lease = await claim(runId, NODE.trigger);
			await expireLease(t.pool, lease.jobId);

			const run = await cancel(runId);

			expect(run).toMatchObject({ status: "canceled", startedAt: null });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "skipped" });
			await expect(t.worker.db.beginAttempt(lease)).rejects.toBeInstanceOf(FencingError);
		});

		it("is removed by a second cancel when it ended after the first", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			const held = await begin(runId, NODE.check);

			const first = await cancel(runId);
			await expireLease(t.pool, held.jobId);
			const second = await cancel(runId);

			expect(first).toMatchObject({ status: "running", finishedAt: null });
			expect(second).toMatchObject({ status: "canceled", cancellationRequestedAt: first.cancellationRequestedAt, finishedAt: expect.any(Date) });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.check]: "failed_terminal" });
			expect(await attemptRows(runId, NODE.check)).toEqual([expect.objectContaining({ attempt_no: 1, status: "failed_terminal", error_code: "ATTEMPT_ABANDONED" })]);
			expect(await jobCount(runId)).toBe(0);
		});

		it("is refused to the worker that claims it after the cancel: the abandoned step is not executed again", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			const held = await begin(runId, NODE.check);
			await cancel(runId);
			await expireLease(t.pool, held.jobId);

			const job = await t.worker.db.claimJob("second-worker", 30);
			const attempt = await t.worker.db.beginAttempt({ jobId: job!.id, workerId: "second-worker", leaseToken: job!.lease_token, stepExecutionId: job!.step_execution_id });

			expect(job!.id).toBe(held.jobId);
			expect(attempt).toBeNull();
			expect((await runRow(runId)).status).toBe("canceled");
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.check]: "failed_terminal" });
			expect(await attemptRows(runId, NODE.check)).toEqual([expect.objectContaining({ attempt_no: 1, status: "failed_terminal", error_code: "ATTEMPT_ABANDONED" })]);
			expect(await jobCount(runId)).toBe(0);
		});

		it("is removed when the other branch finishes: the run does not wait for a worker that is gone", async () => {
			const runId = await runAfterTrigger([NODE.yes, NODE.no]);
			const yes = await begin(runId, NODE.yes);
			const no = await begin(runId, NODE.no);
			await cancel(runId);
			await expireLease(t.pool, no.jobId);

			await complete(yes);

			expect((await runRow(runId)).status).toBe("canceled");
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "succeeded", [NODE.no]: "failed_terminal" });
			expect(await jobCount(runId)).toBe(0);
		});
	});

	describe("a cancel that is repeated", () => {
		it("keeps the time of the first request while the run is stopping", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			await begin(runId, NODE.check);
			await cancel(runId);
			await t.pool.query("UPDATE runs SET cancellation_requested_at = '2026-03-01T10:00:00Z' WHERE id = $1", [runId]);

			const again = await cancel(runId);

			expect(again).toMatchObject({ status: "running", finishedAt: null, cancellationRequestedAt: new Date("2026-03-01T10:00:00Z") });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.check]: "running" });
			expect(await jobCount(runId)).toBe(1);
		});

		it("changes nothing once the run is canceled", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			const first = await cancel(runId);
			const row = await runRow(runId);
			const step = await stepRow(runId, NODE.check);

			const again = await cancel(runId);

			expect(again).toEqual(first);
			expect(await runRow(runId)).toEqual(row);
			expect(await stepRow(runId, NODE.check)).toEqual(step);
		});

		it("accepts a run that is canceled without a request on record, and does not invent one", async () => {
			const runId = await newRun();
			await finish(runId, "canceled");
			const row = await runRow(runId);

			expect(await cancel(runId)).toMatchObject({ status: "canceled", cancellationRequestedAt: null });
			expect(await runRow(runId)).toEqual(row);
		});
	});

	describe("refusals", () => {
		it("answers not_found for a run that does not exist", async () => {
			await newRun();

			expect(await t.api.db.cancelRun(alice, UNKNOWN_ID)).toEqual({ status: "not_found" });
		});

		it("answers not_found for another user's run, and leaves it alone", async () => {
			const runId = await newRun(alice);

			expect(await t.api.db.cancelRun(bob, runId)).toEqual({ status: "not_found" });
			expect(await runRow(runId)).toMatchObject({ status: "queued", cancellation_requested_at: null, finished_at: null });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "pending" });
			expect(await jobCount(runId)).toBe(1);
		});

		it.each(["succeeded", "failed"])("refuses a run that has %s, and writes nothing", async (status) => {
			const runId = await newRun();
			await finish(runId, status);
			const row = await runRow(runId);

			expect(await t.api.db.cancelRun(alice, runId)).toEqual({ status: "finished", runStatus: status });
			expect(await runRow(runId)).toEqual(row);
			expect(row.cancellation_requested_at).toBeNull();
		});

		it("refuses a run that a worker finished", async () => {
			const runId = await runAfterTrigger([NODE.done]);
			await complete(await begin(runId, NODE.done));

			expect(await t.api.db.cancelRun(alice, runId)).toEqual({ status: "finished", runStatus: "succeeded" });
		});

		it("refuses a failed run that still has a branch in flight, and leaves that branch to its worker", async () => {
			const runId = await runAfterTrigger([NODE.yes, NODE.no]);
			const yes = await begin(runId, NODE.yes);
			await fail(await begin(runId, NODE.no));

			expect(await t.api.db.cancelRun(alice, runId)).toEqual({ status: "finished", runStatus: "failed" });
			expect(await stepStatuses(runId)).toEqual({ [NODE.trigger]: "succeeded", [NODE.yes]: "running", [NODE.no]: "failed_terminal" });
			expect(await jobCount(runId)).toBe(1);
			await complete(yes);
			expect(await runRow(runId)).toMatchObject({ status: "failed", cancellation_requested_at: null });
		});
	});

	describe("at the same time as a worker", { timeout: 30_000 }, () => {
		it("ends as canceled whether the cancel or the result of the step in flight is written first", async () => {
			for (let round = 0; round < 10; round++) {
				const runId = await runAfterTrigger([NODE.check]);
				const held = await begin(runId, NODE.check);

				const [run] = await Promise.all([cancel(runId), complete(held, { next: [NODE.yes], skipped: [NODE.no] })]);

				// Written first, the result created the next step and the cancel skipped it. Written second, it created nothing.
				const statuses = await stepStatuses(runId);
				expect(["running", "canceled"]).toContain(run.status);
				expect((await runRow(runId)).status).toBe("canceled");
				expect(statuses[NODE.check]).toBe("succeeded");
				expect(Object.values(statuses).filter((status) => UNFINISHED.includes(status))).toEqual([]);
				expect(await jobCount(runId)).toBe(0);
			}
		});

		it("leaves nothing behind when a worker takes the job of a queued run while the cancel arrives", async () => {
			for (let round = 0; round < 10; round++) {
				const runId = await newRun();

				/** Takes the job and records a result, like a worker whose node returns at once. */
				const work = async (): Promise<void> => {
					const job = await t.worker.db.claimJob(`worker-${round}`, 30);
					if (!job) return;
					const lease: Lease = { jobId: job.id, workerId: `worker-${round}`, leaseToken: job.lease_token, stepExecutionId: job.step_execution_id };
					const attempt = await t.worker.db.beginAttempt(lease);
					if (attempt) await complete({ ...lease, attemptNo: attempt.attemptNo }, { next: [NODE.check] });
				};

				await Promise.all([cancel(runId), work()]);

				const statuses = await stepStatuses(runId);
				expect((await runRow(runId)).status).toBe("canceled");
				expect(Object.values(statuses).filter((status) => UNFINISHED.includes(status))).toEqual([]);
				expect(await jobCount(runId)).toBe(0);
			}
		});
	});
});
