import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { FencingError } from "@tinyflow/database";
import { assertWorkerSeesEveryRow, createTestDatabase, expireLease, seedRun, seedWorkflowVersion, type TestDatabase } from "@tinyflow/database/testing";
import { NodeRegistry, REDACTED } from "@tinyflow/engine";
import { registerBuiltinNodes } from "@tinyflow/nodes";
import type { NodeDefinition, NodeLogRecord, WorkflowDefinition, WorkflowNode } from "@tinyflow/schemas";
import { RETRYING, failure, fakeNode, id, workflow } from "./test-helpers.js";
import { WorkflowWorker, type WorkerLogEntry, type WorkerOptions } from "../worker.js";

// The Phase 1 proof: real workers against a real PostgreSQL, checked by
// reading the tables afterwards. Skipped unless TEST_DATABASE_URL points at
// a disposable server (see @tinyflow/database/testing).
const url = process.env.TEST_DATABASE_URL;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const DAY_MS = 24 * 60 * 60 * 1000;

/** trigger -> fake (kind httpRequest) -> end, where the fake node may state a retry policy of its own. */
const flowAround = (retry?: WorkflowNode["retry"]): WorkflowDefinition =>
	workflow(
		[
			{ n: 1, kind: "manualTrigger" },
			{ n: 2, kind: "httpRequest", retry },
			{ n: 3, kind: "end" },
		],
		[
			[1, "default", 2],
			[2, "default", 3],
		],
	);

const fakeFlow = flowAround();

