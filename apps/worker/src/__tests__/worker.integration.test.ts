import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { FencingError } from "@tinyflow/database";
import { assertWorkerSeesEveryRow, createTestDatabase, expireLease, seedRun, seedWorkflowVersion, type TestDatabase } from "@tinyflow/database/testing";
import { NodeRegistry, REDACTED } from "@tinyflow/engine";
import { registerBuiltinNodes } from "@tinyflow/nodes";
import type { NodeDefinition, NodeLogRecord, WorkflowDefinition } from "@tinyflow/schemas";
import { fakeNode, id, workflow } from "./test-helpers.js";
import { WorkflowWorker, type WorkerLogEntry, type WorkerOptions } from "../worker.js";

// The Phase 1 proof: real workers against a real PostgreSQL, checked by
// reading the tables afterwards. Skipped unless TEST_DATABASE_URL points at
// a disposable server (see @tinyflow/database/testing).
const url = process.env.TEST_DATABASE_URL;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** trigger -> fake (kind httpRequest) -> end */
const fakeFlow = workflow(
	[
		{ n: 1, kind: "manualTrigger" },
		{ n: 2, kind: "httpRequest" },
		{ n: 3, kind: "end" },
	],
	[
		[1, "default", 2],
		[2, "default", 3],
	],
);

