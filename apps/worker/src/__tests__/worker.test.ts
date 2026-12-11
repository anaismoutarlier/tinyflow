import { describe, it, expect } from "vitest";
import {
	FencingError,
	type BeginAttemptOptions,
	type BegunAttempt,
	type CompleteStepParams,
	type FailStepParams,
	type FailStepResult,
	type Job,
	type Lease,
	type StepContext,
} from "@tinyflow/database";
import { NodeRegistry } from "@tinyflow/engine";
import { registerBuiltinNodes } from "@tinyflow/nodes";
import type { NodeDefinition, NodeExecutionContext, NodeLogRecord, RetryPolicy, WorkflowDefinition, WorkflowNode } from "@tinyflow/schemas";
import { RETRYING, failure, fakeNode, id, workflow } from "./test-helpers.js";
import { WorkflowWorker, type WorkerLogEntry, type WorkerOptions, type WorkerStore } from "../worker.js";

// start -> shape -> check -+- true --> audit -> done
//                          +- false -> rejected
const orderFlow = workflow(
	[
		{ n: 1, kind: "manualTrigger", name: "start" },
		{ n: 2, kind: "set", name: "shape", config: { fields: [{ name: "total", value: "{{ trigger.amount }}" }] } },
		{ n: 3, kind: "ifElse", name: "check", config: { condition: "{{ input.total > 100 }}" } },
		{ n: 4, kind: "log", name: "audit", config: { message: "large order from {{ trigger.user }}" } },
		{ n: 5, kind: "end", config: { output: { total: "{{ nodes.shape.output.total }}" } } },
		{ n: 6, kind: "end" },
	],
	[
		[1, "default", 2],
		[2, "default", 3],
		[3, "true", 4],
		[4, "default", 5],
		[3, "false", 6],
	],
);

/** A store that hands out one job and records what the worker does with it. */
class FakeStore implements WorkerStore {
	queue: Job[] = [];
	attempt: BegunAttempt | null = { attemptNo: 1, abandonedAttempts: 0, runExpired: false };
	/** What `failStep` answers when it is asked for a retry. Null: the database did not schedule it. */
	retryAt: Date | null = new Date("2026-12-10T12:00:00.000Z");
	/** An error to throw from the method of that name. */
	errors: Partial<Record<keyof WorkerStore, unknown>> = {};

	began: Lease[] = [];
	beganWith: BeginAttemptOptions[] = [];
	/** How often the step's data was loaded. */
	loaded = 0;
	completed: CompleteStepParams[] = [];
	failed: FailStepParams[] = [];

	constructor(public context: StepContext) {}

	async claimJob(): Promise<Job | null> {
		if (this.errors.claimJob) throw this.errors.claimJob;
		return this.queue.shift() ?? null;
	}

	async beginAttempt(lease: Lease, options: BeginAttemptOptions = {}): Promise<BegunAttempt | null> {
		if (this.errors.beginAttempt) throw this.errors.beginAttempt;
		this.began.push(lease);
		this.beganWith.push(options);
		return this.attempt;
	}

	async loadStepContext(): Promise<StepContext> {
		if (this.errors.loadStepContext) throw this.errors.loadStepContext;
		this.loaded++;
		return this.context;
	}

	async completeStep(params: CompleteStepParams): Promise<void> {
		if (this.errors.completeStep) throw this.errors.completeStep;
		this.completed.push(params);
	}

	async failStep(params: FailStepParams): Promise<FailStepResult> {
		if (this.errors.failStep) throw this.errors.failStep;
		this.failed.push(params);
		return { retryAt: params.retryDelayMs === undefined ? null : this.retryAt };
	}
}

const job = (): Job => ({
	id: "job-1",
	step_execution_id: "step-1",
	owner_id: "user-1",
	available_at: new Date(),
	claimed_by: "w1",
	lease_expires_at: new Date(Date.now() + 30_000),
	lease_token: 7,
	created_at: new Date(),
});

