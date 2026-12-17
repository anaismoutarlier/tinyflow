import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import type { ServerResponse } from "node:http";
import { DatabaseClient, type CompleteStepParams } from "@tinyflow/database";
import { assertWorkerSeesEveryRow, createTestDatabase, expireLease, seedRun, seedWorkflowVersion, type TestDatabase } from "@tinyflow/database/testing";
import { NodeRegistry } from "@tinyflow/engine";
import { createHttpRequestNode, registerBuiltinNodes } from "@tinyflow/nodes";
import type { NodeDefinition, NodeLogRecord, WorkflowDefinition, WorkflowNode } from "@tinyflow/schemas";
import { cuttablePool, storeFailingAt } from "./faults.js";
import { json, startHttpsTestServer, type HttpsTestServer } from "./https-test-server.js";
import { fakeNode, id, workflow } from "./test-helpers.js";
import { WorkflowWorker, type WorkerLogEntry, type WorkerOptions, type WorkerStore } from "../worker.js";

// Fault injection (step 11 of Phase 4, decision F35): the mechanisms of the
// phase are tested each on its own elsewhere. Here the system is broken
// between them, each test a whole run through a real worker and a real
// PostgreSQL, against a server on this machine that answers by a script.
// Skipped unless TEST_DATABASE_URL points at a disposable server.
const url = process.env.TEST_DATABASE_URL;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Answer = "hang" | 200 | 429 | 500;