describe.skipIf(!url)("worker against PostgreSQL", { timeout: 30_000 }, () => {
	let t: TestDatabase;

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
	});

	afterAll(async () => {
		await t?.destroy();
	});

	beforeEach(async () => {
		await t.pool.query("TRUNCATE runs CASCADE");
	});

	function makeWorker(options: Partial<WorkerOptions> & { nodes?: NodeDefinition[] } = {}) {
		const { nodes = [], ...workerOptions } = options;
		const registry = registerBuiltinNodes(new NodeRegistry());
		for (const node of nodes) registry.register(node);

		const nodeLogs: NodeLogRecord[] = [];
		const workerLogs: WorkerLogEntry[] = [];
		const worker = new WorkflowWorker({
			store: t.worker.db,
			registry,
			logger: { log: (record) => nodeLogs.push(record) },
			log: (entry) => workerLogs.push(entry),
			retryDelayMs: 0,
			pollIntervalMs: 5,
			...workerOptions,
		});
		return { worker, nodeLogs, workerLogs };
	}

	async function startRun(definition: WorkflowDefinition, payload: unknown): Promise<string> {
		const versionId = await seedWorkflowVersion(t.pool, definition);
		const { runId } = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: id(1), triggerPayload: payload });
		return runId;
	}

	const runStatus = async (runId: string): Promise<string> => (await t.pool.query("SELECT status FROM runs WHERE id = $1", [runId])).rows[0].status;
	const isOver = (status: string) => status === "succeeded" || status === "failed";

	/**
	 * Lets one worker process jobs until the run is over. Polls rather than
	 * stopping at the first empty claim: a retry becomes claimable when the
	 * database's clock passes a time computed on this machine's clock.
	 */
	async function runUntilOver(worker: WorkflowWorker, runId: string): Promise<string> {
		// Without this, a worker that is shown no row is waited for until the deadline below.
		await assertWorkerSeesEveryRow(t);
		const deadline = Date.now() + 20_000;
		for (;;) {
			const worked = await worker.runOnce();
			const status = await runStatus(runId);
			if (isOver(status)) return status;
			if (Date.now() > deadline) throw new Error(`Run ${runId} is still ${status}`);
			if (!worked) await sleep(20);
		}
	}

	interface StepRow {
		id: string;
		status: string;
		input_json: unknown;
		output_json: unknown;
	}

	/** The run's steps by node number. Fails if a node has more than one step. */
	async function stepsOf(runId: string): Promise<Record<number, StepRow>> {
		const result = await t.pool.query<StepRow & { node_id: string }>("SELECT id, node_id, status, input_json, output_json FROM step_executions WHERE run_id = $1", [runId]);
		const steps: Record<number, StepRow> = {};
		for (const row of result.rows) {
			const n = Number(row.node_id.slice(-12));
			if (steps[n]) throw new Error(`Node ${n} has more than one step`);
			steps[n] = row;
		}
		return steps;
	}

	const statusesOf = async (runId: string) => Object.fromEntries(Object.entries(await stepsOf(runId)).map(([n, step]) => [n, step.status]));

	const attemptsOf = async (stepExecutionId: string) =>
		(await t.pool.query("SELECT attempt_no, status, error_code FROM step_attempts WHERE step_execution_id = $1 ORDER BY attempt_no", [stepExecutionId])).rows;

	const jobCount = async (): Promise<number> => (await t.pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n;

	it("runs a multi-step workflow to the end, passing data from step to step", async () => {
		const definition = workflow(
			[
				{ n: 1, kind: "manualTrigger", name: "start" },
				{
					n: 2,
					kind: "set",
					name: "shape",
					config: {
						fields: [
							{ name: "order.total", value: "{{ trigger.amount }}" },
							{ name: "greeting", value: "hello {{ trigger.user }}" },
						],
					},
				},
				{ n: 3, kind: "log", name: "audit", config: { level: "warn", message: "order by {{ input.user }}: {{ input.order.total }}" } },
				{ n: 4, kind: "end", config: { output: { total: "{{ nodes.shape.output.order.total }}", user: "{{ trigger.user }}" } } },
			],
			[
				[1, "default", 2],
				[2, "default", 3],
				[3, "default", 4],
			],
		);
		const payload = { user: "ada", amount: 250, password: "hunter2" };
		const runId = await startRun(definition, payload);
		const { worker, nodeLogs } = makeWorker();

		expect(await runUntilOver(worker, runId)).toBe("succeeded");

		const shaped = { ...payload, order: { total: 250 }, greeting: "hello ada" };
		const steps = await stepsOf(runId);
		expect(steps[1]).toMatchObject({ status: "succeeded", input_json: payload, output_json: payload });
		expect(steps[2]).toMatchObject({ status: "succeeded", input_json: payload, output_json: shaped });
		expect(steps[3]).toMatchObject({ status: "succeeded", input_json: shaped, output_json: shaped });
		expect(steps[4]).toMatchObject({ status: "succeeded", input_json: shaped, output_json: { total: 250, user: "ada" } });

		// The log node wrote exactly one record, with the secret-looking field removed.
		expect(nodeLogs).toEqual([
			{ level: "warn", message: "order by ada: 250", data: { ...shaped, password: REDACTED }, runId, nodeId: id(3), attempt: 1 },
		]);

		for (const step of Object.values(steps)) {
			expect(await attemptsOf(step.id)).toEqual([{ attempt_no: 1, status: "succeeded", error_code: null }]);
		}
		const run = (await t.pool.query("SELECT started_at, finished_at FROM runs WHERE id = $1", [runId])).rows[0];
		expect(run.started_at).toBeInstanceOf(Date);
		expect(run.finished_at).toBeInstanceOf(Date);
		expect(await jobCount()).toBe(0);
	});

	describe("branching", () => {
		// start -> check -+- true --> audit -> approved
		//                 +- false -> rejected
		const definition = workflow(
			[
				{ n: 1, kind: "manualTrigger", name: "start" },
				{ n: 2, kind: "ifElse", config: { condition: "{{ input.amount > 100 }}" } },
				{ n: 3, kind: "log", config: { message: "large order" } },
				{ n: 4, kind: "end", config: { output: { approved: true } } },
				{ n: 5, kind: "end", config: { output: { approved: false } } },
			],
			[
				[1, "default", 2],
				[2, "true", 3],
				[3, "default", 4],
				[2, "false", 5],
			],
		);

		it("runs the branch the condition selects and marks the other one skipped", async () => {
			const runId = await startRun(definition, { amount: 250 });
			const { worker, nodeLogs } = makeWorker();

			expect(await runUntilOver(worker, runId)).toBe("succeeded");
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "succeeded", 3: "succeeded", 4: "succeeded", 5: "skipped" });
			expect((await stepsOf(runId))[4].output_json).toEqual({ approved: true });
			expect(nodeLogs).toHaveLength(1);
		});

		it("skips every node of the branch that was not taken, not just the first", async () => {
			const runId = await startRun(definition, { amount: 5 });
			const { worker, nodeLogs } = makeWorker();

			expect(await runUntilOver(worker, runId)).toBe("succeeded");
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "succeeded", 3: "skipped", 4: "skipped", 5: "succeeded" });
			expect(nodeLogs).toEqual([]);
			expect(await jobCount()).toBe(0);
		});
	});

	describe("failures", () => {
		it("fails the run on an error that retrying cannot fix, without running anything downstream", async () => {
			const definition = workflow(
				[
					{ n: 1, kind: "manualTrigger" },
					{ n: 2, kind: "set", config: { fields: [{ name: "total", value: "{{ input.amount }}" }] } },
					{ n: 3, kind: "end" },
				],
				[
					[1, "default", 2],
					[2, "default", 3],
				],
			);
			const runId = await startRun(definition, { user: "ada" });
			const { worker } = makeWorker();

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "failed_terminal" });
			expect(steps[2].output_json).toBeNull();
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "failed_terminal", error_code: "EXPR_MISSING_REFERENCE" }]);
			expect(await jobCount()).toBe(0);
		});

		it("retries a step that fails with an unknown error, and carries on once it succeeds", async () => {
			const seen: Array<{ attempt: number; idempotencyKey: string }> = [];
			const flaky = fakeNode(async (_config, input, context) => {
				seen.push({ attempt: context.attempt, idempotencyKey: context.idempotencyKey });
				if (context.attempt === 1) throw new Error("connect ECONNRESET");
				return { type: "success", output: { ...(input as object), fetched: true }, selectedPort: "default" };
			});
			const runId = await startRun(fakeFlow, { n: 1 });
			const { worker } = makeWorker({ nodes: [flaky] });

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const steps = await stepsOf(runId);
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "UNKNOWN_ERROR" },
				{ attempt_no: 2, status: "succeeded", error_code: null },
			]);
			expect(seen.map((call) => call.attempt)).toEqual([1, 2]);
			expect(seen[0].idempotencyKey).toBe(seen[1].idempotencyKey);
			expect(steps[3]).toMatchObject({ status: "succeeded", output_json: { n: 1, fetched: true } });
		});

		it("gives up after the attempt limit and fails the run", async () => {
			let calls = 0;
			const broken = fakeNode(async () => {
				calls++;
				throw new Error("service unavailable");
			});
			const runId = await startRun(fakeFlow, {});
			const { worker } = makeWorker({ nodes: [broken] });

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(calls).toBe(3);
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "UNKNOWN_ERROR" },
				{ attempt_no: 2, status: "failed_retryable", error_code: "UNKNOWN_ERROR" },
				{ attempt_no: 3, status: "failed_terminal", error_code: "UNKNOWN_ERROR" },
			]);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "failed_terminal" });
			expect(await jobCount()).toBe(0);
		});
	});

	describe("crash recovery", () => {
		it("hands a step to another worker when its lease expires, and refuses the first worker's late result", async () => {
			let releaseA: () => void = () => {};
			let aIsExecuting: () => void = () => {};
			const aStarted = new Promise<void>((resolve) => (aIsExecuting = resolve));
			const attemptsSeen: number[] = [];

			// Attempt 1 hangs, like a worker that froze mid-step; attempt 2 answers at once.
			const node = fakeNode(async (_config, _input, context) => {
				attemptsSeen.push(context.attempt);
				if (context.attempt === 1) {
					aIsExecuting();
					await new Promise<void>((resolve) => (releaseA = resolve));
					return { type: "success", output: { from: "a" }, selectedPort: "default" };
				}
				return { type: "success", output: { from: "b" }, selectedPort: "default" };
			});

			const runId = await startRun(fakeFlow, {});
			// Before a worker is waited for: one that is shown no row never reaches the node, and `aStarted` is waited for in vain.
			await assertWorkerSeesEveryRow(t);
			const a = makeWorker({ nodes: [node], workerId: "worker-a" });
			const b = makeWorker({ nodes: [node], workerId: "worker-b" });

			expect(await b.worker.runOnce()).toBe(true); // the trigger step

			const aRun = a.worker.runOnce();
			await aStarted;

			// While A is stuck its job is invisible to B...
			expect(await b.worker.runOnce()).toBe(false);

			// ...until the lease runs out.
			const job = (await t.pool.query("SELECT id FROM jobs WHERE claimed_by = 'worker-a'")).rows[0];
			await expireLease(t.pool, job.id);
			expect(await runUntilOver(b.worker, runId)).toBe("succeeded");

			// A wakes up and tries to commit. It is refused and changes nothing.
			releaseA();
			expect(await aRun).toBe(true);
			expect(a.workerLogs.some((entry) => entry.level === "warn" && entry.message.includes("no longer holds"))).toBe(true);

			const steps = await stepsOf(runId); // also proves one step per node
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "succeeded", 3: "succeeded" });
			expect(steps[2].output_json).toEqual({ from: "b" });
			expect(steps[3].input_json).toEqual({ from: "b" });
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED" },
				{ attempt_no: 2, status: "succeeded", error_code: null },
			]);
			expect(attemptsSeen).toEqual([1, 2]);
			expect(await runStatus(runId)).toBe("succeeded");
			expect(await jobCount()).toBe(0);
		});

		it("refuses a late write made directly with the old lease", async () => {
			const node = fakeNode(async () => ({ type: "success", output: { from: "b" }, selectedPort: "default" }));
			const runId = await startRun(fakeFlow, {});
			const { worker } = makeWorker({ nodes: [node], workerId: "worker-b" });
			await worker.runOnce(); // the trigger step

			// Worker A claims the step, starts it, and dies.
			const job = await t.worker.db.claimJob("worker-a", 30);
			if (!job) throw new Error("Expected a job to claim");
			const lease = { jobId: job.id, workerId: "worker-a", leaseToken: job.lease_token, stepExecutionId: job.step_execution_id };
			expect(await t.worker.db.beginAttempt(lease)).toEqual({ attemptNo: 1 });
			await expireLease(t.pool, job.id);

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			await expect(t.worker.db.completeStep({ ...lease, attemptNo: 1, output: { from: "a" }, next: [{ nodeId: id(3), input: { from: "a" } }], skippedNodeIds: [] })).rejects.toBeInstanceOf(
				FencingError,
			);
			await expect(t.worker.db.failStep({ ...lease, attemptNo: 1, error: "late", errorCode: "LATE" })).rejects.toBeInstanceOf(FencingError);

			const steps = await stepsOf(runId);
			expect(steps[2].output_json).toEqual({ from: "b" });
			expect(await runStatus(runId)).toBe("succeeded");
		});

		it("stops handing out a step that keeps taking its worker down", async () => {
			let executed = false;
			const node = fakeNode(async () => {
				executed = true;
				return { type: "success", output: {}, selectedPort: "default" };
			});
			const runId = await startRun(fakeFlow, {});
			const { worker } = makeWorker({ nodes: [node] });
			await worker.runOnce(); // the trigger step

			// Three workers in a row claim the step, start it, and die.
			for (const workerId of ["dead-1", "dead-2", "dead-3"]) {
				const job = await t.worker.db.claimJob(workerId, 30);
				if (!job) throw new Error("Expected a job to claim");
				await t.worker.db.beginAttempt({ jobId: job.id, workerId, leaseToken: job.lease_token, stepExecutionId: job.step_execution_id });
				await expireLease(t.pool, job.id);
			}

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(executed).toBe(false);
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED" },
				{ attempt_no: 2, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED" },
				{ attempt_no: 3, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED" },
				{ attempt_no: 4, status: "failed_terminal", error_code: "MAX_ATTEMPTS_EXCEEDED" },
			]);
			expect(await jobCount()).toBe(0);
		});
	});

	describe("several workers", () => {
		it("executes every step of every run exactly once", async () => {
			const executions = new Map<string, number>();
			const counting = fakeNode(async (_config, input, context) => {
				executions.set(context.runId, (executions.get(context.runId) ?? 0) + 1);
				await sleep(5); // long enough for the workers to interleave
				return { type: "success", output: input, selectedPort: "default" };
			});

			const versionId = await seedWorkflowVersion(t.pool, fakeFlow);
			const runIds: string[] = [];
			for (let n = 0; n < 12; n++) {
				const { runId } = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: id(1), triggerPayload: { n } });
				runIds.push(runId);
			}
			// Before the workers start: one that is shown no row is otherwise waited for until the deadline below.
			await assertWorkerSeesEveryRow(t);

			const workers = [1, 2, 3, 4].map((n) => makeWorker({ nodes: [counting], workerId: `worker-${n}` }).worker);
			const loops = workers.map((worker) => worker.start());

			const deadline = Date.now() + 20_000;
			for (;;) {
				const open = (await t.pool.query("SELECT count(*)::int AS n FROM runs WHERE status NOT IN ('succeeded', 'failed')")).rows[0].n;
				if (open === 0) break;
				if (Date.now() > deadline) throw new Error(`${open} runs did not finish`);
				await sleep(20);
			}
			await Promise.all(workers.map((worker) => worker.stop()));
			await Promise.all(loops);

			for (const [index, runId] of runIds.entries()) {
				expect(await runStatus(runId)).toBe("succeeded");
				expect(executions.get(runId)).toBe(1);
				expect((await stepsOf(runId))[3].output_json).toEqual({ n: index });
			}

			const attempts = (await t.pool.query("SELECT status, count(*)::int AS n FROM step_attempts GROUP BY status")).rows;
			expect(attempts).toEqual([{ status: "succeeded", n: 12 * 3 }]);
			expect(await jobCount()).toBe(0);
		});

		it("finishes the step in flight when stopped, leaving nothing half-done", async () => {
			let release: () => void = () => {};
			let executing: () => void = () => {};
			const started = new Promise<void>((resolve) => (executing = resolve));
			const slow = fakeNode(async (_config, input) => {
				executing();
				await new Promise<void>((resolve) => (release = resolve));
				return { type: "success", output: input, selectedPort: "default" };
			});

			const runId = await startRun(fakeFlow, {});
			// Before the worker starts: one that is shown no row never reaches the slow node, and `started` is waited for in vain.
			await assertWorkerSeesEveryRow(t);
			const { worker } = makeWorker({ nodes: [slow] });
			const loop = worker.start();
			await started;

			const stopping = worker.stop();
			release();
			await stopping;
			await loop;

			// The slow step was committed and its successor scheduled, but not started.
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "succeeded", 3: "pending" });
			expect(await attemptsOf((await stepsOf(runId))[2].id)).toEqual([{ attempt_no: 1, status: "succeeded", error_code: null }]);
			expect(await jobCount()).toBe(1);
		});
	});
});