const LEASE: Lease = { jobId: "job-1", workerId: "w1", leaseToken: 7, stepExecutionId: "step-1" };

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

interface SetupOptions {
	definition?: unknown;
	/** Number of the node the claimed step belongs to. */
	node: number;
	input?: unknown;
	/** Outputs of steps that already succeeded, as [node number, output]. */
	outputs?: Array<[n: number, output: unknown]>;
	triggerPayload?: unknown;
	/** The number of the attempt in the trace of the step. */
	attemptNo?: number;
	/** How many of the attempts before it were lost with their worker. */
	abandonedAttempts?: number;
	/** The run has outlived its life. */
	runExpired?: boolean;
	extraNodes?: NodeDefinition[];
	worker?: Partial<WorkerOptions>;
}

function setup(options: SetupOptions) {
	const store = new FakeStore({
		stepExecutionId: "step-1",
		runId: "run-1",
		nodeId: id(options.node),
		input: options.input,
		triggerPayload: options.triggerPayload ?? null,
		definition: options.definition ?? orderFlow,
		outputs: (options.outputs ?? []).map(([n, output]) => ({ nodeId: id(n), output })),
	});
	store.queue.push(job());
	store.attempt = { attemptNo: options.attemptNo ?? 1, abandonedAttempts: options.abandonedAttempts ?? 0, runExpired: options.runExpired ?? false };

	const registry = registerBuiltinNodes(new NodeRegistry());
	for (const node of options.extraNodes ?? []) registry.register(node);

	const nodeLogs: NodeLogRecord[] = [];
	const workerLogs: WorkerLogEntry[] = [];
	const worker = new WorkflowWorker({
		store,
		registry,
		workerId: "w1",
		logger: { log: (record) => nodeLogs.push(record) },
		log: (entry) => workerLogs.push(entry),
		...options.worker,
	});

	return { store, worker, nodeLogs, workerLogs };
}

/** A one-node-after-the-trigger workflow around a fake node, which may state a retry policy of its own. */
const fakeFlow = (retry?: WorkflowNode["retry"]): WorkflowDefinition =>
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

interface FakeOptions extends Partial<SetupOptions> {
	/** The retry policy of the fake node's kind. Without it the kind has one attempt. */
	defaultRetry?: RetryPolicy;
	/** What the node itself states over that policy. */
	retry?: WorkflowNode["retry"];
}

function setupFake(execute: NodeDefinition["execute"], options: FakeOptions = {}) {
	const { defaultRetry, retry, ...rest } = options;
	return setup({ definition: fakeFlow(retry), node: 2, input: { n: 1 }, outputs: [[1, {}]], extraNodes: [fakeNode(execute, { defaultRetry })], ...rest });
}

/** A node whose remote system is down: an error that trying again can fix. */
const down: NodeDefinition["execute"] = async () => {
	throw failure("HTTP_503", "server_error", "Service unavailable");
};