describe.skipIf(!url)("faults between the mechanisms (decision F35)", { timeout: 60_000 }, () => {
	let t: TestDatabase;
	let server: HttpsTestServer;
	/** Answers that were never sent, so that the server can close. */
	const hanging: ServerResponse[] = [];

	beforeAll(async () => {
		// The server of the tests has a self-signed certificate: this process accepts it.
		process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
		t = await createTestDatabase(url as string);
		server = await startHttpsTestServer();
	});

	afterAll(async () => {
		await server.close();
		await t?.destroy();
		delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	});

	beforeEach(async () => {
		await t.pool.query("TRUNCATE runs CASCADE");
		server.reset();
	});

	afterEach(() => {
		for (const response of hanging.splice(0)) response.end();
	});

	// --- The pieces ---

	const httpNode = () => createHttpRequestNode({ allowedPrivateHosts: [server.host] });

	function makeWorker(options: Partial<WorkerOptions> & { nodes?: NodeDefinition[]; store?: WorkerStore } = {}) {
		const { nodes = [httpNode()], store = t.worker.db, ...workerOptions } = options;
		const registry = registerBuiltinNodes(new NodeRegistry());
		for (const node of nodes) registry.register(node);
		const nodeLogs: NodeLogRecord[] = [];
		const workerLogs: WorkerLogEntry[] = [];
		const worker = new WorkflowWorker({
			store,
			registry,
			logger: { log: (record) => nodeLogs.push(record) },
			log: (entry) => workerLogs.push(entry),
			// With full jitter a retry waits a random part of its delay: here, no time at all unless a test says otherwise.
			random: () => 0,
			pollIntervalMs: 5,
			...workerOptions,
		});
		return { worker, nodeLogs, workerLogs };
	}

	/** trigger → call (the HTTP Request node, or a stand-in registered under its kind) → end. */
	const callFlow = (config: Record<string, unknown> = {}, retry?: WorkflowNode["retry"]): WorkflowDefinition =>
		workflow(
			[
				{ n: 1, kind: "manualTrigger" },
				{ n: 2, kind: "httpRequest", config: { method: "POST", url: server.url("/orders"), body: { order: 7 }, ...config }, retry },
				{ n: 3, kind: "end" },
			],
			[
				[1, "default", 2],
				[2, "default", 3],
			],
		);

	async function startRun(definition: WorkflowDefinition, payload: unknown = {}): Promise<string> {
		const versionId = await seedWorkflowVersion(t.pool, definition);
		const { runId } = await seedRun(t.pool, { workflowVersionId: versionId, triggerNodeId: id(1), triggerPayload: payload });
		return runId;
	}

	const runStatus = async (runId: string): Promise<string> => (await t.pool.query("SELECT status FROM runs WHERE id = $1", [runId])).rows[0].status;
	const isOver = (status: string) => status === "succeeded" || status === "failed";

	async function runUntilOver(worker: WorkflowWorker, runId: string, deadlineMs = 20_000): Promise<string> {
		await assertWorkerSeesEveryRow(t);
		const deadline = Date.now() + deadlineMs;
		for (;;) {
			const worked = await worker.runOnce();
			const status = await runStatus(runId);
			if (isOver(status)) return status;
			if (Date.now() > deadline) throw new Error(`Run ${runId} is still ${status}`);
			if (!worked) await sleep(20);
		}
	}

	const stepOf = async (runId: string, n: number) =>
		(await t.pool.query<{ id: string; status: string; output_json: unknown; resume_at: Date | null }>("SELECT id, status, output_json, resume_at FROM step_executions WHERE run_id = $1 AND node_id = $2", [runId, id(n)])).rows[0];
	const attemptsOf = async (runId: string, n: number) =>
		(
			await t.pool.query<{ attempt_no: number; status: string; error_code: string | null; error_category: string | null; started_at: Date; retry_at: Date | null }>(
				"SELECT a.attempt_no, a.status, a.error_code, a.error_category, a.started_at, a.retry_at FROM step_attempts a JOIN step_executions s ON s.id = a.step_execution_id WHERE s.run_id = $1 AND s.node_id = $2 ORDER BY a.attempt_no",
				[runId, id(n)],
			)
		).rows;
	const jobOf = async (runId: string, n: number) =>
		(await t.pool.query<{ id: string; available_at: Date }>("SELECT j.id, j.available_at FROM jobs j JOIN step_executions s ON s.id = j.step_execution_id WHERE s.run_id = $1 AND s.node_id = $2", [runId, id(n)])).rows[0];

	/**
	 * The server answers by a script, one entry per request, the last one for
	 * every request after it; it records the `Idempotency-Key` of each and when
	 * it arrived. A server that honors the keys answers a repeated key with what
	 * it answered the first time and acts no second time (decision F14).
	 */
	function script(answers: Answer[], options: { honorKeys?: boolean } = {}) {
		const keys: Array<string | undefined> = [];
		const arrivals: number[] = [];
		const acted: string[] = [];
		const answered = new Map<string, unknown>();
		server.handle((request, response) => {
			const key = request.headers["idempotency-key"] as string | undefined;
			keys.push(key);
			arrivals.push(Date.now());
			if (options.honorKeys && key !== undefined && answered.has(key)) {
				json(response, 200, answered.get(key));
				return;
			}
			const answer = answers.length > 1 ? answers.shift()! : answers[0];
			if (answer === "hang") {
				hanging.push(response);
				return;
			}
			acted.push(request.body);
			if (answer === 200) {
				const body = { acted: acted.length };
				if (key !== undefined) answered.set(key, body);
				json(response, 200, body);
			} else if (answer === 429) {
				json(response, 429, { slow: true }, { "retry-after": "1" });
			} else {
				json(response, 500, { down: true });
			}
		});
		return { keys, arrivals, acted };
	}

	// --- The faults ---

	describe("the worker stops after the request was sent and before the result is stored (decisions F14, F18)", () => {
		it.each([
			{ what: "honors", honorKeys: true, actions: 1 },
			{ what: "ignores", honorKeys: false, actions: 2 },
		])("a second worker sends the request again with the same key; a server that $what the key acts $actions time(s)", async ({ honorKeys, actions }) => {
			const sent = script([200], { honorKeys });
			const runId = await startRun(callFlow());
			// The first worker's store loses the connection at the moment it stores the result of the call.
			const failFor = new Set<string>();
			const { store, point } = storeFailingAt(t.worker.db, "completeStep", (params: CompleteStepParams) => failFor.has(params.stepExecutionId));
			const first = makeWorker({ store });

			await first.worker.runOnce(); // the trigger
			failFor.add((await stepOf(runId, 2)).id);
			// The call: sent, answered, and its result lost. runOnce passes a storage failure on; the loop would log it and pause.
			await expect(first.worker.runOnce()).rejects.toMatchObject({ code: "ECONNRESET" });
			expect(point.failures).toBe(1);
			expect((await stepOf(runId, 2)).status).toBe("running");
			expect(sent.keys).toEqual([`${runId}:${id(2)}`]);

			// Its lease runs out; a second worker takes the step and sends the request again.
			await expireLease(t.pool, (await jobOf(runId, 2)).id);
			const second = makeWorker();
			expect(await runUntilOver(second.worker, runId)).toBe("succeeded");

			expect(sent.keys).toEqual([`${runId}:${id(2)}`, `${runId}:${id(2)}`]);
			expect(sent.acted).toHaveLength(actions);
			// What the run stores is the second answer: the first was lost with the worker.
			expect((await stepOf(runId, 2)).output_json).toMatchObject({ status: 200, body: { acted: actions } });
			expect((await attemptsOf(runId, 2)).map((attempt) => [attempt.attempt_no, attempt.status, attempt.error_code])).toEqual([
				[1, "failed_retryable", "ATTEMPT_ABANDONED"],
				[2, "succeeded", null],
			]);
		});
	});

	describe("the other side fails and recovers (decisions F6, F17, F19, F46)", () => {
		it.each([
			["a timeout", ["hang", 200] as Answer[], { timeoutMs: 200 }, "HTTP_TIMEOUT", "timeout"],
			["a 429 with Retry-After", [429, 200] as Answer[], {}, "HTTP_ERROR_STATUS", "rate_limited"],
			["a 500", [500, 200] as Answer[], {}, "HTTP_ERROR_STATUS", "server_error"],
		])("%s recovers on a later attempt, and the trace shows every attempt", async (_what, answers, config, code, category) => {
			const sent = script(answers);
			const runId = await startRun(callFlow(config));
			const { worker } = makeWorker();

			expect(await runUntilOver(worker, runId)).toBe("succeeded");

			const attempts = await attemptsOf(runId, 2);
			expect(attempts.map((attempt) => [attempt.attempt_no, attempt.status, attempt.error_code, attempt.error_category])).toEqual([
				[1, "failed_retryable", code, category],
				[2, "succeeded", null, null],
			]);
			expect(sent.keys).toHaveLength(2);
			expect((await stepOf(runId, 2)).output_json).toMatchObject({ status: 200 });
			if (category === "rate_limited") {
				// The second request came no sooner than the first answer asked (decision F46).
				expect(sent.arrivals[1] - sent.arrivals[0]).toBeGreaterThanOrEqual(900);
				expect(attempts[0].retry_at!.getTime() - attempts[0].started_at.getTime()).toBeGreaterThanOrEqual(900);
			}
		});

		it("a failure that stays ends the run as failed after the last attempt, and nothing is sent after it", async () => {
			const sent = script([500]);
			const runId = await startRun(callFlow());
			const { worker } = makeWorker();

			expect(await runUntilOver(worker, runId)).toBe("failed");

			expect((await attemptsOf(runId, 2)).map((attempt) => attempt.status)).toEqual(["failed_retryable", "failed_retryable", "failed_terminal"]);
			expect(sent.keys).toHaveLength(3);
			// Nothing below the step was ever planned.
			expect(await stepOf(runId, 3)).toBeUndefined();
			await sleep(50);
			expect(sent.keys).toHaveLength(3);
		});
	});

	describe("the database is cut (decisions F18, F20, F40)", () => {
		it("while a result is stored: the result is lost, the lease runs out, and the step runs again", async () => {
			const executions: number[] = [];
			const cuttable = cuttablePool(t.worker.pool);
			const { worker: first, workerLogs } = makeWorker({
				store: new DatabaseClient(cuttable.pool),
				nodes: [
					fakeNode(async (_config, input, context) => {
						executions.push(context.attempt);
						// The connection goes away between the node's answer and the write of its result.
						if (executions.length === 1) cuttable.cut();
						return { type: "success", output: input, selectedPort: "default" };
					}),
				],
			});
			const runId = await startRun(callFlow(), { order: 7 });

			await first.runOnce(); // the trigger
			// The call: executed, its result not stored. runOnce passes the storage failure on.
			await expect(first.runOnce()).rejects.toMatchObject({ code: "ECONNRESET" });
			expect(workerLogs.map((entry) => entry.message)).not.toContain("Step failed");
			expect((await stepOf(runId, 2)).status).toBe("running");
			expect((await stepOf(runId, 2)).output_json).toBeNull();

			cuttable.restore();
			await expireLease(t.pool, (await jobOf(runId, 2)).id);
			expect(await runUntilOver(makeWorker({ nodes: [fakeNode(async (_c, input) => ({ type: "success", output: input, selectedPort: "default" }))] }).worker, runId)).toBe("succeeded");

			expect(executions).toEqual([1]);
			expect((await attemptsOf(runId, 2)).map((attempt) => [attempt.attempt_no, attempt.status, attempt.error_code])).toEqual([
				[1, "failed_retryable", "ATTEMPT_ABANDONED"],
				[2, "succeeded", null],
			]);
		});

		it("during a renewal: the worker lets the job go when its lease ends, records nothing, and another worker takes the step", async () => {
			const cuttable = cuttablePool(t.worker.pool);
			let release: () => void = () => {};
			const aborted: unknown[] = [];
			const holding = fakeNode(
				(_config, input, context) =>
					new Promise((resolve, reject) => {
						release = () => resolve({ type: "success", output: input, selectedPort: "default" });
						context.signal.addEventListener("abort", () => {
							aborted.push(context.signal.reason);
							reject(context.signal.reason);
						});
					}),
			);
			// A lease of three seconds: renewed every second, tried again a second after a failure, and ended on the worker's clock when none got through.
			const { worker: first, workerLogs } = makeWorker({ store: new DatabaseClient(cuttable.pool), nodes: [holding], leaseSeconds: 3 });
			const runId = await startRun(callFlow(), { order: 7 });

			await first.runOnce(); // the trigger
			const inFlight = first.runOnce(); // the call: holds until released or told to stop
			await sleep(100);
			cuttable.cut();
			await inFlight;

			// Tried again after the failure, until the lease ended: more than one renewal failed.
			expect(workerLogs.filter((entry) => entry.message === "Lease renewal failed; it will be tried again").length).toBeGreaterThanOrEqual(2);
			expect(aborted).toHaveLength(1);
			expect(String((aborted[0] as Error).message)).toMatch(/lease ended before it could be renewed/);
			expect(workerLogs.some((entry) => /lease ended before it could be renewed/.test(String(entry.message)))).toBe(true);
			expect((await stepOf(runId, 2)).status).toBe("running");
			expect((await attemptsOf(runId, 2)).map((attempt) => attempt.status)).toEqual(["running"]);

			cuttable.restore();
			await expireLease(t.pool, (await jobOf(runId, 2)).id);
			const second = makeWorker({ nodes: [fakeNode(async (_c, input) => ({ type: "success", output: input, selectedPort: "default" }))] });
			expect(await runUntilOver(second.worker, runId)).toBe("succeeded");

			expect((await attemptsOf(runId, 2)).map((attempt) => [attempt.attempt_no, attempt.status, attempt.error_code])).toEqual([
				[1, "failed_retryable", "ATTEMPT_ABANDONED"],
				[2, "succeeded", null],
			]);
			release();
		});
	});

	describe("a worker stopped while the run waits (decisions F16, F19, F21)", () => {
		it("during a delay: a new worker carries on at the stored time", async () => {
			const runId = await startRun(
				workflow(
					[
						{ n: 1, kind: "manualTrigger" },
						{ n: 2, kind: "delay", config: { duration: { amount: 1, unit: "seconds" } } },
						{ n: 3, kind: "end" },
					],
					[
						[1, "default", 2],
						[2, "default", 3],
					],
				),
				{ order: 7 },
			);
			const first = makeWorker();
			await first.worker.runOnce(); // the trigger
			await first.worker.runOnce(); // the delay asks to wait
			await first.worker.stop();
			const delay = await stepOf(runId, 2);
			expect(delay.status).toBe("waiting");
			expect(await runStatus(runId)).toBe("waiting");

			const second = makeWorker();
			expect(await runUntilOver(second.worker, runId)).toBe("succeeded");

			const end = await attemptsOf(runId, 3);
			expect(end[0].started_at.getTime()).toBeGreaterThanOrEqual(delay.resume_at!.getTime());
			expect((await stepOf(runId, 2)).status).toBe("succeeded");
			expect((await attemptsOf(runId, 2)).map((attempt) => attempt.status)).toEqual(["succeeded"]);
		});

		it("during a backoff: a new worker tries the step again at the stored time", async () => {
			const sent = script([500, 200]);
			const runId = await startRun(callFlow({}, { initialDelayMs: 1000, maxAttempts: 3 }));
			// The jitter takes the whole delay here: the retry is a second after the failure.
			const first = makeWorker({ random: () => 0.999 });
			await first.worker.runOnce(); // the trigger
			await first.worker.runOnce(); // the call fails, and the step waits for its retry
			await first.worker.stop();
			const [failed] = await attemptsOf(runId, 2);
			expect(failed).toMatchObject({ status: "failed_retryable", error_code: "HTTP_ERROR_STATUS" });
			expect((await jobOf(runId, 2)).available_at).toEqual(failed.retry_at);
			expect(await runStatus(runId)).toBe("waiting");

			const second = makeWorker();
			expect(await runUntilOver(second.worker, runId)).toBe("succeeded");

			expect(sent.arrivals[1]).toBeGreaterThanOrEqual(failed.retry_at!.getTime() - 5);
			expect((await attemptsOf(runId, 2)).map((attempt) => attempt.status)).toEqual(["failed_retryable", "succeeded"]);
		});
	});
});