/** A node whose remote system is down: an error that trying again can fix. */
const down: NodeDefinition["execute"] = async () => {
	throw failure("HTTP_503", "server_error", "Service unavailable");
};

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
			// With full jitter a retry waits a random part of its delay: here, no time at all.
			random: () => 0,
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
	 * stopping at the first empty claim: a retry becomes claimable only when
	 * its time has come.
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
		(await t.pool.query("SELECT attempt_no, status, error_code, error_category FROM step_attempts WHERE step_execution_id = $1 ORDER BY attempt_no", [stepExecutionId])).rows;

	/** A worker that died after it began the step whose job is next in the queue. */
	async function loseWorker(workerId: string): Promise<void> {
		const job = await t.worker.db.claimJob(workerId, 30);
		if (!job) throw new Error("Expected a job to claim");
		await t.worker.db.beginAttempt({ jobId: job.id, workerId, leaseToken: job.lease_token, stepExecutionId: job.step_execution_id });
		await expireLease(t.pool, job.id);
	}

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
			expect(await attemptsOf(step.id)).toEqual([{ attempt_no: 1, status: "succeeded", error_code: null, error_category: null }]);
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
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "failed_terminal", error_code: "EXPR_MISSING_REFERENCE", error_category: "validation" }]);
			expect(await jobCount()).toBe(0);
		});

		it("fails a step of a kind without a retry policy at its first error, even one that trying again could fix", async () => {
			let calls = 0;
			const once = fakeNode(async () => {
				calls++;
				throw failure("HTTP_503", "server_error", "Service unavailable");
			});
			const runId = await startRun(fakeFlow, {});
			const { worker } = makeWorker({ nodes: [once] });

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(calls).toBe(1);
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "failed_terminal", error_code: "HTTP_503", error_category: "server_error" }]);
			expect(await jobCount()).toBe(0);
		});
	});

	describe("retries (decisions F5, F16, F17, and F19)", () => {
		const ownerOf = async (runId: string): Promise<string> => (await t.pool.query("SELECT owner_id FROM runs WHERE id = $1", [runId])).rows[0].owner_id;

		/** Each attempt of a step with the wait it was given, and whether the next attempt began after that wait. */
		const attemptTimesOf = async (stepExecutionId: string) =>
			(
				await t.pool.query(
					`
					SELECT attempt_no, status, error_code, error_category,
						(EXTRACT(EPOCH FROM (retry_at - finished_at)) * 1000)::float8 AS wait_ms,
						LEAD(started_at) OVER (ORDER BY attempt_no) >= retry_at AS next_began_after_it
					FROM step_attempts
					WHERE step_execution_id = $1
					ORDER BY attempt_no
					`,
					[stepExecutionId],
				)
			).rows;

		it("retries a step that fails with an error its policy names, and carries on once it succeeds", async () => {
			const seen: Array<{ attempt: number; idempotencyKey: string }> = [];
			const flaky = fakeNode(
				async (_config, input, context) => {
					seen.push({ attempt: context.attempt, idempotencyKey: context.idempotencyKey });
					if (context.attempt === 1) throw failure("ECONNRESET", "network", "connect ECONNRESET");
					return { type: "success", output: { ...(input as object), fetched: true }, selectedPort: "default" };
				},
				{ defaultRetry: RETRYING },
			);
			const runId = await startRun(fakeFlow, { n: 1 });
			const { worker } = makeWorker({ nodes: [flaky] });

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const steps = await stepsOf(runId);
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ECONNRESET", error_category: "network" },
				{ attempt_no: 2, status: "succeeded", error_code: null, error_category: null },
			]);
			expect(seen.map((call) => call.attempt)).toEqual([1, 2]);
			expect(seen[0].idempotencyKey).toBe(seen[1].idempotencyKey);
			expect(steps[3]).toMatchObject({ status: "succeeded", output_json: { n: 1, fetched: true } });
		});

		it("records three attempts of a step that fails twice and then succeeds, each with its category and the time of its retry", async () => {
			const flaky = fakeNode(
				async (_config, input, context) => {
					if (context.attempt === 1) throw failure("HTTP_TIMEOUT", "timeout", "No answer within 10 s");
					if (context.attempt === 2) throw failure("HTTP_503", "server_error", "Service unavailable");
					return { type: "success", output: input, selectedPort: "default" };
				},
				{ defaultRetry: RETRYING },
			);
			// Without jitter the waits are known: 100 ms, then twice that.
			const runId = await startRun(flowAround({ jitter: "none", initialDelayMs: 100 }), { n: 1 });
			const { worker } = makeWorker({ nodes: [flaky] });

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const steps = await stepsOf(runId);
			expect(await attemptTimesOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "HTTP_TIMEOUT", error_category: "timeout", wait_ms: 100, next_began_after_it: true },
				{ attempt_no: 2, status: "failed_retryable", error_code: "HTTP_503", error_category: "server_error", wait_ms: 200, next_began_after_it: true },
				{ attempt_no: 3, status: "succeeded", error_code: null, error_category: null, wait_ms: null, next_began_after_it: null },
			]);

			// The same trace, as the API reads it for the owner of the run.
			const shown = (await t.api.db.listSteps(await ownerOf(runId), runId))?.find((step) => step.nodeId === id(2));
			expect(shown?.attempts.map(({ attemptNo, errorCategory, retryAt }) => ({ attemptNo, errorCategory, retryAt }))).toEqual([
				{ attemptNo: 1, errorCategory: "timeout", retryAt: expect.any(Date) },
				{ attemptNo: 2, errorCategory: "server_error", retryAt: expect.any(Date) },
				{ attemptNo: 3, errorCategory: null, retryAt: null },
			]);
		});

		it("gives up after the last attempt of the policy and fails the run", async () => {
			let calls = 0;
			const broken = fakeNode(
				async () => {
					calls++;
					throw failure("HTTP_503", "server_error", "Service unavailable");
				},
				{ defaultRetry: RETRYING },
			);
			const runId = await startRun(fakeFlow, {});
			const { worker } = makeWorker({ nodes: [broken] });

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(calls).toBe(3);
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "HTTP_503", error_category: "server_error" },
				{ attempt_no: 2, status: "failed_retryable", error_code: "HTTP_503", error_category: "server_error" },
				{ attempt_no: 3, status: "failed_terminal", error_code: "HTTP_503", error_category: "server_error" },
			]);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "failed_terminal" });
			expect(await jobCount()).toBe(0);
		});

		it("follows what the node states over the policy of its kind", async () => {
			let calls = 0;
			const broken = fakeNode(
				async () => {
					calls++;
					throw failure("HTTP_503", "server_error", "Service unavailable");
				},
				{ defaultRetry: RETRYING },
			);
			const runId = await startRun(flowAround({ maxAttempts: 2 }), {});
			const { worker } = makeWorker({ nodes: [broken] });

			expect(await runUntilOver(worker, runId)).toBe("failed");
			expect(calls).toBe(2);
		});

		it("schedules the retry on the database's clock: a worker whose clock is a day ahead schedules the same time", async () => {
			const runId = await startRun(flowAround({ jitter: "none", initialDelayMs: 60_000 }), {});
			const { worker } = makeWorker({ nodes: [fakeNode(down, { defaultRetry: RETRYING })] });
			await worker.runOnce(); // the trigger step

			const realNow = Date.now;
			const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + DAY_MS);
			try {
				expect(await worker.runOnce()).toBe(true);
			} finally {
				clock.mockRestore();
			}

			const scheduled = await t.pool.query(
				`
				SELECT a.retry_at - a.finished_at = INTERVAL '60 seconds' AS after_the_delay,
					j.available_at = a.retry_at AS same_time_on_the_job,
					a.finished_at BETWEEN NOW() - INTERVAL '1 minute' AND NOW() AS finished_now_for_the_database
				FROM step_attempts a
				JOIN step_executions s ON s.id = a.step_execution_id
				JOIN jobs j ON j.step_execution_id = s.id
				WHERE s.run_id = $1 AND a.status = 'failed_retryable'
				`,
				[runId],
			);
			expect(scheduled.rows).toEqual([{ after_the_delay: true, same_time_on_the_job: true, finished_now_for_the_database: true }]);
		});

		it("leaves the run waiting between two attempts, and running again once the next one has begun", async () => {
			const statuses: string[] = [];
			const flaky = fakeNode(
				async (_config, input, context) => {
					statuses.push(await runStatus(context.runId));
					if (context.attempt === 1) throw failure("HTTP_503", "server_error", "Service unavailable");
					return { type: "success", output: input, selectedPort: "default" };
				},
				{ defaultRetry: RETRYING },
			);
			const runId = await startRun(flowAround({ jitter: "none", initialDelayMs: 60_000 }), {});
			const { worker } = makeWorker({ nodes: [flaky] });
			await worker.runOnce(); // the trigger step
			await worker.runOnce(); // the first attempt, which fails

			expect(await runStatus(runId)).toBe("waiting");
			// Nothing to do before the minute is over.
			expect(await worker.runOnce()).toBe(false);
			expect(await runStatus(runId)).toBe("waiting");

			await t.pool.query("UPDATE jobs SET available_at = NOW()");
			expect(await runUntilOver(worker, runId)).toBe("succeeded");
			expect(statuses).toEqual(["running", "running"]);
		});

		it("cancels a run that waits for a retry cleanly: at once, and the step is not run again", async () => {
			let calls = 0;
			const broken = fakeNode(
				async () => {
					calls++;
					throw failure("HTTP_503", "server_error", "Service unavailable");
				},
				{ defaultRetry: RETRYING },
			);
			const runId = await startRun(flowAround({ jitter: "none", initialDelayMs: 60_000 }), {});
			const { worker } = makeWorker({ nodes: [broken] });
			await worker.runOnce(); // the trigger step
			await worker.runOnce(); // the first attempt, which fails
			expect(await runStatus(runId)).toBe("waiting");

			const canceled = await t.api.db.cancelRun(await ownerOf(runId), runId);

			expect(canceled).toMatchObject({ status: "accepted", run: { status: "canceled" } });
			expect(await runStatus(runId)).toBe("canceled");
			const steps = await stepsOf(runId);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "failed_terminal" });
			// The attempt keeps what it recorded.
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "failed_retryable", error_code: "HTTP_503", error_category: "server_error" }]);
			expect(await jobCount()).toBe(0);
			expect(await worker.runOnce()).toBe(false);
			expect(calls).toBe(1);
		});
	});

	describe("the life of a run (decision F19)", () => {
		const age = (runId: string, interval: string) => t.pool.query("UPDATE runs SET created_at = NOW() - $2::interval WHERE id = $1", [runId, interval]);

		it("fails a run that has outlived its life at its next step, without executing the step", async () => {
			let executed = false;
			const node = fakeNode(async (_config, input) => {
				executed = true;
				return { type: "success", output: input, selectedPort: "default" };
			});
			const runId = await startRun(fakeFlow, {});
			const { worker } = makeWorker({ nodes: [node] });
			await worker.runOnce(); // the trigger step, on the first day of the run
			await age(runId, "30 days 1 second");

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(executed).toBe(false);
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "failed_terminal", error_code: "RUN_LIFETIME_EXCEEDED", error_category: "expired" }]);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "failed_terminal" });
			expect(await jobCount()).toBe(0);
		});

		it("fails a step for good when its retry would come after the end of the run, and keeps what the error was", async () => {
			const runId = await startRun(flowAround({ jitter: "none", initialDelayMs: 60_000 }), {});
			const { worker } = makeWorker({ nodes: [fakeNode(down, { defaultRetry: RETRYING })] });
			await worker.runOnce(); // the trigger step
			// Half a minute is left, and the retry would wait a whole one.
			await age(runId, "29 days 23 hours 59 minutes 30 seconds");

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			const attempts = (await t.pool.query("SELECT status, error_code, error_category, error, retry_at FROM step_attempts WHERE step_execution_id = $1", [steps[2].id])).rows;
			expect(attempts).toEqual([{ status: "failed_terminal", error_code: "RUN_LIFETIME_EXCEEDED", error_category: "expired", error: expect.stringContaining("HTTP_503"), retry_at: null }]);
			expect(attempts[0].error).toContain("Service unavailable");
			expect(await jobCount()).toBe(0);
		});

		it("honors a configured lifetime", async () => {
			const runId = await startRun(fakeFlow, {});
			const { worker } = makeWorker({ nodes: [fakeNode(down)], runLifetimeMs: 60 * 60 * 1000 });
			await age(runId, "1 hour 1 second");

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(await attemptsOf(steps[1].id)).toEqual([{ attempt_no: 1, status: "failed_terminal", error_code: "RUN_LIFETIME_EXCEEDED", error_category: "expired" }]);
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
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned" },
				{ attempt_no: 2, status: "succeeded", error_code: null, error_category: null },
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
			expect(await t.worker.db.beginAttempt(lease)).toEqual({ attemptNo: 1, abandonedAttempts: 0, runExpired: false });
			await expireLease(t.pool, job.id);

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			await expect(t.worker.db.completeStep({ ...lease, attemptNo: 1, output: { from: "a" }, next: [{ nodeId: id(3), input: { from: "a" } }], skippedNodeIds: [] })).rejects.toBeInstanceOf(
				FencingError,
			);
			await expect(t.worker.db.failStep({ ...lease, attemptNo: 1, error: "late", errorCode: "LATE", errorCategory: "unknown" })).rejects.toBeInstanceOf(FencingError);

			const steps = await stepsOf(runId);
			expect(steps[2].output_json).toEqual({ from: "b" });
			expect(await runStatus(runId)).toBe("succeeded");
		});

		it("stops handing out a step that keeps taking its worker down: three lost attempts fail it (decision F18)", async () => {
			let executed = false;
			const node = fakeNode(
				async () => {
					executed = true;
					return { type: "success", output: {}, selectedPort: "default" };
				},
				{ defaultRetry: RETRYING },
			);
			const runId = await startRun(fakeFlow, {});
			const { worker } = makeWorker({ nodes: [node] });
			await worker.runOnce(); // the trigger step

			// Three workers in a row claim the step, start it, and die.
			for (const workerId of ["dead-1", "dead-2", "dead-3"]) await loseWorker(workerId);

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(executed).toBe(false);
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned" },
				{ attempt_no: 2, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned" },
				{ attempt_no: 3, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned" },
				{ attempt_no: 4, status: "failed_terminal", error_code: "MAX_ATTEMPTS_EXCEEDED", error_category: "abandoned" },
			]);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "failed_terminal" });
			expect(await jobCount()).toBe(0);
		});

		it("lets a Set node, whose policy is one attempt, survive the loss of its worker", async () => {
			const definition = workflow(
				[
					{ n: 1, kind: "manualTrigger" },
					{ n: 2, kind: "set", config: { fields: [{ name: "seen", value: "{{ input.n }}" }] } },
					{ n: 3, kind: "end" },
				],
				[
					[1, "default", 2],
					[2, "default", 3],
				],
			);
			const runId = await startRun(definition, { n: 7 });
			const { worker } = makeWorker();
			await worker.runOnce(); // the trigger step
			await loseWorker("dead-1");

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const steps = await stepsOf(runId);
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned" },
				{ attempt_no: 2, status: "succeeded", error_code: null, error_category: null },
			]);
			expect(steps[3].output_json).toEqual({ n: 7, seen: 7 });
		});

		it("does not count a lost attempt against the policy: the step still gets every attempt of its own", async () => {
			let calls = 0;
			const broken = fakeNode(
				async () => {
					calls++;
					throw failure("HTTP_503", "server_error", "Service unavailable");
				},
				{ defaultRetry: RETRYING },
			);
			const runId = await startRun(fakeFlow, {});
			const { worker } = makeWorker({ nodes: [broken] });
			await worker.runOnce(); // the trigger step
			await loseWorker("dead-1");

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(calls).toBe(3);
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned" },
				{ attempt_no: 2, status: "failed_retryable", error_code: "HTTP_503", error_category: "server_error" },
				{ attempt_no: 3, status: "failed_retryable", error_code: "HTTP_503", error_category: "server_error" },
				{ attempt_no: 4, status: "failed_terminal", error_code: "HTTP_503", error_category: "server_error" },
			]);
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
			expect(await attemptsOf((await stepsOf(runId))[2].id)).toEqual([{ attempt_no: 1, status: "succeeded", error_code: null, error_category: null }]);
			expect(await jobCount()).toBe(1);
		});
	});
});