describe("WorkflowWorker — executing a step", () => {
	it("does nothing when there is no job", async () => {
		const { store, worker } = setup({ node: 1 });
		store.queue = [];

		expect(await worker.runOnce()).toBe(false);
		expect(store.began).toEqual([]);
	});

	it("begins an attempt under the job's lease before doing anything else", async () => {
		const { store, worker } = setup({ node: 1, input: { amount: 250 } });

		expect(await worker.runOnce()).toBe(true);
		expect(store.began).toEqual([LEASE]);
	});

	it("commits the output and schedules the next node with that output as its input", async () => {
		const { store, worker } = setup({ node: 1, input: { amount: 250, user: "ada" } });
		await worker.runOnce();

		expect(store.failed).toEqual([]);
		expect(store.completed).toEqual([
			{
				...LEASE,
				attemptNo: 1,
				output: { amount: 250, user: "ada" },
				next: [{ nodeId: id(2), input: { amount: 250, user: "ada" } }],
				skippedNodeIds: [],
			},
		]);
	});

	it("takes the selected branch and skips everything on the other one", async () => {
		const { store, worker } = setup({
			node: 3,
			input: { total: 250 },
			outputs: [
				[1, { amount: 250 }],
				[2, { total: 250 }],
			],
		});
		await worker.runOnce();

		expect(store.completed[0]).toMatchObject({ next: [{ nodeId: id(4), input: { total: 250 } }], skippedNodeIds: [id(6)] });
	});

	it("skips the whole true branch when the condition is false", async () => {
		const { store, worker } = setup({
			node: 3,
			input: { total: 5 },
			outputs: [
				[1, { amount: 5 }],
				[2, { total: 5 }],
			],
		});
		await worker.runOnce();

		expect(store.completed[0].next).toEqual([{ nodeId: id(6), input: { total: 5 } }]);
		expect([...store.completed[0].skippedNodeIds].sort()).toEqual([id(4), id(5)]);
	});

	it("schedules nothing after an end node", async () => {
		const { store, worker } = setup({
			node: 5,
			input: {},
			outputs: [
				[1, {}],
				[2, { total: 250 }],
				[3, {}],
				[4, {}],
			],
		});
		await worker.runOnce();

		expect(store.completed[0]).toMatchObject({ output: { total: 250 }, next: [], skippedNodeIds: [] });
	});
});

describe("WorkflowWorker — what a node can see", () => {
	it("exposes the trigger node's output as `trigger` and named upstream outputs as `nodes`", async () => {
		const { store, worker } = setup({
			node: 2,
			input: { amount: 250 },
			// The raw payload differs from what the trigger produced; expressions see the latter.
			triggerPayload: { amount: "raw" },
			outputs: [[1, { amount: 250 }]],
		});
		await worker.runOnce();

		expect(store.completed[0].output).toEqual({ amount: 250, total: 250 });
	});

	it("does not expose the output of a node that is not upstream", async () => {
		// Node 6 sits on the false branch; node 4 ("audit") is on the true branch.
		const definition = workflow(
			[
				{ n: 1, kind: "manualTrigger", name: "start" },
				{ n: 4, kind: "log", name: "audit" },
				{ n: 6, kind: "end", config: { output: "{{ nodes.audit.output }}" } },
			],
			[
				[1, "default", 4],
				[1, "default", 6],
			],
		);
		const { store, worker } = setup({
			definition,
			node: 6,
			input: {},
			outputs: [
				[1, {}],
				[4, { secret: "from the other branch" }],
			],
		});
		await worker.runOnce();

		expect(store.completed).toEqual([]);
		expect(store.failed[0]).toMatchObject({ errorCode: "EXPR_MISSING_REFERENCE", errorCategory: "validation", retryDelayMs: undefined });
	});

	it("passes the attempt number, a key that is stable across attempts, and the logger", async () => {
		const seen: NodeExecutionContext[] = [];
		const execute: NodeDefinition["execute"] = async (_config, input, context) => {
			seen.push(context);
			context.logger.log({ level: "info", message: "hello", data: null, runId: context.runId, nodeId: context.nodeId, attempt: context.attempt });
			return { type: "success", output: input, selectedPort: "default" };
		};

		const first = setupFake(execute, { attemptNo: 1 });
		await first.worker.runOnce();
		const second = setupFake(execute, { attemptNo: 2 });
		await second.worker.runOnce();

		expect(seen.map((context) => context.attempt)).toEqual([1, 2]);
		expect(seen[0]).toMatchObject({ runId: "run-1", nodeId: id(2) });
		expect(seen[0].idempotencyKey).toBe(seen[1].idempotencyKey);
		expect(seen[0].idempotencyKey).toContain("run-1");
		expect(seen[0].idempotencyKey).toContain(id(2));
		expect(seen[0].signal.aborted).toBe(false);
		expect(second.nodeLogs).toEqual([{ level: "info", message: "hello", data: null, runId: "run-1", nodeId: id(2), attempt: 2 }]);
	});

	it("aborts the node's signal when the lease runs out", async () => {
		let aborted = false;
		const { store, worker } = setupFake(
			(_config, _input, context) =>
				new Promise((_resolve, reject) => {
					context.signal.addEventListener("abort", () => {
						aborted = true;
						reject(new Error("aborted: lease expired"));
					});
				}),
			{ worker: { leaseSeconds: 0.05 } },
		);
		await worker.runOnce();

		expect(aborted).toBe(true);
		expect(store.failed[0]).toMatchObject({ errorCode: "UNKNOWN_ERROR", errorCategory: "unknown" });
	});
});

