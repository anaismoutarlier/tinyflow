import { describe, it, expect } from "vitest";
import { FencingError, type CompleteStepParams, type FailStepParams, type Job, type Lease, type StepContext } from "@tinyflow/database";
import { NodeRegistry } from "@tinyflow/engine";
import { registerBuiltinNodes } from "@tinyflow/nodes";
import type { NodeDefinition, NodeExecutionContext, NodeLogRecord, WorkflowDefinition } from "@tinyflow/schemas";
import { fakeNode, id, workflow } from "./test-helpers.js";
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
	attempt: { attemptNo: number } | null = { attemptNo: 1 };
	/** An error to throw from the method of that name. */
	errors: Partial<Record<keyof WorkerStore, unknown>> = {};

	began: Lease[] = [];
	completed: CompleteStepParams[] = [];
	failed: FailStepParams[] = [];

	constructor(public context: StepContext) {}

	async claimJob(): Promise<Job | null> {
		if (this.errors.claimJob) throw this.errors.claimJob;
		return this.queue.shift() ?? null;
	}

	async beginAttempt(lease: Lease): Promise<{ attemptNo: number } | null> {
		if (this.errors.beginAttempt) throw this.errors.beginAttempt;
		this.began.push(lease);
		return this.attempt;
	}

	async loadStepContext(): Promise<StepContext> {
		if (this.errors.loadStepContext) throw this.errors.loadStepContext;
		return this.context;
	}

	async completeStep(params: CompleteStepParams): Promise<void> {
		if (this.errors.completeStep) throw this.errors.completeStep;
		this.completed.push(params);
	}

	async failStep(params: FailStepParams): Promise<void> {
		if (this.errors.failStep) throw this.errors.failStep;
		this.failed.push(params);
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

interface SetupOptions {
	definition?: unknown;
	/** Number of the node the claimed step belongs to. */
	node: number;
	input?: unknown;
	/** Outputs of steps that already succeeded, as [node number, output]. */
	outputs?: Array<[n: number, output: unknown]>;
	triggerPayload?: unknown;
	attemptNo?: number;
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
	store.attempt = { attemptNo: options.attemptNo ?? 1 };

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

/** A one-node-after-the-trigger workflow around a fake node. */
const fakeFlow: WorkflowDefinition = workflow(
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

function setupFake(execute: NodeDefinition["execute"], options: Partial<SetupOptions> = {}) {
	return setup({ definition: fakeFlow, node: 2, input: { n: 1 }, outputs: [[1, {}]], extraNodes: [fakeNode(execute)], ...options });
}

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
		expect(store.failed[0]).toMatchObject({ errorCode: "EXPR_MISSING_REFERENCE", retryAt: undefined });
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
		expect(store.failed[0]).toMatchObject({ errorCode: "UNKNOWN_ERROR" });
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
		expect(store.failed[0]).toMatchObject({ ...LEASE, attemptNo: 1, errorCode: "NODE_CONFIG_INVALID", retryAt: undefined });
		expect(store.failed[0].error).toContain("fields");
	});

	it("schedules a retry for an error it cannot classify", async () => {
		const { store, worker } = setupFake(
			async () => {
				throw new Error("socket hang up");
			},
			{ worker: { retryDelayMs: 5000 } },
		);
		const before = Date.now();
		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ ...LEASE, attemptNo: 1, errorCode: "UNKNOWN_ERROR", error: "socket hang up" });
		const retryIn = (store.failed[0].retryAt as Date).getTime() - before;
		expect(retryIn).toBeGreaterThanOrEqual(5000);
		expect(retryIn).toBeLessThan(6000);
	});

	it("stops retrying at the attempt limit", async () => {
		const failing: NodeDefinition["execute"] = async () => {
			throw new Error("still down");
		};

		const second = setupFake(failing, { attemptNo: 2 });
		await second.worker.runOnce();
		expect(second.store.failed[0].retryAt).toBeInstanceOf(Date);

		const third = setupFake(failing, { attemptNo: 3 });
		await third.worker.runOnce();
		expect(third.store.failed[0]).toMatchObject({ attemptNo: 3, errorCode: "UNKNOWN_ERROR", retryAt: undefined });
	});

	it("honors a configured attempt limit", async () => {
		const { store, worker } = setupFake(
			async () => {
				throw new Error("down");
			},
			{ attemptNo: 1, worker: { maxAttempts: 1 } },
		);
		await worker.runOnce();

		expect(store.failed[0].retryAt).toBeUndefined();
	});

	it("does not execute a step that has already used up its attempts by crashing workers", async () => {
		let executed = false;
		const { store, worker } = setupFake(
			async (_config, input) => {
				executed = true;
				return { type: "success", output: input, selectedPort: "default" };
			},
			{ attemptNo: 4 },
		);
		await worker.runOnce();

		expect(executed).toBe(false);
		expect(store.completed).toEqual([]);
		expect(store.failed[0]).toMatchObject({ attemptNo: 4, errorCode: "MAX_ATTEMPTS_EXCEEDED", retryAt: undefined });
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

		expect(store.failed[0]).toMatchObject({ errorCode: "WORKFLOW_INVALID", retryAt: undefined });
	});

	it("fails the step for good when its node is not in the workflow", async () => {
		const { store, worker } = setup({ node: 42 });
		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "WORKFLOW_INVALID", retryAt: undefined });
		expect(store.failed[0].error).toContain(id(42));
	});

	it("retries when the step's data cannot be loaded", async () => {
		const { store, worker } = setup({ node: 1 });
		store.errors.loadStepContext = new Error("connection terminated");
		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "UNKNOWN_ERROR" });
		expect(store.failed[0].retryAt).toBeInstanceOf(Date);
	});
});

describe("WorkflowWorker — other node results", () => {
	it("records a skipped node as skipped, along with everything downstream of it", async () => {
		const { store, worker } = setupFake(async () => ({ type: "skipped", reason: "nothing to do" }));
		await worker.runOnce();

		expect(store.completed).toEqual([{ ...LEASE, attemptNo: 1, status: "skipped", output: null, next: [], skippedNodeIds: [id(3)] }]);
	});

	it("fails a node that asks to wait, which Phase 1 does not support", async () => {
		const { store, worker } = setupFake(async () => ({ type: "wait", resumeAt: new Date() }));
		await worker.runOnce();

		expect(store.completed).toEqual([]);
		expect(store.failed[0]).toMatchObject({ errorCode: "WAIT_UNSUPPORTED", retryAt: undefined });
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
