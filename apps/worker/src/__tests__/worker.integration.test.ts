import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { readSealingKey, seal } from "@tinyflow/credentials";
import { generateKeyPair, readOpeningKey } from "@tinyflow/credentials/open";
import { FencingError } from "@tinyflow/database";
import { assertWorkerSeesEveryRow, createTestDatabase, expireLease, seedRun, seedWorkflowVersion, type TestDatabase } from "@tinyflow/database/testing";
import { NodeRegistry, REDACTED } from "@tinyflow/engine";
import { createHttpRequestNode, registerBuiltinNodes } from "@tinyflow/nodes";
import type { NodeDefinition, NodeExecutionContext, NodeLogRecord, WorkflowDefinition, WorkflowNode } from "@tinyflow/schemas";
import { json, startHttpsTestServer, type HttpsTestServer } from "./https-test-server.js";
import { RETRYING, failure, fakeNode, id, workflow } from "./test-helpers.js";
import { WorkflowWorker, type WorkerLogEntry, type WorkerOptions, type WorkerStore } from "../worker.js";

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

	/** The worker's store with some of its methods replaced: a database that answers them differently. */
	const storeOver = (methods: Partial<WorkerStore>): WorkerStore => ({
		claimJob: (workerId, leaseSeconds) => t.worker.db.claimJob(workerId, leaseSeconds),
		renewLease: (lease, leaseSeconds) => t.worker.db.renewLease(lease, leaseSeconds),
		beginAttempt: (lease, options) => t.worker.db.beginAttempt(lease, options),
		loadStepContext: (stepExecutionId) => t.worker.db.loadStepContext(stepExecutionId),
		completeStep: (params) => t.worker.db.completeStep(params),
		failStep: (params) => t.worker.db.failStep(params),
		parkStep: (params) => t.worker.db.parkStep(params),
		appendStepLogs: (stepExecutionId, attemptNo, records) => t.worker.db.appendStepLogs(stepExecutionId, attemptNo, records),
		credentialForRun: (runId, name) => t.worker.db.credentialForRun(runId, name),
		...methods,
	});

	async function startRun(definition: WorkflowDefinition, payload: unknown): Promise<string> {
		const versionId = await seedWorkflowVersion(t.pool, definition);
		const { runId } = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: id(1), triggerPayload: payload });
		return runId;
	}

	const runStatus = async (runId: string): Promise<string> => (await t.pool.query("SELECT status FROM runs WHERE id = $1", [runId])).rows[0].status;
	const ownerOf = async (runId: string): Promise<string> => (await t.pool.query("SELECT owner_id FROM runs WHERE id = $1", [runId])).rows[0].owner_id;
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

	describe("a step that waits (decision F21)", () => {
		// start -> pause -> done
		const delayFlow = (config: Record<string, unknown>): WorkflowDefinition =>
			workflow(
				[
					{ n: 1, kind: "manualTrigger", name: "start" },
					{ n: 2, kind: "delay", name: "pause", config },
					{ n: 3, kind: "end" },
				],
				[
					[1, "default", 2],
					[2, "default", 3],
				],
			);

		const FIVE_MINUTES = { duration: { amount: 5, unit: "minutes" } };

		const age = (runId: string, interval: string) => t.pool.query("UPDATE runs SET created_at = NOW() - $2::interval WHERE id = $1", [runId, interval]);

		/** Makes every wait end, as the passing of time would. */
		const makeDue = () => t.pool.query("UPDATE jobs SET available_at = NOW() WHERE available_at > NOW()");

		/** Lets the worker take every job that is due, and returns how many it took. */
		async function drain(worker: WorkflowWorker): Promise<number> {
			let taken = 0;
			while (await worker.runOnce()) taken++;
			return taken;
		}

		/** The wait of the run's delay step as the tables have it, on the database's clock. */
		const waitOf = async (runId: string) =>
			(
				await t.pool.query(
					`
					SELECT s.status, s.resume_at, s.output_json,
						EXTRACT(EPOCH FROM (s.resume_at - a.finished_at))::float8 AS seconds_after_the_attempt,
						j.available_at = s.resume_at AS same_time_on_the_job,
						j.claimed_by
					FROM step_executions s
					JOIN step_attempts a ON a.step_execution_id = s.id
					LEFT JOIN jobs j ON j.step_execution_id = s.id
					WHERE s.run_id = $1 AND s.node_id = $2
					`,
					[runId, id(2)],
				)
			).rows;

		it("leaves a run with a delay waiting: its step waits until a time, and nothing is claimed before it", async () => {
			const runId = await startRun(delayFlow(FIVE_MINUTES), { order: 7 });
			const { worker, workerLogs } = makeWorker();

			expect(await drain(worker)).toBe(2); // the trigger step, and the delay

			expect(await runStatus(runId)).toBe("waiting");
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "waiting" });
			// One attempt, which went well; five minutes after it, on the database's clock, the job is due again.
			expect(await waitOf(runId)).toEqual([
				{ status: "waiting", resume_at: expect.any(Date), output_json: { order: 7 }, seconds_after_the_attempt: 300, same_time_on_the_job: true, claimed_by: null },
			]);
			expect(await attemptsOf((await stepsOf(runId))[2].id)).toEqual([{ attempt_no: 1, status: "succeeded", error_code: null, error_category: null }]);
			// Nothing to do before the time, for this worker or another, and nothing is held in memory.
			expect(await worker.runOnce()).toBe(false);
			expect(await makeWorker().worker.runOnce()).toBe(false);
			expect(await jobCount()).toBe(1);
			expect(workerLogs).toEqual([]);
		});

		it("is finished by a new worker after the time: the run goes on, with one attempt in the trace of the step", async () => {
			const runId = await startRun(delayFlow(FIVE_MINUTES), { order: 7 });
			await drain(makeWorker().worker);
			const { resume_at: resumeAt } = (await waitOf(runId))[0];

			// The worker that parked the step is gone. Five minutes later another one is started.
			await makeDue();
			const later = makeWorker();
			expect(await runUntilOver(later.worker, runId)).toBe("succeeded");

			const steps = await stepsOf(runId);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "succeeded", 3: "succeeded" });
			expect(steps[2]).toMatchObject({ input_json: { order: 7 }, output_json: { order: 7 } });
			expect(steps[3].input_json).toEqual({ order: 7 });
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "succeeded", error_code: null, error_category: null }]);
			// The time it was to continue stays on record.
			expect((await t.pool.query("SELECT resume_at FROM step_executions WHERE id = $1", [steps[2].id])).rows[0].resume_at).toEqual(resumeAt);
			expect(await jobCount()).toBe(0);
			expect(later.workerLogs).toEqual([]);
		});

		it("does not execute the node again when the wait is over", async () => {
			let calls = 0;
			const pausing = fakeNode(async (_config, input) => {
				calls++;
				return { type: "wait", output: { seen: input, call: calls }, delayMs: 60_000 };
			});
			const runId = await startRun(fakeFlow, { n: 1 });
			const { worker } = makeWorker({ nodes: [pausing] });
			await drain(worker);
			expect(await runStatus(runId)).toBe("waiting");

			await makeDue();
			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			expect(calls).toBe(1);
			// What follows gets the output the node had when it asked to wait.
			expect((await stepsOf(runId))[3].input_json).toEqual({ seen: { n: 1 }, call: 1 });
		});

		it("waits for real: a delay of one second ends on the database's clock, and what follows begins after it", async () => {
			const runId = await startRun(delayFlow({ duration: { amount: 1, unit: "seconds" } }), {});
			const { worker } = makeWorker();

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const times = await t.pool.query(
				`
				SELECT EXTRACT(EPOCH FROM (s.resume_at - a.finished_at))::float8 AS seconds_after_the_attempt,
					s.updated_at >= s.resume_at AS finished_after_the_wait,
					(SELECT MIN(n.started_at) FROM step_attempts n JOIN step_executions e ON e.id = n.step_execution_id WHERE e.run_id = s.run_id AND e.node_id = $3) >= s.resume_at AS next_began_after_it
				FROM step_executions s JOIN step_attempts a ON a.step_execution_id = s.id
				WHERE s.run_id = $1 AND s.node_id = $2
				`,
				[runId, id(2), id(3)],
			);
			expect(times.rows).toEqual([{ seconds_after_the_attempt: 1, finished_after_the_wait: true, next_began_after_it: true }]);
		});

		it("waits on one branch while the other one runs to its end; the run waits for the delay, then succeeds", async () => {
			const statuses: string[] = [];
			const watching = fakeNode(async (_config, input, context) => {
				statuses.push(await runStatus(context.runId));
				return { type: "success", output: input, selectedPort: "default" };
			});
			// start -+-> pause -> late
			//        +-> watch -> early
			const definition = workflow(
				[
					{ n: 1, kind: "manualTrigger" },
					{ n: 2, kind: "delay", config: FIVE_MINUTES },
					{ n: 3, kind: "end" },
					{ n: 4, kind: "httpRequest" },
					{ n: 5, kind: "end" },
				],
				[
					[1, "default", 2],
					[2, "default", 3],
					[1, "default", 4],
					[4, "default", 5],
				],
			);
			const runId = await startRun(definition, {});
			const { worker } = makeWorker({ nodes: [watching] });

			expect(await drain(worker)).toBe(4); // the trigger step, the delay, and the two steps of the other branch

			// The other branch ran while the run was running, and its end did not end the run.
			expect(statuses).toEqual(["running"]);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "waiting", 4: "succeeded", 5: "succeeded" });
			expect(await runStatus(runId)).toBe("waiting");

			await makeDue();
			expect(await runUntilOver(worker, runId)).toBe("succeeded");
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "succeeded", 3: "succeeded", 4: "succeeded", 5: "succeeded" });
		});

		it("is closed by a cancel during the wait: the run is canceled at once, and nothing follows the step", async () => {
			const runId = await startRun(delayFlow(FIVE_MINUTES), { order: 7 });
			const { worker } = makeWorker();
			await drain(worker);
			expect(await runStatus(runId)).toBe("waiting");

			const canceled = await t.api.db.cancelRun(await ownerOf(runId), runId);

			expect(canceled).toMatchObject({ status: "accepted", run: { status: "canceled" } });
			expect(await runStatus(runId)).toBe("canceled");
			const steps = await stepsOf(runId);
			// Closed as a step that waits for a retry is; no step for the node after it.
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "failed_terminal" });
			// The attempt keeps what it recorded: it went well.
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "succeeded", error_code: null, error_category: null }]);
			expect(await jobCount()).toBe(0);
			await makeDue();
			expect(await worker.runOnce()).toBe(false);
		});

		it("fails with RUN_LIFETIME_EXCEEDED when the delay would end after the life of the run", async () => {
			const runId = await startRun(delayFlow({ duration: { amount: 2, unit: "hours" } }), {});
			const { worker, workerLogs } = makeWorker();
			await worker.runOnce(); // the trigger step
			// One hour is left, and the delay would take two.
			await age(runId, "29 days 23 hours");

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "failed_terminal" });
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "failed_terminal", error_code: "RUN_LIFETIME_EXCEEDED", error_category: "expired" }]);
			expect(steps[2].output_json).toBeNull();
			expect(await jobCount()).toBe(0);
			expect(workerLogs).toMatchObject([{ level: "error", message: "Step failed", errorCode: "RUN_LIFETIME_EXCEEDED", errorCategory: "expired" }]);
		});

		it("waits for a delay that ends within the life of the run, however late in it", async () => {
			const runId = await startRun(delayFlow({ duration: { amount: 30, unit: "minutes" } }), {});
			const { worker } = makeWorker();
			await worker.runOnce(); // the trigger step
			await age(runId, "29 days 23 hours");

			await drain(worker);

			expect(await runStatus(runId)).toBe("waiting");
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "waiting" });
		});

		it("waits until the time an expression names", async () => {
			const sendAt = new Date(Date.now() + 60 * 60 * 1000);
			const runId = await startRun(delayFlow({ until: "{{ trigger.sendAt }}" }), { sendAt: sendAt.toISOString() });
			const { worker } = makeWorker();

			await drain(worker);

			expect(await runStatus(runId)).toBe("waiting");
			expect(await waitOf(runId)).toMatchObject([{ status: "waiting", resume_at: sendAt, same_time_on_the_job: true, claimed_by: null }]);
		});

		it("continues at once after a time in the past, without a second execution", async () => {
			const runId = await startRun(delayFlow({ until: "2001-01-01T00:00:00Z" }), { order: 7 });
			const { worker } = makeWorker();

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const steps = await stepsOf(runId);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "succeeded", 3: "succeeded" });
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "succeeded", error_code: null, error_category: null }]);
			// The step waited until the moment it asked, not until the year 2001.
			expect((await t.pool.query("SELECT resume_at >= created_at AS now FROM step_executions WHERE id = $1", [steps[2].id])).rows).toEqual([{ now: true }]);
		});

		it("fails the step for good when the time an expression names is no time", async () => {
			const runId = await startRun(delayFlow({ until: "{{ trigger.sendAt }}" }), { sendAt: "next week" });
			const { worker } = makeWorker();

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "failed_terminal", error_code: "NODE_INPUT_INVALID", error_category: "validation" }]);
		});

		it("is handed to the next worker when the one that was finishing it is lost: nothing is executed, and nothing counts as abandoned", async () => {
			const runId = await startRun(delayFlow(FIVE_MINUTES), {});
			const { worker } = makeWorker();
			await drain(worker);
			await makeDue();
			await loseWorker("ghost");

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const steps = await stepsOf(runId);
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "succeeded", error_code: null, error_category: null }]);
		});

		it("starts the delay again when the worker is lost before the wait was recorded (at least once)", async () => {
			const runId = await startRun(delayFlow(FIVE_MINUTES), {});
			const { worker } = makeWorker();
			await worker.runOnce(); // the trigger step
			await loseWorker("ghost");

			await drain(worker);

			const steps = await stepsOf(runId);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "waiting" });
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned" },
				{ attempt_no: 2, status: "succeeded", error_code: null, error_category: null },
			]);
			// Five minutes from the attempt that recorded the wait.
			expect((await waitOf(runId)).map((row) => row.seconds_after_the_attempt)).toContain(300);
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
			expect(await t.worker.db.beginAttempt(lease)).toEqual({ attemptNo: 1, abandonedAttempts: 0, attemptsBeforeRetry: 0, runExpired: false, resume: null });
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

	describe("keeping the lease (decision F20)", () => {
		/** The worker's store, with one of its methods replaced: a database that answers a renewal differently. */
		const storeWith = (renewLease: WorkerStore["renewLease"]): WorkerStore => storeOver({ renewLease });

		/** A node that runs until it is told to stop, and says when it began and when it was told. */
		function stoppable() {
			const state = { stoppedAt: 0, began: () => {} };
			const started = new Promise<void>((resolve) => (state.began = resolve));
			const execute: NodeDefinition["execute"] = (_config, _input, context) =>
				new Promise((_resolve, reject) => {
					state.began();
					context.signal.addEventListener("abort", () => {
						state.stoppedAt = Date.now();
						reject(new Error("the node was told to stop"));
					});
				});
			return { execute, started, state };
		}

		it("executes a node that runs for three lengths of its lease once, and stores its result", async () => {
			// The run ends with the slow node, so that no job is left for the worker that waits below.
			const definition = workflow(
				[
					{ n: 1, kind: "manualTrigger" },
					{ n: 2, kind: "httpRequest" },
				],
				[[1, "default", 2]],
			);
			let calls = 0;
			const slow = fakeNode(async (_config, input) => {
				calls++;
				await sleep(1_600);
				return { type: "success", output: { ...(input as object), slow: true }, selectedPort: "default" };
			});
			const runId = await startRun(definition, { n: 1 });
			await assertWorkerSeesEveryRow(t);
			const a = makeWorker({ nodes: [slow], workerId: "worker-a", leaseSeconds: 0.5 });
			const b = makeWorker({ nodes: [slow], workerId: "worker-b", leaseSeconds: 0.5 });
			expect(await a.worker.runOnce()).toBe(true); // the trigger step

			let over = false;
			const aRun = a.worker.runOnce().finally(() => (over = true));

			// Another worker asks for work all the while. Without the renewals it is handed the step after half a second.
			let asked = 0;
			while (!over) {
				expect(await b.worker.runOnce()).toBe(false);
				asked++;
				await sleep(25);
			}
			expect(await aRun).toBe(true);

			expect(asked).toBeGreaterThan(10);
			expect(calls).toBe(1);
			expect(await runStatus(runId)).toBe("succeeded");
			const steps = await stepsOf(runId);
			expect(steps[2]).toMatchObject({ status: "succeeded", output_json: { n: 1, slow: true } });
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "succeeded", error_code: null, error_category: null }]);
			expect(a.workerLogs).toEqual([]);
			expect(await jobCount()).toBe(0);
		});

		it("takes the job from a worker that stops renewing, and drops that worker's late result", async () => {
			let releaseA: () => void = () => {};
			let aIsExecuting: () => void = () => {};
			const aStarted = new Promise<void>((resolve) => (aIsExecuting = resolve));
			const node = fakeNode(async (_config, _input, context) => {
				if (context.attempt === 1) {
					aIsExecuting();
					await new Promise<void>((resolve) => (releaseA = resolve));
					return { type: "success", output: { from: "a" }, selectedPort: "default" };
				}
				return { type: "success", output: { from: "b" }, selectedPort: "default" };
			});

			const runId = await startRun(fakeFlow, {});
			await assertWorkerSeesEveryRow(t);
			// A worker whose renewals do not reach the database, and that does not know it.
			const a = makeWorker({ nodes: [node], workerId: "worker-a", leaseSeconds: 0.3, store: storeWith(async () => ({ cancelRequested: false })) });
			const b = makeWorker({ nodes: [node], workerId: "worker-b" });
			expect(await b.worker.runOnce()).toBe(true); // the trigger step

			const aRun = a.worker.runOnce();
			await aStarted;

			// Nobody expires the lease by hand here: it runs out.
			expect(await runUntilOver(b.worker, runId)).toBe("succeeded");

			releaseA();
			expect(await aRun).toBe(true);
			expect(a.workerLogs.some((entry) => entry.level === "warn" && entry.message.includes("no longer holds"))).toBe(true);

			const steps = await stepsOf(runId);
			expect(steps[2].output_json).toEqual({ from: "b" });
			expect(steps[3].input_json).toEqual({ from: "b" });
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned" },
				{ attempt_no: 2, status: "succeeded", error_code: null, error_category: null },
			]);
			expect(await jobCount()).toBe(0);
		});

		it("tells a worker that lost its job at its next renewal: the node is stopped and nothing is recorded for it", async () => {
			const attemptsSeen: number[] = [];
			const first = stoppable();
			const node = fakeNode(async (config, input, context) => {
				attemptsSeen.push(context.attempt);
				if (context.attempt === 1) return first.execute(config, input, context);
				return { type: "success", output: { from: "b" }, selectedPort: "default" };
			});

			const runId = await startRun(fakeFlow, {});
			await assertWorkerSeesEveryRow(t);
			// A lease long enough that B has the step well before A's first renewal, half a second after its claim.
			const a = makeWorker({ nodes: [node], workerId: "worker-a", leaseSeconds: 1.5 });
			const b = makeWorker({ nodes: [node], workerId: "worker-b" });
			expect(await b.worker.runOnce()).toBe(true); // the trigger step

			const aRun = a.worker.runOnce();
			await first.started;

			// The lease ends before A renews it, as after a pause of its machine, and B takes the step.
			const job = (await t.pool.query("SELECT id FROM jobs WHERE claimed_by = 'worker-a'")).rows[0];
			await expireLease(t.pool, job.id);
			expect(await runUntilOver(b.worker, runId)).toBe("succeeded");

			// A's node never answers on its own. The renewal ends it.
			expect(await aRun).toBe(true);
			expect(first.state.stoppedAt).toBeGreaterThan(0);
			expect(a.workerLogs).toMatchObject([{ level: "warn", message: expect.stringContaining("no longer holds") }]);

			const steps = await stepsOf(runId);
			expect(steps[2].output_json).toEqual({ from: "b" });
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned" },
				{ attempt_no: 2, status: "succeeded", error_code: null, error_category: null },
			]);
			expect(attemptsSeen).toEqual([1, 2]);
		});

		it("stops a running node within one renewal of a cancel, and the run ends canceled", async () => {
			const node = stoppable();
			const runId = await startRun(fakeFlow, {});
			await assertWorkerSeesEveryRow(t);
			// A policy that would try again: a canceled step is not retried.
			const { worker, workerLogs } = makeWorker({ nodes: [fakeNode(node.execute, { defaultRetry: RETRYING })], leaseSeconds: 3 });
			expect(await worker.runOnce()).toBe(true); // the trigger step

			const running = worker.runOnce();
			await node.started;

			const canceled = await t.api.db.cancelRun(await ownerOf(runId), runId);
			const canceledAt = Date.now();
			// A worker holds a job of the run: the cancel is on record, and the run goes on until that worker has heard of it.
			expect(canceled).toMatchObject({ status: "accepted", run: { status: "running" } });

			expect(await running).toBe(true);
			// A renewal every second. Half a second more is room for a slow machine, and still far from the three of the lease.
			expect(node.state.stoppedAt - canceledAt).toBeLessThan(1_500);

			expect(await runStatus(runId)).toBe("canceled");
			const steps = await stepsOf(runId);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "failed_terminal" });
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "failed_terminal", error_code: "ATTEMPT_CANCELED", error_category: "canceled" }]);
			expect(await jobCount()).toBe(0);
			expect(workerLogs.filter((entry) => entry.level === "error")).toEqual([]);
			expect(await worker.runOnce()).toBe(false);
		});

		it("cuts off a node that ignores its signal at the longest time of an attempt, and tries again if the policy retries a timeout", async () => {
			const attemptsSeen: number[] = [];
			const stuck = fakeNode(
				(_config, input, context) => {
					attemptsSeen.push(context.attempt);
					// The first attempt never answers, whatever its signal says.
					if (context.attempt === 1) return new Promise(() => {});
					return Promise.resolve({ type: "success", output: input, selectedPort: "default" });
				},
				{ defaultRetry: RETRYING },
			);
			const runId = await startRun(fakeFlow, { n: 1 });
			const { worker } = makeWorker({ nodes: [stuck], attemptTimeoutMs: 200 });

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const steps = await stepsOf(runId);
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_TIMEOUT", error_category: "timeout" },
				{ attempt_no: 2, status: "succeeded", error_code: null, error_category: null },
			]);
			expect(attemptsSeen).toEqual([1, 2]);
		});

		it("fails the step of a kind with one attempt when it reaches the longest time of an attempt", async () => {
			const stuck = fakeNode(() => new Promise(() => {}));
			const runId = await startRun(fakeFlow, {});
			const { worker } = makeWorker({ nodes: [stuck], attemptTimeoutMs: 200 });

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const steps = await stepsOf(runId);
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "failed_terminal", error_code: "ATTEMPT_TIMEOUT", error_category: "timeout" }]);
			expect(await jobCount()).toBe(0);
		});

		it("stops the node at the end of the lease when the database cannot be reached for a renewal, and leaves the step to the next worker", async () => {
			const attemptsSeen: number[] = [];
			const first = stoppable();
			const node = fakeNode(async (config, input, context) => {
				attemptsSeen.push(context.attempt);
				if (context.attempt === 1) return first.execute(config, input, context);
				return { type: "success", output: { from: "b" }, selectedPort: "default" };
			});

			const runId = await startRun(fakeFlow, {});
			await assertWorkerSeesEveryRow(t);
			let refused = 0;
			const gone = storeWith(async () => {
				refused++;
				throw new Error("connect ECONNREFUSED");
			});
			const a = makeWorker({ nodes: [node], workerId: "worker-a", leaseSeconds: 0.6, errorBackoffMs: 50, store: gone });
			const b = makeWorker({ nodes: [node], workerId: "worker-b" });
			expect(await b.worker.runOnce()).toBe(true); // the trigger step

			const claimedAt = Date.now();
			expect(await a.worker.runOnce()).toBe(true);

			// Told to stop at the end of the lease, not at the first renewal that failed.
			expect(first.state.stoppedAt - claimedAt).toBeGreaterThanOrEqual(550);
			expect(refused).toBeGreaterThan(1);
			expect(a.workerLogs[a.workerLogs.length - 1]).toMatchObject({ level: "warn", message: expect.stringContaining("lease ended") });

			// Nothing was written for the attempt: it is as its worker left it, and the job is still there.
			const steps = await stepsOf(runId);
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "running", error_code: null, error_category: null }]);
			expect(await jobCount()).toBe(1);

			expect(await runUntilOver(b.worker, runId)).toBe("succeeded");
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned" },
				{ attempt_no: 2, status: "succeeded", error_code: null, error_category: null },
			]);
			expect(attemptsSeen).toEqual([1, 2]);
		});
	});

	describe("several jobs in hand (decision F11)", () => {
		it("runs five slow jobs side by side while a sixth waits, and takes it when one of them ends", async () => {
			const executions = new Map<string, number>();
			const releases: Array<() => void> = [];
			let began = 0;
			const slow = fakeNode(async (_config, input, context) => {
				executions.set(context.runId, (executions.get(context.runId) ?? 0) + 1);
				began++;
				await new Promise<void>((resolve) => releases.push(resolve));
				return { type: "success", output: input, selectedPort: "default" };
			});

			const versionId = await seedWorkflowVersion(t.pool, fakeFlow);
			const runIds: string[] = [];
			for (let n = 0; n < 6; n++) {
				const { runId } = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: id(1), triggerPayload: { n } });
				runIds.push(runId);
			}
			await assertWorkerSeesEveryRow(t);

			const until = async (what: string, reached: () => boolean | Promise<boolean>) => {
				const deadline = Date.now() + 20_000;
				while (!(await reached())) {
					if (Date.now() > deadline) throw new Error(`Waited in vain for ${what}`);
					await sleep(10);
				}
			};
			const jobs = async () => (await t.pool.query("SELECT count(*) FILTER (WHERE claimed_by IS NOT NULL)::int AS held, count(*)::int AS jobs FROM jobs")).rows[0];

			// One worker, with the number of jobs it holds unless told otherwise: five.
			const { worker } = makeWorker({ nodes: [slow], workerId: "worker-a" });
			const loop = worker.start();

			await until("five slow steps to run", () => began === 5);
			// Time enough for many more claims, if the worker made them.
			await sleep(150);
			expect(began).toBe(5);
			expect(await jobs()).toEqual({ held: 5, jobs: 6 });

			releases.shift()?.();
			await until("the sixth slow step to run", () => began === 6);

			await until("every run to end", async () => {
				releases.splice(0).forEach((release) => release());
				return (await t.pool.query("SELECT count(*)::int AS n FROM runs WHERE status <> 'succeeded'")).rows[0].n === 0;
			});
			await worker.stop();
			await loop;

			for (const [index, runId] of runIds.entries()) {
				expect(executions.get(runId)).toBe(1);
				expect((await stepsOf(runId))[3].output_json).toEqual({ n: index });
			}
			expect((await t.pool.query("SELECT status, count(*)::int AS n FROM step_attempts GROUP BY status")).rows).toEqual([{ status: "succeeded", n: 6 * 3 }]);
			expect(await jobCount()).toBe(0);
		});

		it("lets go of a job that does not end in the time a shutdown gives it; the lease runs out and another worker takes the step", async () => {
			const attemptsSeen: number[] = [];
			let aIsExecuting: () => void = () => {};
			const aStarted = new Promise<void>((resolve) => (aIsExecuting = resolve));
			let stopped = false;
			const node = fakeNode(async (_config, _input, context) => {
				attemptsSeen.push(context.attempt);
				if (context.attempt === 1) {
					aIsExecuting();
					return new Promise((_resolve, reject) => {
						context.signal.addEventListener("abort", () => {
							stopped = true;
							reject(new Error("the node was told to stop"));
						});
					});
				}
				return { type: "success", output: { from: "b" }, selectedPort: "default" };
			});

			const runId = await startRun(fakeFlow, {});
			await assertWorkerSeesEveryRow(t);
			const a = makeWorker({ nodes: [node], workerId: "worker-a", leaseSeconds: 0.6, shutdownGraceMs: 100 });
			const loop = a.worker.start();
			await aStarted;

			await a.worker.stop();
			await loop;

			expect(stopped).toBe(true);
			// Nothing was written for the step: not a result, not a failure.
			const steps = await stepsOf(runId);
			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "running" });
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "running", error_code: null, error_category: null }]);
			expect((await t.pool.query("SELECT claimed_by FROM jobs")).rows).toEqual([{ claimed_by: "worker-a" }]);

			const b = makeWorker({ nodes: [node], workerId: "worker-b" });
			expect(await runUntilOver(b.worker, runId)).toBe("succeeded");
			expect(await attemptsOf(steps[2].id)).toEqual([
				{ attempt_no: 1, status: "failed_retryable", error_code: "ATTEMPT_ABANDONED", error_category: "abandoned" },
				{ attempt_no: 2, status: "succeeded", error_code: null, error_category: null },
			]);
			expect(attemptsSeen).toEqual([1, 2]);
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

	describe("the log of a step (decisions F15 and F22)", () => {
		/** The log of the run as the table has it, oldest record first, with the number of each record's node. */
		const logsOf = async (runId: string) =>
			(
				await t.pool.query(
					`
					SELECT s.node_id, l.attempt_no, l.source, l.level, l.message, l.data
					FROM step_logs l JOIN step_executions s ON s.id = l.step_execution_id
					WHERE l.run_id = $1
					ORDER BY l.id
					`,
					[runId],
				)
			).rows.map((row) => ({ node: Number(row.node_id.slice(-12)), attempt: row.attempt_no, source: row.source, level: row.level, message: row.message, data: row.data }));

		/** Logs a record without data, as a node does. */
		const say = (context: NodeExecutionContext, message: string) => context.logger.log({ level: "info", message, data: null, runId: context.runId, nodeId: context.nodeId, attempt: context.attempt });

		const KEPT = "Step log could not be written; its records are kept for the next batch";
		const DROPPED = "Step log could not be written; its records were dropped";
		const LOST = "Worker no longer holds the job; its result was dropped";

		// start -> audit -> done
		const auditFlow = workflow(
			[
				{ n: 1, kind: "manualTrigger", name: "start" },
				{ n: 2, kind: "log", name: "audit", config: { level: "warn", message: "order by {{ input.user }}\nof {{ input.amount }}" } },
				{ n: 3, kind: "end" },
			],
			[
				[1, "default", 2],
				[2, "default", 3],
			],
		);

		it("stores what a Log node logged with its run, its step, its attempt, and its owner, sanitized", async () => {
			const payload = { user: "ada", amount: 250, password: "hunter2", note: "first line\nsecond line" };
			const runId = await startRun(auditFlow, payload);
			const { worker, nodeLogs } = makeWorker();

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const data = { user: "ada", amount: 250, password: REDACTED, note: "first line\\nsecond line" };
			// The trigger and the End node log nothing, and the worker has nothing to say about a step that went well.
			expect(await logsOf(runId)).toEqual([{ node: 2, attempt: 1, source: "node", level: "warn", message: "order by ada\\nof 250", data }]);

			const steps = await stepsOf(runId);
			const rows = await t.pool.query(
				`
				SELECT l.owner_id, l.run_id, l.step_execution_id, l.created_at BETWEEN r.started_at AND r.finished_at AS dated_during_the_run
				FROM step_logs l JOIN runs r ON r.id = l.run_id
				`,
			);
			expect(rows.rows).toEqual([{ owner_id: await ownerOf(runId), run_id: runId, step_execution_id: steps[2].id, dated_during_the_run: true }]);
			// stdout got the same record.
			expect(nodeLogs).toEqual([{ level: "warn", message: "order by ada\\nof 250", data, runId, nodeId: id(2), attempt: 1 }]);
		});

		it("stores what the worker decided about a retry, with its time, and then what the next attempt logged", async () => {
			const flaky = fakeNode(
				async (_config, input, context) => {
					if (context.attempt === 1) throw failure("ECONNRESET", "network", "connect ECONNRESET");
					say(context, "fetched");
					return { type: "success", output: input, selectedPort: "default" };
				},
				{ defaultRetry: RETRYING },
			);
			const runId = await startRun(fakeFlow, { n: 1 });
			const { worker } = makeWorker({ nodes: [flaky] });

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const logs = await logsOf(runId);
			expect(logs).toEqual([
				{
					node: 2,
					attempt: 1,
					source: "worker",
					level: "warn",
					message: "Step failed; it will be retried",
					data: { errorCode: "ECONNRESET", errorCategory: "network", error: "connect ECONNRESET", retryAt: expect.any(String) },
				},
				{ node: 2, attempt: 2, source: "node", level: "info", message: "fetched", data: null },
			]);
			// The time is the one the database scheduled the retry for.
			const steps = await stepsOf(runId);
			const { retry_at: retryAt } = (await t.pool.query("SELECT retry_at FROM step_attempts WHERE step_execution_id = $1 AND attempt_no = 1", [steps[2].id])).rows[0];
			expect(new Date(logs[0].data.retryAt)).toEqual(retryAt);
		});

		it("stores the failure of a step that failed for good", async () => {
			const runId = await startRun(fakeFlow, {});
			const { worker } = makeWorker({ nodes: [fakeNode(down)] });

			expect(await runUntilOver(worker, runId)).toBe("failed");

			expect(await logsOf(runId)).toEqual([
				{ node: 2, attempt: 1, source: "worker", level: "error", message: "Step failed", data: { errorCode: "HTTP_503", errorCategory: "server_error", error: "Service unavailable" } },
			]);
		});

		it("stores a wait with its time, and its end, on the attempt that asked to wait", async () => {
			const definition = workflow(
				[
					{ n: 1, kind: "manualTrigger" },
					{ n: 2, kind: "delay", config: { duration: { amount: 5, unit: "minutes" } } },
					{ n: 3, kind: "end" },
				],
				[
					[1, "default", 2],
					[2, "default", 3],
				],
			);
			const runId = await startRun(definition, {});
			const first = makeWorker();
			while (await first.worker.runOnce());
			expect(await runStatus(runId)).toBe("waiting");

			const waits = { node: 2, attempt: 1, source: "worker", level: "info", message: "Step waits; it continues when its time has come", data: { resumeAt: expect.any(String) } };
			const logs = await logsOf(runId);
			expect(logs).toEqual([waits]);
			const { resume_at: resumeAt } = (await t.pool.query("SELECT resume_at FROM step_executions WHERE run_id = $1 AND node_id = $2", [runId, id(2)])).rows[0];
			expect(new Date(logs[0].data.resumeAt)).toEqual(resumeAt);

			// Five minutes later, another worker.
			await t.pool.query("UPDATE jobs SET available_at = NOW() WHERE available_at > NOW()");
			const later = makeWorker();
			expect(await runUntilOver(later.worker, runId)).toBe("succeeded");

			expect(await logsOf(runId)).toEqual([waits, { node: 2, attempt: 1, source: "worker", level: "info", message: "Step continues; its wait is over", data: null }]);
			// The worker's output says nothing of a wait that went as asked.
			expect(first.workerLogs).toEqual([]);
			expect(later.workerLogs).toEqual([]);
		});

		it("stores a lost lease for the worker that lost it, beside what the worker that took the step stored", async () => {
			let releaseA: () => void = () => {};
			let aIsExecuting: () => void = () => {};
			const aStarted = new Promise<void>((resolve) => (aIsExecuting = resolve));
			const node = fakeNode(async (_config, _input, context) => {
				say(context, `attempt ${context.attempt} began`);
				if (context.attempt === 1) {
					aIsExecuting();
					await new Promise<void>((resolve) => (releaseA = resolve));
				}
				return { type: "success", output: { attempt: context.attempt }, selectedPort: "default" };
			});

			const runId = await startRun(fakeFlow, {});
			await assertWorkerSeesEveryRow(t);
			// A worker whose renewals do not reach the database, and that does not know it.
			const a = makeWorker({ nodes: [node], workerId: "worker-a", leaseSeconds: 0.3, store: storeOver({ renewLease: async () => ({ cancelRequested: false }) }) });
			const b = makeWorker({ nodes: [node], workerId: "worker-b" });
			expect(await b.worker.runOnce()).toBe(true); // the trigger step

			const aRun = a.worker.runOnce();
			await aStarted;
			expect(await runUntilOver(b.worker, runId)).toBe("succeeded");
			releaseA();
			expect(await aRun).toBe(true);

			// In the order they were written: at a renewal of the first worker, with the result of the second, and when the first found out.
			expect(await logsOf(runId)).toEqual([
				{ node: 2, attempt: 1, source: "node", level: "info", message: "attempt 1 began", data: null },
				{ node: 2, attempt: 2, source: "node", level: "info", message: "attempt 2 began", data: null },
				{ node: 2, attempt: 1, source: "worker", level: "warn", message: LOST, data: null },
			]);
			expect((await stepsOf(runId))[2].output_json).toEqual({ attempt: 2 });
		});

		it("keeps the batches an attempt wrote before its worker died", async () => {
			let crash: () => void = () => {};
			const crashed = new Promise<void>((resolve) => (crash = resolve));
			const node = fakeNode(async (_config, input, context) => {
				if (context.attempt === 1) {
					say(context, "before the crash");
					await crashed;
					say(context, "after the crash");
					// Never answers: there is nobody left to answer.
					await new Promise(() => {});
				}
				say(context, "second attempt");
				return { type: "success", output: input, selectedPort: "default" };
			});

			// A worker that reaches the database until it dies, and not after.
			let dead = false;
			const gone = <T>(): Promise<T> => Promise.reject(new Error("connection terminated"));
			const store = storeOver({
				renewLease: (lease, leaseSeconds) => (dead ? gone() : t.worker.db.renewLease(lease, leaseSeconds)),
				appendStepLogs: (stepExecutionId, attemptNo, records) => (dead ? gone() : t.worker.db.appendStepLogs(stepExecutionId, attemptNo, records)),
			});

			const runId = await startRun(fakeFlow, {});
			await assertWorkerSeesEveryRow(t);
			const a = makeWorker({ nodes: [node], workerId: "worker-a", leaseSeconds: 0.3, store });
			expect(await a.worker.runOnce()).toBe(true); // the trigger step
			const aRun = a.worker.runOnce();

			// The first renewal, a tenth of a second into the attempt, writes what the node logged so far.
			const before = { node: 2, attempt: 1, source: "node", level: "info", message: "before the crash", data: null };
			const deadline = Date.now() + 5_000;
			while ((await logsOf(runId)).length === 0 && Date.now() < deadline) await sleep(10);
			expect(await logsOf(runId)).toEqual([before]);
			// Nothing else of the attempt is written yet: it is still running.
			const steps = await stepsOf(runId);
			expect(await attemptsOf(steps[2].id)).toEqual([{ attempt_no: 1, status: "running", error_code: null, error_category: null }]);

			dead = true;
			crash();
			expect(await aRun).toBe(true);

			// The lease runs out, and another worker takes the step.
			const b = makeWorker({ nodes: [node], workerId: "worker-b" });
			expect(await runUntilOver(b.worker, runId)).toBe("succeeded");

			expect(await logsOf(runId)).toEqual([before, { node: 2, attempt: 2, source: "node", level: "info", message: "second attempt", data: null }]);
			// What the first worker could not write is on its output: the node's later record, and that the lease ended.
			expect(a.workerLogs.filter((entry) => entry.message === DROPPED)).toMatchObject([{ level: "warn", workerId: "worker-a", stepExecutionId: steps[2].id, attempt: 1, records: 2 }]);
		});

		it("stores 100 records of a node per attempt, then one that says the rest was cut", async () => {
			const chatty = fakeNode(async (_config, input, context) => {
				for (let n = 1; n <= 150; n++) say(context, `record ${n}`);
				return { type: "success", output: input, selectedPort: "default" };
			});
			const runId = await startRun(fakeFlow, {});
			const { worker, nodeLogs } = makeWorker({ nodes: [chatty] });

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const logs = await logsOf(runId);
			expect(logs).toHaveLength(101);
			expect(logs.slice(0, 100).map((entry) => entry.message)).toEqual(Array.from({ length: 100 }, (_, n) => `record ${n + 1}`));
			expect(logs[100]).toEqual({ node: 2, attempt: 1, source: "worker", level: "warn", message: expect.stringContaining("more than 100 records"), data: null });
			// stdout got every record.
			expect(nodeLogs).toHaveLength(150);
		});

		it("does not fail a step whose log cannot be written: the run goes on, and the worker's output says what was lost", async () => {
			const runId = await startRun(auditFlow, { user: "ada", amount: 250 });
			const { worker, workerLogs } = makeWorker({ store: storeOver({ appendStepLogs: () => Promise.reject(new Error("connection terminated")) }) });

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			expect(await statusesOf(runId)).toEqual({ 1: "succeeded", 2: "succeeded", 3: "succeeded" });
			expect(await logsOf(runId)).toEqual([]);
			const stepId = (await stepsOf(runId))[2].id;
			expect(workerLogs).toEqual([
				{ level: "warn", message: KEPT, workerId: worker.workerId, stepExecutionId: stepId, attempt: 1, records: 1, error: "connection terminated" },
				{ level: "warn", message: DROPPED, workerId: worker.workerId, stepExecutionId: stepId, attempt: 1, records: 1, error: "connection terminated" },
			]);
		});

		it("stores a record with text the database cannot hold as it is: half a surrogate pair, and a NUL character", async () => {
			const odd = fakeNode(async (_config, input, context) => {
				context.logger.log({ level: "info", message: "half \ud83d and \u0000", data: { text: "a\ud83d", nul: "b\u0000c" }, runId: context.runId, nodeId: context.nodeId, attempt: context.attempt });
				say(context, "the record after it");
				return { type: "success", output: input, selectedPort: "default" };
			});
			const runId = await startRun(fakeFlow, {});
			const { worker, workerLogs } = makeWorker({ nodes: [odd] });

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			expect(await logsOf(runId)).toEqual([
				{ node: 2, attempt: 1, source: "node", level: "info", message: "half � and \\u0000", data: { text: "a�", nul: "b\\u0000c" } },
				{ node: 2, attempt: 1, source: "node", level: "info", message: "the record after it", data: null },
			]);
			expect(workerLogs).toEqual([]);
		});
	});

	// Decisions C3, C5, C11, F30: the credential of a step is the one of its name among the credentials of the owner of the run, found when the step runs.
	describe("credentials", () => {
		const SECRET = "sk_live_51Hq8dK2eZvKYlo2C";
		const REFERENCE = "{{ credentials.stripe_live }}";

		let server: HttpsTestServer;
		let keys: { opening: ReturnType<typeof readOpeningKey>; sealing: ReturnType<typeof readSealingKey> };

		beforeAll(async () => {
			// The server of the tests has a self-signed certificate: this process accepts it.
			process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
			server = await startHttpsTestServer();
			const pair = generateKeyPair();
			keys = { opening: readOpeningKey(pair.privateKey), sealing: readSealingKey(pair.publicKey) };
		});

		afterAll(async () => {
			await server.close();
			delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
		});

		beforeEach(async () => {
			server.reset();
			await t.pool.query("DELETE FROM credentials");
		});

		/** trigger → httpRequest → end: a call of the server of the tests with the credential in a header. */
		const callingFlow = (headers: Record<string, string> = { Authorization: `Bearer ${REFERENCE}` }): WorkflowDefinition =>
			workflow(
				[
					{ n: 1, kind: "manualTrigger" },
					{ n: 2, kind: "httpRequest", config: { url: server.url("/charges"), headers } },
					{ n: 3, kind: "end" },
				],
				[
					[1, "default", 2],
					[2, "default", 3],
				],
			);

		/** A credential of this user, sealed as the API seals one, for the server of the tests. */
		async function credentialOf(ownerId: string, name = "stripe_live"): Promise<string> {
			const credentialId = randomUUID();
			const identity = { id: credentialId, ownerId, name, kind: "apiKey" as const, allowedHosts: [server.host] };
			const envelope = seal(keys.sealing, identity, { apiKey: SECRET });
			const result = await t.api.db.createCredential(ownerId, { id: credentialId, name, kind: "apiKey", allowedHosts: [server.host], ...envelope });
			if (result.status !== "created") throw new Error(`Expected the credential to be created, got ${result.status}`);
			return credentialId;
		}

		const httpNode = () => createHttpRequestNode({ allowedPrivateHosts: [server.host] });

		const stepOf = async (runId: string, n: number) =>
			(await t.pool.query("SELECT status, input_json, output_json FROM step_executions WHERE run_id = $1 AND node_id = $2", [runId, id(n)])).rows[0];

		it("sends the credential of the owner of the run, and stores the reference, the output, and the logs without the secret", async () => {
			server.handle((request, response) => json(response, 200, { got: request.headers.authorization }));
			const runId = await startRun(callingFlow(), { order: 7 });
			await credentialOf(await ownerOf(runId));
			const { worker, nodeLogs } = makeWorker({ nodes: [httpNode()], credentialsKey: keys.opening });

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			expect(server.requests.map((request) => request.headers.authorization)).toEqual([`Bearer ${SECRET}`]);
			const step = await stepOf(runId, 2);
			expect(step.output_json).toMatchObject({ body: { got: `Bearer ${REDACTED}` } });
			// What was stored of the run says nothing of the secret: the definition keeps the reference, the steps and the logs hold none of it.
			const stored = await t.pool.query("SELECT definition_json FROM workflow_versions WHERE id = (SELECT workflow_version_id FROM runs WHERE id = $1)", [runId]);
			expect(JSON.stringify(stored.rows[0].definition_json)).toContain(REFERENCE);
			const steps = await t.pool.query("SELECT input_json, output_json FROM step_executions WHERE run_id = $1", [runId]);
			const logs = await t.pool.query("SELECT message, data FROM step_logs WHERE run_id = $1", [runId]);
			const attempts = await t.pool.query("SELECT error FROM step_attempts WHERE step_execution_id IN (SELECT id FROM step_executions WHERE run_id = $1)", [runId]);
			expect(JSON.stringify([steps.rows, logs.rows, attempts.rows, nodeLogs])).not.toContain(SECRET);
		});

		it("does not find another user's credential of the same name: the step fails, naming the credential", async () => {
			const runId = await startRun(callingFlow(), {});
			const somebodyElse = await ownerOf(await startRun(callingFlow(), {}));
			await credentialOf(somebodyElse);
			const { worker } = makeWorker({ nodes: [httpNode()], credentialsKey: keys.opening });

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const attempt = (await t.pool.query("SELECT error_code, error_category, error FROM step_attempts WHERE step_execution_id = (SELECT id FROM step_executions WHERE run_id = $1 AND node_id = $2)", [runId, id(2)])).rows[0];
			expect(attempt).toMatchObject({ error_code: "CREDENTIAL_NOT_FOUND", error_category: "configuration" });
			expect(attempt.error).toContain("credentials.stripe_live");
			expect(server.requests).toEqual([]);
		});

		it("fails the step of a run whose credential was deleted in the meantime, naming it", async () => {
			const runId = await startRun(callingFlow(), {});
			const credentialId = await credentialOf(await ownerOf(runId));
			// The rule of C11 holds a credential for a published version that names it; here the version was seeded around the API, so nothing holds it.
			expect(await t.api.db.deleteCredential(await ownerOf(runId), credentialId, { credentialNamesIn: () => [] })).toEqual({ status: "deleted" });
			const { worker } = makeWorker({ nodes: [httpNode()], credentialsKey: keys.opening });

			expect(await runUntilOver(worker, runId)).toBe("failed");

			const attempt = (await t.pool.query("SELECT error_code, error FROM step_attempts WHERE step_execution_id = (SELECT id FROM step_executions WHERE run_id = $1 AND node_id = $2)", [runId, id(2)])).rows[0];
			expect(attempt.error_code).toBe("CREDENTIAL_NOT_FOUND");
			expect(attempt.error).toContain("credentials.stripe_live");
		});

		it("lets a payload shaped like a reference choose no credential: it is sent as the text it is", async () => {
			const runId = await startRun(callingFlow({ "X-Echo": "{{ trigger.token }}" }), { token: REFERENCE });
			const { worker } = makeWorker({ nodes: [httpNode()], credentialsKey: keys.opening });

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			expect(server.requests[0].headers["x-echo"]).toBe(REFERENCE);
			expect((await stepOf(runId, 2)).input_json).toEqual({ token: REFERENCE });
		});

		it("uses the credential that exists when the step is retried: a run that failed for want of it succeeds (decisions C5, F34)", async () => {
			server.handle((request, response) => json(response, 200, { got: request.headers.authorization }));
			const runId = await startRun(callingFlow(), {});
			const owner = await ownerOf(runId);
			const { worker } = makeWorker({ nodes: [httpNode()], credentialsKey: keys.opening });
			expect(await runUntilOver(worker, runId)).toBe("failed");
			const step = (await t.pool.query<{ id: string }>("SELECT id FROM step_executions WHERE run_id = $1 AND node_id = $2", [runId, id(2)])).rows[0];

			await credentialOf(owner);
			expect(await t.api.db.retryStep(owner, runId, step.id)).toMatchObject({ status: "retried" });

			expect(await runUntilOver(worker, runId)).toBe("succeeded");
			expect(server.requests.map((request) => request.headers.authorization)).toEqual([`Bearer ${SECRET}`]);
			const attempts = (await t.pool.query("SELECT attempt_no, status, error_code FROM step_attempts WHERE step_execution_id = $1 ORDER BY attempt_no", [step.id])).rows;
			expect(attempts).toEqual([
				{ attempt_no: 1, status: "failed_terminal", error_code: "CREDENTIAL_NOT_FOUND" },
				{ attempt_no: 2, status: "succeeded", error_code: null },
			]);
		});

		it("fails the step without a key, and the worker goes on with the next job (decision F26)", async () => {
			const runId = await startRun(callingFlow(), {});
			await credentialOf(await ownerOf(runId));
			const { worker, workerLogs } = makeWorker({ nodes: [httpNode()] });

			expect(await runUntilOver(worker, runId)).toBe("failed");

			expect(workerLogs.find((entry) => entry.message === "Step failed")).toMatchObject({ errorCode: "CREDENTIALS_NOT_CONFIGURED", errorCategory: "configuration" });
			expect(server.requests).toEqual([]);
		});
	});

	// Decision F36: a Filter that stops is a step that succeeded and selected no port; the run succeeds without the steps below it.
	describe("the Filter node", () => {
		const filtered = (condition: string): WorkflowDefinition =>
			workflow(
				[
					{ n: 1, kind: "manualTrigger" },
					{ n: 2, kind: "filter", config: { condition } },
					{ n: 3, kind: "log", config: { message: "kept" } },
					{ n: 4, kind: "end" },
				],
				[
					[1, "default", 2],
					[2, "pass", 3],
					[3, "default", 4],
				],
			);
		const stepsOf = async (runId: string) =>
			Object.fromEntries((await t.pool.query<{ node_id: string; status: string; output_json: unknown }>("SELECT node_id, status, output_json FROM step_executions WHERE run_id = $1", [runId])).rows.map((row) => [row.node_id, { status: row.status, output: row.output_json }]));

		it("lets the run succeed with the steps below a stop skipped, and their nodes never run", async () => {
			const runId = await startRun(filtered("{{ trigger.total > 100 }}"), { total: 5 });
			const { worker, nodeLogs } = makeWorker();

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			expect(await stepsOf(runId)).toEqual({
				[id(1)]: { status: "succeeded", output: { total: 5 } },
				[id(2)]: { status: "succeeded", output: { passed: false } },
				[id(3)]: { status: "skipped", output: null },
				[id(4)]: { status: "skipped", output: null },
			});
			expect(nodeLogs).toEqual([]);
		});

		it("runs every step when the condition holds", async () => {
			const runId = await startRun(filtered("{{ trigger.total > 100 }}"), { total: 250 });
			const { worker, nodeLogs } = makeWorker();

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			expect(await stepsOf(runId)).toMatchObject({ [id(2)]: { status: "succeeded", output: { total: 250 } }, [id(3)]: { status: "succeeded" }, [id(4)]: { status: "succeeded" } });
			expect(nodeLogs.map((record) => record.message)).toEqual(["kept"]);
		});
	});
});