describe("WorkflowWorker — failures", () => {
	it("fails the step for good when the error says retrying cannot help", async () => {
		const definition = workflow(
			[
				{ n: 1, kind: "manualTrigger" },
				{ n: 2, kind: "set", config: { fields: "not a list" } },
			],
			[[1, "default", 2]],
		);
		const { store, worker } = setup({ definition, node: 2, input: {}, outputs: [[1, {}]] });
		await worker.runOnce();

		expect(store.completed).toEqual([]);
		expect(store.failed).toHaveLength(1);
		expect(store.failed[0]).toMatchObject({ ...LEASE, attemptNo: 1, errorCode: "NODE_CONFIG_INVALID", errorCategory: "configuration", retryDelayMs: undefined });
		expect(store.failed[0].error).toContain("fields");
	});

	it("fails a step of a kind without a retry policy at its first error, whatever the error (decision F17)", async () => {
		const { store, worker } = setupFake(down);
		await worker.runOnce();

		expect(store.failed).toEqual([
			{ ...LEASE, attemptNo: 1, error: "Service unavailable", errorCode: "HTTP_503", errorCategory: "server_error", retryDelayMs: undefined, runLifetimeMs: THIRTY_DAYS_MS },
		]);
	});

	it("asks for a retry of an error that the policy of its node names, after the first delay of the policy", async () => {
		const { store, worker } = setupFake(down, { defaultRetry: RETRYING, worker: { random: () => 0.5 } });
		await worker.runOnce();

		// Full jitter: a random part, here half, of the first delay of one second.
		expect(store.failed).toEqual([
			{ ...LEASE, attemptNo: 1, error: "Service unavailable", errorCode: "HTTP_503", errorCategory: "server_error", retryDelayMs: 500, runLifetimeMs: THIRTY_DAYS_MS },
		]);
		// A delay and never a time: the time is the database's to compute (decision F19).
		expect(store.failed[0]).not.toHaveProperty("retryAt");
	});

	it("waits longer after each failure, and asks for no retry after the last attempt of the policy", async () => {
		const delays: Array<number | undefined> = [];
		for (const attemptNo of [1, 2, 3]) {
			const { store, worker } = setupFake(down, { defaultRetry: RETRYING, retry: { jitter: "none" }, attemptNo });
			await worker.runOnce();
			delays.push(store.failed[0].retryDelayMs);
		}

		expect(delays).toEqual([1000, 2000, undefined]);
	});

	it.each([
		["an error without a category", new Error("socket hang up"), "UNKNOWN_ERROR", "unknown"],
		["a request that the remote system refused", failure("HTTP_404", "client_error", "Not found"), "HTTP_404", "client_error"],
	] as const)("does not retry %s: the policy does not name its category", async (_name, error, errorCode, errorCategory) => {
		const { store, worker } = setupFake(
			async () => {
				throw error;
			},
			{ defaultRetry: RETRYING },
		);
		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ ...LEASE, attemptNo: 1, errorCode, errorCategory, retryDelayMs: undefined });
	});

	it("follows what the node states over the policy of its kind (decision F5)", async () => {
		// One attempt by default. The node asks for two, and for a retry of an error without a category.
		const eager = setupFake(
			async () => {
				throw new Error("socket hang up");
			},
			{ retry: { maxAttempts: 2, retryOn: ["unknown"], jitter: "none", initialDelayMs: 250 } },
		);
		await eager.worker.runOnce();
		expect(eager.store.failed[0]).toMatchObject({ errorCategory: "unknown", retryDelayMs: 250 });

		// Three attempts by default. The node asks for one.
		const once = setupFake(down, { defaultRetry: RETRYING, retry: { maxAttempts: 1 } });
		await once.worker.runOnce();
		expect(once.store.failed[0]).toMatchObject({ errorCategory: "server_error", retryDelayMs: undefined });
	});

	it("fails the step for good, without executing it, when its stored retry policy is out of bounds", async () => {
		let executed = false;
		const { store, worker } = setupFake(
			async (_config, input) => {
				executed = true;
				return { type: "success", output: input, selectedPort: "default" };
			},
			{ retry: { maxAttempts: 99 } },
		);
		await worker.runOnce();

		expect(executed).toBe(false);
		expect(store.completed).toEqual([]);
		expect(store.failed[0]).toMatchObject({ errorCode: "WORKFLOW_INVALID", errorCategory: "configuration", retryDelayMs: undefined });
		expect(store.failed[0].error).toContain("maxAttempts");
	});

	it("removes credentials and control characters from the error it stores", async () => {
		const { store, worker } = setupFake(async () => {
			throw new Error("GET https://ada:hunter2@example.com failed\nAuthorization: Bearer abc.def");
		});
		await worker.runOnce();

		expect(store.failed[0].error).not.toMatch(/hunter2|abc\.def|\n/);
	});

	it("fails the step for good when the stored workflow is not a valid definition", async () => {
		const { store, worker } = setup({ definition: { nodes: "nope" }, node: 1 });
		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "WORKFLOW_INVALID", errorCategory: "configuration", retryDelayMs: undefined });
	});

	it("fails the step for good when its node is not in the workflow", async () => {
		const { store, worker } = setup({ node: 42 });
		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "WORKFLOW_INVALID", errorCategory: "configuration", retryDelayMs: undefined });
		expect(store.failed[0].error).toContain(id(42));
	});

	it("does not turn a storage error while the step's data is loaded into a failure of the step (decision F40)", async () => {
		const { store, worker } = setup({ node: 1 });
		store.errors.loadStepContext = new Error("connection terminated");

		await expect(worker.runOnce()).rejects.toThrow("connection terminated");
		// Nothing is stored. The lease runs out, and the worker that takes the job next closes this attempt as abandoned.
		expect(store.failed).toEqual([]);
		expect(store.completed).toEqual([]);
	});

	it("says in its log whether the step is tried again, and when", async () => {
		const retried = setupFake(down, { defaultRetry: RETRYING });
		await retried.worker.runOnce();
		expect(retried.workerLogs).toEqual([
			{
				level: "warn",
				message: "Step failed; it will be retried",
				workerId: "w1",
				stepExecutionId: "step-1",
				attempt: 1,
				errorCode: "HTTP_503",
				errorCategory: "server_error",
				error: "Service unavailable",
				retryAt: "2026-12-10T12:00:00.000Z",
			},
		]);

		const final = setupFake(down);
		await final.worker.runOnce();
		expect(final.workerLogs).toEqual([
			{ level: "error", message: "Step failed", workerId: "w1", stepExecutionId: "step-1", attempt: 1, errorCode: "HTTP_503", errorCategory: "server_error", error: "Service unavailable" },
		]);
	});

	it("logs the failure as final when the database does not schedule the retry it was asked for", async () => {
		const { store, worker, workerLogs } = setupFake(down, { defaultRetry: RETRYING });
		// The run would be over by then, or a cancel was requested in the meantime.
		store.retryAt = null;
		await worker.runOnce();

		expect(store.failed[0].retryDelayMs).toEqual(expect.any(Number));
		expect(workerLogs).toMatchObject([{ level: "error", message: "Step failed" }]);
	});
});

describe("WorkflowWorker — attempts lost with their worker (decision F18)", () => {
	it("does not count a lost attempt against the policy", async () => {
		// The third attempt in the trace, but the second that the policy has seen: one was lost.
		const third = setupFake(down, { defaultRetry: RETRYING, retry: { jitter: "none" }, attemptNo: 3, abandonedAttempts: 1 });
		await third.worker.runOnce();
		expect(third.store.failed[0]).toMatchObject({ attemptNo: 3, retryDelayMs: 2000 });

		const fourth = setupFake(down, { defaultRetry: RETRYING, retry: { jitter: "none" }, attemptNo: 4, abandonedAttempts: 1 });
		await fourth.worker.runOnce();
		expect(fourth.store.failed[0]).toMatchObject({ attemptNo: 4, retryDelayMs: undefined });
	});

	it("executes a step of a kind with one attempt again after its worker was lost", async () => {
		const seen: number[] = [];
		const { store, worker } = setupFake(
			async (_config, input, context) => {
				seen.push(context.attempt);
				return { type: "success", output: input, selectedPort: "default" };
			},
			{ attemptNo: 3, abandonedAttempts: 2 },
		);
		await worker.runOnce();

		expect(store.failed).toEqual([]);
		expect(store.completed).toHaveLength(1);
		// The node is told the number in the trace, lost attempts included.
		expect(seen).toEqual([3]);
	});

	it("does not execute a step whose worker was lost three times", async () => {
		let executed = false;
		const { store, worker } = setupFake(
			async (_config, input) => {
				executed = true;
				return { type: "success", output: input, selectedPort: "default" };
			},
			{ defaultRetry: RETRYING, attemptNo: 4, abandonedAttempts: 3 },
		);
		await worker.runOnce();

		expect(executed).toBe(false);
		// Refused before anything is read: the step's data may be what takes the worker down.
		expect(store.loaded).toBe(0);
		expect(store.completed).toEqual([]);
		expect(store.failed).toEqual([
			{ ...LEASE, attemptNo: 4, error: expect.stringContaining("3 times"), errorCode: "MAX_ATTEMPTS_EXCEEDED", errorCategory: "abandoned", retryDelayMs: undefined, runLifetimeMs: THIRTY_DAYS_MS },
		]);
	});

	it("honors a configured limit of lost attempts", async () => {
		const { store, worker } = setupFake(down, { attemptNo: 2, abandonedAttempts: 1, worker: { maxAbandonedAttempts: 1 } });
		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ attemptNo: 2, errorCode: "MAX_ATTEMPTS_EXCEEDED", errorCategory: "abandoned" });
	});
});

describe("WorkflowWorker — the life of a run (decision F19)", () => {
	it("tells the store how long a run may live: 30 days unless configured otherwise", async () => {
		const usual = setupFake(down, { defaultRetry: RETRYING });
		await usual.worker.runOnce();
		expect(usual.store.beganWith).toEqual([{ runLifetimeMs: THIRTY_DAYS_MS }]);
		expect(usual.store.failed[0].runLifetimeMs).toBe(THIRTY_DAYS_MS);

		const short = setupFake(down, { defaultRetry: RETRYING, worker: { runLifetimeMs: 60_000 } });
		await short.worker.runOnce();
		expect(short.store.beganWith).toEqual([{ runLifetimeMs: 60_000 }]);
		expect(short.store.failed[0].runLifetimeMs).toBe(60_000);
	});

	it("does not execute a step of a run that has outlived its life", async () => {
		let executed = false;
		const { store, worker } = setupFake(
			async (_config, input) => {
				executed = true;
				return { type: "success", output: input, selectedPort: "default" };
			},
			// Lost three times as well: the end of the run is the reason that is stored.
			{ defaultRetry: RETRYING, runExpired: true, attemptNo: 4, abandonedAttempts: 3 },
		);
		await worker.runOnce();

		expect(executed).toBe(false);
		expect(store.loaded).toBe(0);
		expect(store.completed).toEqual([]);
		expect(store.failed).toEqual([
			{ ...LEASE, attemptNo: 4, error: expect.any(String), errorCode: "RUN_LIFETIME_EXCEEDED", errorCategory: "expired", retryDelayMs: undefined, runLifetimeMs: THIRTY_DAYS_MS },
		]);
	});

});

describe("WorkflowWorker — other node results", () => {
	it("records a skipped node as skipped, along with everything downstream of it", async () => {
		const { store, worker } = setupFake(async () => ({ type: "skipped", reason: "nothing to do" }));
		await worker.runOnce();

		expect(store.completed).toEqual([{ ...LEASE, attemptNo: 1, status: "skipped", output: null, next: [], skippedNodeIds: [id(3)] }]);
	});

	it("fails a node that asks to wait, which is not supported yet", async () => {
		const { store, worker } = setupFake(async () => ({ type: "wait", resumeAt: new Date() }));
		await worker.runOnce();

		expect(store.completed).toEqual([]);
		expect(store.failed[0]).toMatchObject({ errorCode: "WAIT_UNSUPPORTED", errorCategory: "configuration", retryDelayMs: undefined });
	});
});

describe("WorkflowWorker — losing the job", () => {
	it("does nothing when the run finished before the step could start", async () => {
		let executed = false;
		const { store, worker } = setupFake(async (_config, input) => {
			executed = true;
			return { type: "success", output: input, selectedPort: "default" };
		});
		store.attempt = null;

		expect(await worker.runOnce()).toBe(true);
		expect(executed).toBe(false);
		expect(store.completed).toEqual([]);
		expect(store.failed).toEqual([]);
	});

	it.each(["beginAttempt", "completeStep"] as const)("drops the work when %s reports that another worker holds the job", async (method) => {
		const { store, worker, workerLogs } = setup({ node: 1, input: {} });
		store.errors[method] = new FencingError("job is held by w2");

		expect(await worker.runOnce()).toBe(true);
		expect(store.completed).toEqual([]);
		// Recording a failure would be wrong: the step now belongs to the other worker.
		expect(store.failed).toEqual([]);
		expect(workerLogs.some((entry) => entry.level === "warn" && entry.message.includes("no longer holds"))).toBe(true);
	});

	it("drops the work when recording a failure is refused for the same reason", async () => {
		const { store, worker } = setupFake(async () => {
			throw new Error("boom");
		});
		store.errors.failStep = new FencingError("job is held by w2");

		await expect(worker.runOnce()).resolves.toBe(true);
	});

	it("lets any other storage error surface, leaving the job to be reclaimed after its lease", async () => {
		const { store, worker } = setup({ node: 1, input: {} });
		store.errors.completeStep = new Error("connection terminated");

		await expect(worker.runOnce()).rejects.toThrow("connection terminated");
		expect(store.failed).toEqual([]);
	});
});

describe("WorkflowWorker — loop", () => {
	it("processes jobs until stopped and survives a storage error", async () => {
		const { store, worker, workerLogs } = setup({ node: 1, input: {}, worker: { pollIntervalMs: 5, errorBackoffMs: 5 } });
		store.queue = [job(), job(), job()];
		const claimJob = store.claimJob.bind(store);
		let calls = 0;
		store.claimJob = async () => {
			calls++;
			if (calls === 2) throw new Error("connection refused");
			return claimJob();
		};

		const loop = worker.start();
		while (store.completed.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
		await worker.stop();
		await loop;

		expect(store.completed).toHaveLength(3);
		expect(workerLogs.some((entry) => entry.level === "error" && String(entry.error).includes("connection refused"))).toBe(true);
	});

	it("waits for the step in flight before stop() returns", async () => {
		let release: () => void = () => {};
		let started: () => void = () => {};
		const running = new Promise<void>((resolve) => (started = resolve));
		const { store, worker } = setupFake(
			(_config, input) =>
				new Promise((resolve) => {
					started();
					release = () => resolve({ type: "success", output: input, selectedPort: "default" });
				}),
			{ worker: { pollIntervalMs: 5 } },
		);

		void worker.start();
		await running;

		let stopped = false;
		const stopping = worker.stop().then(() => (stopped = true));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(stopped).toBe(false);
		expect(store.completed).toEqual([]);

		release();
		await stopping;
		expect(store.completed).toHaveLength(1);
	});
});
