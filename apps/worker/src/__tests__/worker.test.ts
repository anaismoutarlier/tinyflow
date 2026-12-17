import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import {
	FencingError,
	RunNotVisibleError,
	type BeginAttemptOptions,
	type BegunAttempt,
	type CompleteStepParams,
	type FailStepParams,
	type FailStepResult,
	type Job,
	type Lease,
	type ParkStepParams,
	type ParkStepResult,
	type RenewedLease,
	type RunCredential,
	type StepContext,
	type StepLogInput,
} from "@tinyflow/database";
import { readSealingKey, seal } from "@tinyflow/credentials";
import { generateKeyPair, readOpeningKey, type OpeningKey } from "@tinyflow/credentials/open";
import { NodeRegistry, REDACTED } from "@tinyflow/engine";
import { createHttpRequestNode, registerBuiltinNodes } from "@tinyflow/nodes";
import { json, startHttpsTestServer, type HttpsTestServer } from "./https-test-server.js";
import type { NodeDefinition, NodeExecutionContext, NodeLogRecord, NodeResult, RetryPolicy, WorkflowDefinition, WorkflowNode } from "@tinyflow/schemas";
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
	attempt: BegunAttempt | null = { attemptNo: 1, abandonedAttempts: 0, attemptsBeforeRetry: 0, runExpired: false, resume: null };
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
	/** The steps that were parked for a wait. */
	parked: ParkStepParams[] = [];
	/** What `parkStep` answers. */
	parking: ParkStepResult = { status: "waiting", resumeAt: new Date("2026-12-10T12:05:00.000Z") };

	/** What `renewLease` answers. Null: the worker no longer holds the job. */
	renewal: RenewedLease | null = { cancelRequested: false };
	/** The renewals that were answered. */
	renewed: Array<{ lease: Lease; leaseSeconds: number }> = [];
	/** How often a renewal was asked for, the ones that failed included. */
	renewals = 0;

	/** The batches that were written to the log of the step. */
	logged: Array<{ stepExecutionId: string; attemptNo: number; records: StepLogInput[] }> = [];
	/** How often a batch was to be written, the ones that failed included. */
	logWrites = 0;

	/** The credentials of the owner of the run, as the function of migration 013 would answer them. */
	credentials: RunCredential[] = [];
	/** What was asked of `credentialForRun`, in order. */
	credentialAsks: Array<{ runId: string; name: string }> = [];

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

	async parkStep(params: ParkStepParams): Promise<ParkStepResult> {
		if (this.errors.parkStep) throw this.errors.parkStep;
		this.parked.push(params);
		return this.parking;
	}

	async renewLease(lease: Lease, leaseSeconds: number): Promise<RenewedLease | null> {
		this.renewals++;
		if (this.errors.renewLease) throw this.errors.renewLease;
		this.renewed.push({ lease, leaseSeconds });
		return this.renewal;
	}

	async appendStepLogs(stepExecutionId: string, attemptNo: number, records: StepLogInput[]): Promise<void> {
		this.logWrites++;
		if (this.errors.appendStepLogs) throw this.errors.appendStepLogs;
		this.logged.push({ stepExecutionId, attemptNo, records });
	}

	async credentialForRun(runId: string, name: string): Promise<RunCredential | null> {
		this.credentialAsks.push({ runId, name });
		if (this.errors.credentialForRun) throw this.errors.credentialForRun;
		return this.credentials.find((credential) => credential.name === name) ?? null;
	}
}

const job = (n = 1): Job => ({
	id: `job-${n}`,
	step_execution_id: `step-${n}`,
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
	/** The attempt number the latest retry of the step started after (decision F55). */
	attemptsBeforeRetry?: number;
	/** The run has outlived its life. */
	runExpired?: boolean;
	/** The step waited, and its time has come: the output it had when it asked to wait. */
	resume?: { output: unknown };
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
	store.attempt = { attemptNo: options.attemptNo ?? 1, abandonedAttempts: options.abandonedAttempts ?? 0, attemptsBeforeRetry: options.attemptsBeforeRetry ?? 0, runExpired: options.runExpired ?? false, resume: options.resume ?? null };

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A node that runs until the test lets it answer. One that heeds its signal
 * also ends, with an error of its own, when it is told to stop.
 */
function hanging(options: { heedsSignal?: boolean } = {}) {
	const heedsSignal = options.heedsSignal ?? true;
	/** The signal of each execution, in the order they began. */
	const signals: AbortSignal[] = [];
	const releases: Array<() => void> = [];
	const waiters: Array<{ count: number; resolve: () => void }> = [];

	const execute: NodeDefinition["execute"] = (_config, input, context) =>
		new Promise((resolve, reject) => {
			signals.push(context.signal);
			releases.push(() => resolve({ type: "success", output: input, selectedPort: "default" }));
			if (heedsSignal) context.signal.addEventListener("abort", () => reject(new Error("the node was told to stop")));
			for (const waiter of waiters) if (waiter.count <= signals.length) waiter.resolve();
		});

	return {
		execute,
		signals,
		/** Resolves once the node has been started that many times in all. No timer is involved. */
		started: (count = 1) =>
			new Promise<void>((resolve) => {
				if (signals.length >= count) resolve();
				else waiters.push({ count, resolve });
			}),
		/** Lets the execution that began first, of those that have not answered, answer. */
		releaseOne: () => releases.shift()?.(),
		/** Lets every execution answer. */
		release: () => releases.splice(0).forEach((release) => release()),
	};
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
});

describe("WorkflowWorker — keeping the lease (decision F20)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const nothingRecorded = (store: FakeStore) => {
		expect(store.completed).toEqual([]);
		expect(store.failed).toEqual([]);
	};

	it("renews the lease every third of it while the node runs, and stores the one result", async () => {
		const node = hanging();
		const { store, worker } = setupFake(node.execute);
		const running = worker.runOnce();
		await node.started();

		await vi.advanceTimersByTimeAsync(9_999);
		expect(store.renewed).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(store.renewed).toEqual([{ lease: LEASE, leaseSeconds: 30 }]);

		// Three lengths of the lease: nine renewals, and the node was never told to stop.
		await vi.advanceTimersByTimeAsync(80_000);
		expect(store.renewed).toHaveLength(9);
		for (const renewal of store.renewed) expect(renewal).toEqual({ lease: LEASE, leaseSeconds: 30 });
		expect(node.signals).toHaveLength(1);
		expect(node.signals[0].aborted).toBe(false);

		node.release();
		expect(await running).toBe(true);
		expect(store.completed).toHaveLength(1);
		expect(store.failed).toEqual([]);

		// The step is recorded: its lease is nobody's to renew.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(store.renewed).toHaveLength(9);
	});

	it("renews by the length of the lease it was configured with", async () => {
		const node = hanging();
		const { store, worker } = setupFake(node.execute, { worker: { leaseSeconds: 6 } });
		const running = worker.runOnce();
		await node.started();

		await vi.advanceTimersByTimeAsync(4_000);
		expect(store.renewed).toEqual([
			{ lease: LEASE, leaseSeconds: 6 },
			{ lease: LEASE, leaseSeconds: 6 },
		]);

		node.release();
		await running;
	});

	it("does not renew for a step that ends before a third of its lease", async () => {
		const { store, worker } = setup({ node: 1, input: {} });
		await worker.runOnce();
		await vi.advanceTimersByTimeAsync(60_000);

		expect(store.completed).toHaveLength(1);
		expect(store.renewals).toBe(0);
	});

	it("lets the job go when the renewal finds the lease lost: the node is told to stop and nothing is recorded", async () => {
		const node = hanging();
		const { store, worker, workerLogs } = setupFake(node.execute);
		store.renewal = null;
		const running = worker.runOnce();
		await node.started();

		await vi.advanceTimersByTimeAsync(10_000);

		expect(node.signals[0].aborted).toBe(true);
		expect(await running).toBe(true);
		// Not even a failure: the step is another worker's now.
		nothingRecorded(store);
		expect(workerLogs).toMatchObject([{ level: "warn", message: expect.stringContaining("no longer holds"), jobId: "job-1", stepExecutionId: "step-1" }]);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(store.renewals).toBe(1);
	});

	it("drops the late result of a node that ignores its signal after the lease was lost", async () => {
		const node = hanging({ heedsSignal: false });
		const { store, worker } = setupFake(node.execute);
		store.renewal = null;
		const running = worker.runOnce();
		await node.started();
		await vi.advanceTimersByTimeAsync(10_000);

		// The worker does not wait for the node.
		expect(await running).toBe(true);

		node.release();
		await vi.advanceTimersByTimeAsync(60_000);
		nothingRecorded(store);
	});

	it("stops the node when the renewal says that a cancel was requested, and records that for the step", async () => {
		const node = hanging();
		// A policy that would try again: a cancel is not an error to retry.
		const { store, worker, workerLogs } = setupFake(node.execute, { defaultRetry: RETRYING });
		store.renewal = { cancelRequested: true };
		const running = worker.runOnce();
		await node.started();

		await vi.advanceTimersByTimeAsync(9_999);
		expect(node.signals[0].aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect(node.signals[0].aborted).toBe(true);
		expect(await running).toBe(true);
		expect(store.completed).toEqual([]);
		// What is stored is why the node was stopped, not what the node made of it.
		expect(store.failed).toEqual([
			{ ...LEASE, attemptNo: 1, error: expect.stringMatching(/cancel/i), errorCode: "ATTEMPT_CANCELED", errorCategory: "canceled", retryDelayMs: undefined, runLifetimeMs: THIRTY_DAYS_MS },
		]);
		expect(store.failed[0].error).not.toContain("told to stop");
		// A cancel that went as asked is no error of the worker.
		expect(workerLogs).toMatchObject([{ level: "info", message: expect.stringMatching(/cancel/i), stepExecutionId: "step-1", errorCode: "ATTEMPT_CANCELED" }]);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(store.renewals).toBe(1);
	});

	it("records the cancel for a node that ignores its signal, and drops what the node answers later", async () => {
		const node = hanging({ heedsSignal: false });
		const { store, worker } = setupFake(node.execute);
		store.renewal = { cancelRequested: true };
		const running = worker.runOnce();
		await node.started();
		await vi.advanceTimersByTimeAsync(10_000);

		expect(await running).toBe(true);
		expect(store.failed).toMatchObject([{ errorCode: "ATTEMPT_CANCELED", errorCategory: "canceled" }]);

		node.release();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(store.completed).toEqual([]);
		expect(store.failed).toHaveLength(1);
	});

	describe("the longest time of an attempt", () => {
		it("cuts off a node that ignores its signal, as a timeout", async () => {
			const node = hanging({ heedsSignal: false });
			const { store, worker } = setupFake(node.execute, { worker: { attemptTimeoutMs: 60_000 } });
			const running = worker.runOnce();
			await node.started();

			await vi.advanceTimersByTimeAsync(59_999);
			expect(node.signals[0].aborted).toBe(false);
			expect(store.failed).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);

			expect(node.signals[0].aborted).toBe(true);
			expect(await running).toBe(true);
			expect(store.failed).toEqual([
				{ ...LEASE, attemptNo: 1, error: expect.stringContaining("60 seconds"), errorCode: "ATTEMPT_TIMEOUT", errorCategory: "timeout", retryDelayMs: undefined, runLifetimeMs: THIRTY_DAYS_MS },
			]);

			// The lease was kept up to then, and is not after.
			const asked = store.renewals;
			expect(asked).toBeGreaterThanOrEqual(5);

			// The node answers at last. Nobody listens.
			node.release();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(store.completed).toEqual([]);
			expect(store.failed).toHaveLength(1);
			expect(store.renewals).toBe(asked);
		});

		it("is five minutes unless configured otherwise", async () => {
			const node = hanging();
			const { store, worker } = setupFake(node.execute);
			const running = worker.runOnce();
			await node.started();

			await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
			expect(store.failed).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);

			expect(await running).toBe(true);
			expect(store.failed).toMatchObject([{ errorCode: "ATTEMPT_TIMEOUT", errorCategory: "timeout", error: expect.stringContaining("300 seconds") }]);
		});

		it("is tried again when the policy of the node retries a timeout", async () => {
			const node = hanging();
			const { store, worker } = setupFake(node.execute, { defaultRetry: RETRYING, worker: { attemptTimeoutMs: 60_000, random: () => 0.5 } });
			const running = worker.runOnce();
			await node.started();
			await vi.advanceTimersByTimeAsync(60_000);

			expect(await running).toBe(true);
			expect(store.failed).toMatchObject([{ errorCode: "ATTEMPT_TIMEOUT", errorCategory: "timeout", retryDelayMs: 500 }]);
		});

		it("does not count against a node that answers in time", async () => {
			const node = hanging();
			const { store, worker } = setupFake(node.execute, { worker: { attemptTimeoutMs: 60_000 } });
			const running = worker.runOnce();
			await node.started();
			await vi.advanceTimersByTimeAsync(59_999);

			node.release();
			expect(await running).toBe(true);
			await vi.advanceTimersByTimeAsync(60_000);

			expect(store.completed).toHaveLength(1);
			expect(store.failed).toEqual([]);
			expect(node.signals[0].aborted).toBe(false);
		});
	});

	describe("a database that cannot be reached", () => {
		it("tries the renewal again until the lease ends on its own clock, then tells the node to stop and records nothing", async () => {
			const node = hanging();
			const { store, worker, workerLogs } = setupFake(node.execute);
			store.errors.renewLease = new Error("connection refused");
			const running = worker.runOnce();
			await node.started();

			await vi.advanceTimersByTimeAsync(29_999);
			expect(node.signals[0].aborted).toBe(false);
			// The first at ten seconds, then one for every second of the pause after a storage error.
			expect(store.renewals).toBe(20);
			expect(workerLogs).toHaveLength(20);
			for (const entry of workerLogs) expect(entry).toMatchObject({ level: "warn", jobId: "job-1", error: expect.stringContaining("connection refused") });

			await vi.advanceTimersByTimeAsync(1);
			expect(node.signals[0].aborted).toBe(true);
			expect(await running).toBe(true);
			// Whether another worker has the step by now is not known: nothing is written for it.
			nothingRecorded(store);
			expect(workerLogs[workerLogs.length - 1]).toMatchObject({ level: "warn", message: expect.stringContaining("lease ended"), jobId: "job-1" });

			const asked = store.renewals;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(store.renewals).toBe(asked);
		});

		it("carries on when the database is back before the lease ends", async () => {
			const node = hanging();
			const { store, worker } = setupFake(node.execute);
			store.errors.renewLease = new Error("connection refused");
			const running = worker.runOnce();
			await node.started();

			await vi.advanceTimersByTimeAsync(15_000);
			expect(store.renewed).toEqual([]);
			store.errors.renewLease = undefined;

			// A minute in all: twice the lease it was claimed with.
			await vi.advanceTimersByTimeAsync(45_000);
			expect(node.signals[0].aborted).toBe(false);
			expect(store.renewed.length).toBeGreaterThanOrEqual(4);

			node.release();
			expect(await running).toBe(true);
			expect(store.completed).toHaveLength(1);
		});

		it("does not wait for a renewal that never answers: the lease ends all the same, and one renewal is under way at a time", async () => {
			const node = hanging();
			const { store, worker } = setupFake(node.execute);
			let asked = 0;
			store.renewLease = () => {
				asked++;
				return new Promise(() => {});
			};
			const running = worker.runOnce();
			await node.started();

			await vi.advanceTimersByTimeAsync(29_999);
			expect(node.signals[0].aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);

			expect(node.signals[0].aborted).toBe(true);
			expect(await running).toBe(true);
			nothingRecorded(store);
			expect(asked).toBe(1);
		});

		it("counts the lease from when a renewal was sent, not from when it was answered", async () => {
			const node = hanging();
			const { store, worker } = setupFake(node.execute);
			// The first renewal is answered after eight seconds; the ones after it are not answered at all.
			let asked = 0;
			store.renewLease = () => {
				asked++;
				if (asked > 1) return new Promise(() => {});
				return new Promise((resolve) => setTimeout(() => resolve({ cancelRequested: false }), 8_000));
			};
			const running = worker.runOnce();
			await node.started();

			// Sent at 10 s: the database counted its 30 s from then at the latest.
			await vi.advanceTimersByTimeAsync(39_999);
			expect(node.signals[0].aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(node.signals[0].aborted).toBe(true);

			await running;
			nothingRecorded(store);
		});
	});

	it("renews the lease of each job it holds", async () => {
		const node = hanging();
		const { store, worker } = setupFake(node.execute, { worker: { pollIntervalMs: 5 } });
		store.queue = [job(1), job(2)];
		const loop = worker.start();
		await node.started(2);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(store.renewed.map((renewal) => renewal.lease.jobId).sort()).toEqual(["job-1", "job-2"]);
		expect(store.renewed.map((renewal) => renewal.lease.stepExecutionId).sort()).toEqual(["step-1", "step-2"]);

		node.release();
		await worker.stop();
		await loop;
		expect(store.completed.map((result) => result.jobId).sort()).toEqual(["job-1", "job-2"]);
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

	describe("when the error says how long the other side asked to wait (decision F46)", () => {
		const busy = (retryAfterMs: unknown) => async () => {
			throw Object.assign(failure("HTTP_ERROR_STATUS", "rate_limited", "POST api.example.com answered 429"), { retryAfterMs });
		};
		const delayOf = async (retryAfterMs: unknown, options: Parameters<typeof setupFake>[1] = {}): Promise<number | undefined> => {
			const { store, worker } = setupFake(busy(retryAfterMs), { defaultRetry: RETRYING, worker: { random: () => 0.5 }, ...options });
			await worker.runOnce();
			expect(store.failed).toHaveLength(1);
			return store.failed[0].retryDelayMs;
		};

		it("waits that long when it is longer than the backoff, and the backoff when it is not", async () => {
			// The backoff: half of the first delay of one second.
			expect(await delayOf(30_000)).toBe(30_000);
			expect(await delayOf(200)).toBe(500);
			expect(await delayOf(0)).toBe(500);
		});

		it("waits one hour at most", async () => {
			expect(await delayOf(3_600_000)).toBe(3_600_000);
			expect(await delayOf(86_400_000)).toBe(3_600_000);
		});

		it("never retries for it: the policy decides that", async () => {
			// A kind without a policy, the last attempt of the policy, and a policy that does not name the category.
			const { store, worker } = setupFake(busy(30_000));
			await worker.runOnce();
			expect(store.failed[0]).toMatchObject({ errorCategory: "rate_limited", retryDelayMs: undefined });

			expect(await delayOf(30_000, { attemptNo: 3 })).toBeUndefined();
			expect(await delayOf(30_000, { retry: { retryOn: ["server_error"] } })).toBeUndefined();
		});

		it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, "30000", null])("takes no notice of %s", async (retryAfterMs) => {
			expect(await delayOf(retryAfterMs)).toBe(500);
		});

		it("records nothing but the delay: the attempt has the code, the category, and the message of the error", async () => {
			const { store, worker } = setupFake(busy(30_000), { defaultRetry: RETRYING, worker: { random: () => 0.5 } });
			await worker.runOnce();

			expect(store.failed).toEqual([
				{
					...LEASE,
					attemptNo: 1,
					error: "POST api.example.com answered 429",
					errorCode: "HTTP_ERROR_STATUS",
					errorCategory: "rate_limited",
					retryDelayMs: 30_000,
					runLifetimeMs: THIRTY_DAYS_MS,
				},
			]);
		});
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
});

describe("WorkflowWorker — a step that waits (decision F21)", () => {
	const FIVE_MINUTES_MS = 5 * 60 * 1000;

	/** A node that asks to wait five minutes and hands its input on. */
	const delaying: NodeDefinition["execute"] = async (_config, input) => ({ type: "wait", output: input, delayMs: FIVE_MINUTES_MS });

	// start -> pause -> done
	const delayFlow = (config: Record<string, unknown>) =>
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

	describe("when its node asks to wait", () => {
		it("parks the step with its output and the delay, and records neither a result nor a failure", async () => {
			const { store, worker } = setupFake(delaying);

			expect(await worker.runOnce()).toBe(true);

			expect(store.parked).toEqual([{ ...LEASE, attemptNo: 1, output: { n: 1 }, delayMs: FIVE_MINUTES_MS, runLifetimeMs: THIRTY_DAYS_MS }]);
			// A delay and never a time: the time is the database's to compute.
			expect(store.parked[0]).not.toHaveProperty("resumeAt");
			expect(store.completed).toEqual([]);
			expect(store.failed).toEqual([]);
		});

		it("parks the step until a time when the node names one", async () => {
			const until = new Date("2026-12-24T18:00:00.000Z");
			const { store, worker } = setupFake(async () => ({ type: "wait", output: null, resumeAt: until }));
			await worker.runOnce();

			expect(store.parked).toEqual([{ ...LEASE, attemptNo: 1, output: null, resumeAt: until, runLifetimeMs: THIRTY_DAYS_MS }]);
			expect(store.parked[0]).not.toHaveProperty("delayMs");
		});

		it("tells the store the life it was configured to give a run", async () => {
			const { store, worker } = setupFake(delaying, { worker: { runLifetimeMs: 60_000 } });
			await worker.runOnce();

			expect(store.parked[0].runLifetimeMs).toBe(60_000);
		});

		it("parks a step of the Delay node, with the node's input as its output", async () => {
			const duration = setup({ definition: delayFlow({ duration: { amount: 5, unit: "minutes" } }), node: 2, input: { order: 7 }, outputs: [[1, { order: 7 }]] });
			await duration.worker.runOnce();
			expect(duration.store.parked).toEqual([{ ...LEASE, attemptNo: 1, output: { order: 7 }, delayMs: FIVE_MINUTES_MS, runLifetimeMs: THIRTY_DAYS_MS }]);

			const until = setup({ definition: delayFlow({ until: "{{ nodes.start.output.sendAt }}" }), node: 2, input: {}, outputs: [[1, { sendAt: "2026-12-24T19:00:00+01:00" }]] });
			await until.worker.runOnce();
			expect(until.store.parked).toEqual([{ ...LEASE, attemptNo: 1, output: {}, resumeAt: new Date("2026-12-24T18:00:00.000Z"), runLifetimeMs: THIRTY_DAYS_MS }]);
		});

		it("fails a step of the Delay node whose time is no time, for good", async () => {
			const { store, worker } = setup({ definition: delayFlow({ until: "{{ input.sendAt }}" }), node: 2, input: { sendAt: "tomorrow" }, outputs: [[1, {}]] });
			await worker.runOnce();

			expect(store.parked).toEqual([]);
			expect(store.failed[0]).toMatchObject({ errorCode: "NODE_INPUT_INVALID", errorCategory: "validation", retryDelayMs: undefined });
		});

		it("says nothing in its log about a step that waits", async () => {
			const { worker, workerLogs } = setupFake(delaying);
			await worker.runOnce();

			expect(workerLogs).toEqual([]);
		});

		it("logs the step as failed when the wait would end after the life of the run: the database has recorded it", async () => {
			const { store, worker, workerLogs } = setupFake(delaying);
			store.parking = { status: "expired" };
			await worker.runOnce();

			expect(store.parked).toHaveLength(1);
			// Nothing more to write: the step and the run failed in the transaction that refused the wait.
			expect(store.failed).toEqual([]);
			expect(store.completed).toEqual([]);
			expect(workerLogs).toEqual([
				{ level: "error", message: "Step failed", workerId: "w1", stepExecutionId: "step-1", attempt: 1, errorCode: "RUN_LIFETIME_EXCEEDED", errorCategory: "expired", error: expect.stringContaining("lifetime") },
			]);
		});

		it("writes and logs nothing more when the run was over or canceled in the meantime", async () => {
			const { store, worker, workerLogs } = setupFake(delaying);
			store.parking = { status: "closed" };
			await worker.runOnce();

			expect(store.parked).toHaveLength(1);
			expect(store.failed).toEqual([]);
			expect(store.completed).toEqual([]);
			expect(workerLogs).toEqual([]);
		});

		it("drops the work when parking is refused because another worker holds the job", async () => {
			const { store, worker, workerLogs } = setupFake(delaying);
			store.errors.parkStep = new FencingError("job is held by w2");

			expect(await worker.runOnce()).toBe(true);
			expect(store.failed).toEqual([]);
			expect(workerLogs.some((entry) => entry.level === "warn" && entry.message.includes("no longer holds"))).toBe(true);
		});

		it("lets any other storage error of parking surface: the wait is not turned into a failure of the step", async () => {
			const { store, worker } = setupFake(delaying, { defaultRetry: RETRYING });
			store.errors.parkStep = new Error("connection terminated");

			await expect(worker.runOnce()).rejects.toThrow("connection terminated");
			expect(store.failed).toEqual([]);
		});

		it("does not take a run that cannot be read for a lost lease (decision F20)", async () => {
			const { store, worker, workerLogs } = setupFake(delaying);
			store.errors.parkStep = new RunNotVisibleError(LEASE);

			await expect(worker.runOnce()).rejects.toMatchObject({ code: "RUN_NOT_VISIBLE" });
			expect(store.failed).toEqual([]);
			expect(workerLogs.some((entry) => entry.message.includes("no longer holds"))).toBe(false);
		});
	});

	describe("when its time has come", () => {
		/** A node that must not be executed: the test fails if it is. */
		const executions: unknown[] = [];
		const counting: NodeDefinition["execute"] = async (_config, input) => {
			executions.push(input);
			return { type: "success", output: "from a second execution", selectedPort: "default" };
		};

		beforeEach(() => {
			executions.length = 0;
		});

		it("finishes the step with the output it had, and schedules what follows, without executing the node", async () => {
			const { store, worker } = setupFake(counting, { resume: { output: { kept: true } } });

			expect(await worker.runOnce()).toBe(true);

			expect(executions).toEqual([]);
			expect(store.completed).toEqual([{ ...LEASE, attemptNo: 1, output: { kept: true }, next: [{ nodeId: id(3), input: { kept: true } }], skippedNodeIds: [] }]);
			expect(store.parked).toEqual([]);
			expect(store.failed).toEqual([]);
		});

		it("finishes a step of the Delay node", async () => {
			const { store, worker, workerLogs } = setup({ definition: delayFlow({ duration: { amount: 5, unit: "minutes" } }), node: 2, input: { order: 7 }, outputs: [[1, { order: 7 }]], resume: { output: { order: 7 } } });
			await worker.runOnce();

			expect(store.completed).toEqual([{ ...LEASE, attemptNo: 1, output: { order: 7 }, next: [{ nodeId: id(3), input: { order: 7 } }], skippedNodeIds: [] }]);
			expect(store.parked).toEqual([]);
			expect(workerLogs).toEqual([]);
		});

		it("finishes a step that nothing follows", async () => {
			const definition = workflow(
				[
					{ n: 1, kind: "manualTrigger" },
					{ n: 2, kind: "delay", config: { duration: { amount: 1, unit: "seconds" } } },
				],
				[[1, "default", 2]],
			);
			const { store, worker } = setup({ definition, node: 2, input: {}, outputs: [[1, {}]], resume: { output: {} } });
			await worker.runOnce();

			expect(store.completed).toEqual([{ ...LEASE, attemptNo: 1, output: {}, next: [], skippedNodeIds: [] }]);
		});

		it("keeps the number of the attempt that asked to wait: waking up is not an attempt", async () => {
			const { store, worker } = setupFake(counting, { attemptNo: 2, abandonedAttempts: 1, resume: { output: 5 } });
			await worker.runOnce();

			expect(store.completed[0]).toMatchObject({ attemptNo: 2, output: 5 });
		});

		it("does not hold the attempts that were lost before the wait against the step", async () => {
			const { store, worker } = setupFake(counting, { attemptNo: 3, abandonedAttempts: 2, resume: { output: 5 }, worker: { maxAbandonedAttempts: 1 } });
			await worker.runOnce();

			expect(store.failed).toEqual([]);
			expect(store.completed).toHaveLength(1);
		});

		it("does not renew the lease: there is no node to wait for", async () => {
			const { store, worker } = setupFake(counting, { resume: { output: 5 } });
			await worker.runOnce();

			expect(store.renewals).toBe(0);
		});

		it("fails the step for good when its node is no longer in the workflow", async () => {
			const { store, worker, workerLogs } = setupFake(counting, { node: 42, defaultRetry: RETRYING, resume: { output: 5 } });
			await worker.runOnce();

			expect(store.completed).toEqual([]);
			// On the attempt that asked to wait, and never retried: nothing was executed that could go better next time.
			expect(store.failed).toEqual([
				{ ...LEASE, attemptNo: 1, error: expect.stringContaining(id(42)), errorCode: "WORKFLOW_INVALID", errorCategory: "configuration", retryDelayMs: undefined, runLifetimeMs: THIRTY_DAYS_MS },
			]);
			expect(workerLogs).toMatchObject([{ level: "error", message: "Step failed", errorCode: "WORKFLOW_INVALID" }]);
		});

		it("fails the step for good when the kind of its node is not registered any more", async () => {
			// A kind that the workflow schema knows and that no built-in node has. (The database does not read edges.)
			const definition = workflow(
				[
					{ n: 1, kind: "manualTrigger" },
					{ n: 2, kind: "scheduleTrigger" },
				],
				[[1, "default", 2]],
			);
			const { store, worker } = setup({ definition, node: 2, input: {}, outputs: [[1, {}]], resume: { output: 5 } });
			await worker.runOnce();

			expect(store.completed).toEqual([]);
			expect(store.failed[0]).toMatchObject({ errorCategory: "configuration", retryDelayMs: undefined });
			expect(store.failed[0].error).toContain("scheduleTrigger");
		});

		it("fails the step for good when the stored workflow is not a valid definition", async () => {
			const { store, worker } = setup({ definition: { nodes: "nope" }, node: 2, resume: { output: 5 } });
			await worker.runOnce();

			expect(store.failed[0]).toMatchObject({ errorCode: "WORKFLOW_INVALID", errorCategory: "configuration", retryDelayMs: undefined });
		});

		it("does not turn a storage error while the step's data is loaded into a failure of the step (decision F40)", async () => {
			const { store, worker } = setupFake(counting, { resume: { output: 5 } });
			store.errors.loadStepContext = new Error("connection terminated");

			await expect(worker.runOnce()).rejects.toThrow("connection terminated");
			expect(store.failed).toEqual([]);
			expect(store.completed).toEqual([]);
		});

		it("drops the work when another worker holds the job by the time the step is finished", async () => {
			const { store, worker, workerLogs } = setupFake(counting, { resume: { output: 5 } });
			store.errors.completeStep = new FencingError("job is held by w2");

			expect(await worker.runOnce()).toBe(true);
			expect(store.failed).toEqual([]);
			expect(workerLogs.some((entry) => entry.level === "warn" && entry.message.includes("no longer holds"))).toBe(true);
		});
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

	it.each(["beginAttempt", "completeStep"] as const)("does not take a run that cannot be read for a lost lease (%s, decision F20)", async (method) => {
		const { store, worker, workerLogs } = setup({ node: 1, input: {} });
		store.errors[method] = new RunNotVisibleError(LEASE);

		await expect(worker.runOnce()).rejects.toMatchObject({ code: "RUN_NOT_VISIBLE" });
		expect(store.completed).toEqual([]);
		expect(store.failed).toEqual([]);
		expect(workerLogs.some((entry) => entry.message.includes("no longer holds"))).toBe(false);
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

	it("logs a storage error of a job as an error, with its code and its job, and goes on with the next job", async () => {
		const { store, worker, workerLogs } = setup({ node: 1, input: {}, worker: { pollIntervalMs: 5, errorBackoffMs: 5 } });
		store.queue = [job(1), job(2)];
		const completeStep = store.completeStep.bind(store);
		store.completeStep = async (params) => {
			if (params.jobId === "job-1") throw new RunNotVisibleError(LEASE);
			return completeStep(params);
		};

		const loop = worker.start();
		while (store.completed.length < 1) await sleep(5);
		await worker.stop();
		await loop;

		// The message of RUN_NOT_VISIBLE names the policies to look at.
		expect(workerLogs).toContainEqual(
			expect.objectContaining({ level: "error", errorCode: "RUN_NOT_VISIBLE", jobId: "job-1", stepExecutionId: "step-1", error: expect.stringContaining("worker_all_rows") }),
		);
		expect(store.completed.map((result) => result.jobId)).toEqual(["job-2"]);
		expect(store.failed).toEqual([]);
	});

	it("pauses after a storage error of a job before it claims again", async () => {
		const { store, worker } = setup({ node: 1, input: {}, worker: { pollIntervalMs: 5, errorBackoffMs: 80, concurrency: 1 } });
		store.queue = [job(1), job(2)];
		const completeStep = store.completeStep.bind(store);
		let failedAt = 0;
		let nextAt = 0;
		store.completeStep = async (params) => {
			if (params.jobId === "job-1") {
				failedAt = Date.now();
				throw new Error("connection terminated");
			}
			nextAt = Date.now();
			return completeStep(params);
		};

		const loop = worker.start();
		while (store.completed.length < 1) await sleep(5);
		await worker.stop();
		await loop;

		expect(nextAt - failedAt).toBeGreaterThanOrEqual(70);
	});
});

describe("WorkflowWorker — several jobs in hand (decision F11)", () => {
	const SIX = [1, 2, 3, 4, 5, 6];

	it("holds five jobs at a time unless configured otherwise, and takes the sixth when one of them ends", async () => {
		const node = hanging();
		const { store, worker } = setupFake(node.execute, { worker: { pollIntervalMs: 5 } });
		store.queue = SIX.map((n) => job(n));

		const loop = worker.start();
		await node.started(5);
		// Time enough for many more claims, if the worker made them.
		await sleep(40);
		expect(node.signals).toHaveLength(5);
		expect(store.queue.map((queued) => queued.id)).toEqual(["job-6"]);
		expect(store.completed).toEqual([]);

		node.releaseOne();
		await node.started(6);
		expect(store.queue).toEqual([]);
		expect(store.completed.map((result) => result.jobId)).toEqual(["job-1"]);

		node.release();
		await worker.stop();
		await loop;
		expect(store.completed.map((result) => result.jobId).sort()).toEqual(SIX.map((n) => `job-${n}`));
		expect(store.failed).toEqual([]);
	});

	it("honors a configured number of jobs", async () => {
		const node = hanging();
		const { store, worker } = setupFake(node.execute, { worker: { pollIntervalMs: 5, concurrency: 2 } });
		store.queue = SIX.map((n) => job(n));

		const loop = worker.start();
		await node.started(2);
		await sleep(40);
		expect(node.signals).toHaveLength(2);
		expect(store.queue).toHaveLength(4);

		node.release();
		await node.started(4);
		node.release();
		await node.started(6);
		node.release();
		await worker.stop();
		await loop;
		expect(store.completed).toHaveLength(6);
	});

	it("works on one job at a time when told to", async () => {
		let running = 0;
		let most = 0;
		const { store, worker } = setupFake(
			async (_config, input) => {
				most = Math.max(most, ++running);
				await sleep(10);
				running--;
				return { type: "success", output: input, selectedPort: "default" };
			},
			{ worker: { pollIntervalMs: 5, concurrency: 1 } },
		);
		store.queue = [job(1), job(2), job(3)];

		const loop = worker.start();
		while (store.completed.length < 3) await sleep(5);
		await worker.stop();
		await loop;

		expect(most).toBe(1);
	});

	it("takes the next job as soon as one ends, without waiting for the next poll", async () => {
		const node = hanging();
		const { store, worker } = setupFake(node.execute, { worker: { pollIntervalMs: 60_000, concurrency: 1 } });
		store.queue = [job(1), job(2)];

		const loop = worker.start();
		await node.started(1);
		node.release();
		// Far sooner than a poll a minute away.
		await node.started(2);

		node.release();
		await worker.stop();
		await loop;
		expect(store.completed).toHaveLength(2);
	});

	it.each([0, -1, 1.5, Number.NaN])("refuses to be built for %s jobs at a time", (concurrency) => {
		expect(() => setup({ node: 1, worker: { concurrency } })).toThrow(RangeError);
	});
});

describe("WorkflowWorker — shutdown", () => {
	it("claims nothing new, waits for the jobs in hand for the time it is given, then lets them go for another worker", async () => {
		const node = hanging();
		const { store, worker, workerLogs } = setupFake(node.execute, { worker: { pollIntervalMs: 5, concurrency: 2, shutdownGraceMs: 60 } });
		store.queue = [job(1), job(2), job(3)];

		const loop = worker.start();
		await node.started(2);

		const stopAsked = Date.now();
		let stopped = false;
		const stopping = worker.stop().then(() => (stopped = true));
		await sleep(20);
		// Within the time given: the jobs are waited for, and their nodes are left alone.
		expect(stopped).toBe(false);
		expect(node.signals.map((signal) => signal.aborted)).toEqual([false, false]);

		await stopping;
		await loop;
		expect(Date.now() - stopAsked).toBeGreaterThanOrEqual(50);
		expect(node.signals.map((signal) => signal.aborted)).toEqual([true, true]);
		// Nothing is written for them: their leases run out, and another worker takes them.
		expect(store.completed).toEqual([]);
		expect(store.failed).toEqual([]);
		expect(store.queue.map((queued) => queued.id)).toEqual(["job-3"]);
		const letGo = workerLogs.filter((entry) => entry.level === "warn" && entry.message.includes("stopping") && entry.jobId !== undefined);
		expect(letGo.map((entry) => entry.jobId).sort()).toEqual(["job-1", "job-2"]);
		expect(workerLogs[workerLogs.length - 1]).toMatchObject({ level: "info", message: "Worker stopped" });
	});

	it("does not wait for a node that ignores its signal", async () => {
		const node = hanging({ heedsSignal: false });
		const { store, worker } = setupFake(node.execute, { worker: { pollIntervalMs: 5, shutdownGraceMs: 20 } });

		const loop = worker.start();
		await node.started();
		await worker.stop();
		await loop;

		node.release();
		await sleep(20);
		expect(store.completed).toEqual([]);
		expect(store.failed).toEqual([]);
	});

	it("records what ends within the time given", async () => {
		const node = hanging();
		const { store, worker } = setupFake(node.execute, { worker: { pollIntervalMs: 5, shutdownGraceMs: 5_000 } });
		store.queue = [job(1), job(2)];

		const loop = worker.start();
		await node.started(2);
		const stopping = worker.stop();
		node.release();
		await stopping;
		await loop;

		expect(store.completed).toHaveLength(2);
		expect(node.signals.map((signal) => signal.aborted)).toEqual([false, false]);
	});

	it("waits half a minute for its jobs unless configured otherwise", async () => {
		vi.useFakeTimers();
		try {
			const node = hanging();
			const { store, worker } = setupFake(node.execute, { worker: { pollIntervalMs: 5 } });

			const loop = worker.start();
			await node.started();
			let stopped = false;
			const stopping = worker.stop().then(() => (stopped = true));

			await vi.advanceTimersByTimeAsync(29_999);
			expect(stopped).toBe(false);
			expect(node.signals[0].aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);

			await stopping;
			await loop;
			expect(node.signals[0].aborted).toBe(true);
			expect(store.completed).toEqual([]);
			expect(store.failed).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("WorkflowWorker — the log of a step (decisions F15 and F22)", () => {
	/** A record of the node as it is written to the log of its step. */
	const fromNode = (message: string, data: unknown = null, level = "info") => ({ source: "node", level, message, data, ageMs: expect.any(Number) });
	/** A record of the worker's own. */
	const fromWorker = (level: string, message: unknown, data: unknown = null) => ({ source: "worker", level, message, data, ageMs: expect.any(Number) });

	const LOST = expect.stringContaining("no longer holds");

	/** Logs a record without data, as a node does. */
	const say = (context: NodeExecutionContext, message: string) => context.logger.log({ level: "info", message, data: null, runId: context.runId, nodeId: context.nodeId, attempt: context.attempt });

	/** A node that logs, runs until the test lets it answer, and logs again. */
	function talking(options: { heedsSignal?: boolean } = {}) {
		const node = hanging(options);
		const execute: NodeDefinition["execute"] = async (config, input, context) => {
			say(context, "before");
			const result = await node.execute(config, input, context);
			say(context, "after");
			return result;
		};
		return { ...node, execute };
	}

	/** The step of the Log node of the order workflow. */
	const auditStep = (options: Partial<SetupOptions> = {}) =>
		setup({
			node: 4,
			input: { total: 250, password: "hunter2" },
			outputs: [
				[1, { amount: 250, user: "ada" }],
				[2, { total: 250 }],
				[3, { total: 250 }],
			],
			...options,
		});

	/** The messages of every batch that was written. */
	const messagesOf = (store: FakeStore) => store.logged.map((batch) => batch.records.map((entry) => entry.message));

	describe("what a node logs", () => {
		it("writes what the Log node logged for the step and the attempt, sanitized, before it stores the result", async () => {
			const { store, worker, nodeLogs } = auditStep({ attemptNo: 2 });
			const writtenBefore: number[] = [];
			const completeStep = store.completeStep.bind(store);
			store.completeStep = async (params) => {
				writtenBefore.push(store.logged.length);
				return completeStep(params);
			};

			await worker.runOnce();

			expect(store.logged).toEqual([{ stepExecutionId: "step-1", attemptNo: 2, records: [fromNode("large order from ada", { total: 250, password: "[REDACTED]" })] }]);
			expect(store.completed).toHaveLength(1);
			expect(writtenBefore).toEqual([1]);
			// stdout keeps receiving the record, as the node logged it.
			expect(nodeLogs).toEqual([{ level: "info", message: "large order from ada", data: { total: 250, password: "[REDACTED]" }, runId: "run-1", nodeId: id(4), attempt: 2 }]);
		});

		it("asks for no write for a step that logs nothing and succeeds", async () => {
			const { store, worker } = setup({ node: 1, input: { amount: 250 } });
			await worker.runOnce();

			expect(store.completed).toHaveLength(1);
			expect(store.logWrites).toBe(0);
		});

		it("writes what the node logged before it stores a failure, then what it decided", async () => {
			const { store, worker } = setupFake(async (_config, _input, context) => {
				say(context, "about to fail");
				throw failure("HTTP_500", "server_error", "Internal error");
			});
			const writtenBefore: number[] = [];
			const failStep = store.failStep.bind(store);
			store.failStep = async (params) => {
				writtenBefore.push(store.logged.length);
				return failStep(params);
			};

			await worker.runOnce();

			expect(messagesOf(store)).toEqual([["about to fail"], ["Step failed"]]);
			expect(writtenBefore).toEqual([1]);
		});

		it("stores 100 records of a node per attempt, then one that says the rest was cut; stdout gets them all", async () => {
			const { store, worker, nodeLogs } = setupFake(async (_config, input, context) => {
				for (let n = 1; n <= 150; n++) say(context, `record ${n}`);
				return { type: "success", output: input, selectedPort: "default" };
			});
			await worker.runOnce();

			const records = store.logged.flatMap((batch) => batch.records);
			expect(records).toHaveLength(101);
			expect(records[99]).toEqual(fromNode("record 100"));
			expect(records[100]).toEqual(fromWorker("warn", expect.stringContaining("more than 100 records")));
			expect(nodeLogs).toHaveLength(150);
			expect(store.completed).toHaveLength(1);
		});
	});

	describe("in batches", () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it("writes a batch with each renewal of the lease while the node runs, and the rest before the result", async () => {
			const node = talking();
			const { store, worker } = setupFake(node.execute);
			const running = worker.runOnce();
			await node.started();

			await vi.advanceTimersByTimeAsync(9_999);
			expect(store.logged).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);
			// Nothing is recorded for the step yet: a worker that dies now leaves this much of the attempt behind.
			expect(store.logged).toEqual([{ stepExecutionId: "step-1", attemptNo: 1, records: [fromNode("before")] }]);
			expect(store.completed).toEqual([]);

			// A renewal with nothing new to write asks for no write.
			await vi.advanceTimersByTimeAsync(20_000);
			expect(store.renewed).toHaveLength(3);
			expect(store.logWrites).toBe(1);

			node.release();
			expect(await running).toBe(true);
			expect(messagesOf(store)).toEqual([["before"], ["after"]]);
			expect(store.completed).toHaveLength(1);
		});

		it("writes no batch at a renewal that was not answered", async () => {
			const node = talking();
			const { store, worker } = setupFake(node.execute, { worker: { errorBackoffMs: 1_000 } });
			store.errors.renewLease = new Error("connection terminated");
			const running = worker.runOnce();
			await node.started();

			await vi.advanceTimersByTimeAsync(15_000);
			expect(store.renewals).toBeGreaterThan(1);
			expect(store.logWrites).toBe(0);

			store.errors.renewLease = undefined;
			await vi.advanceTimersByTimeAsync(1_000);
			expect(messagesOf(store)).toEqual([["before"]]);

			node.release();
			await running;
		});

		it("writes what the node logged and that the lease was lost, when a renewal finds it lost", async () => {
			const node = talking();
			const { store, worker } = setupFake(node.execute, { attemptNo: 3 });
			store.renewal = null;
			const running = worker.runOnce();
			await node.started();

			await vi.advanceTimersByTimeAsync(10_000);
			expect(await running).toBe(true);

			expect(store.logged).toEqual([{ stepExecutionId: "step-1", attemptNo: 3, records: [fromNode("before"), fromWorker("warn", LOST)] }]);
			expect(store.completed).toEqual([]);
			expect(store.failed).toEqual([]);
		});

		it("writes that the lease ended when it could not be renewed in time", async () => {
			const node = talking();
			const { store, worker } = setupFake(node.execute);
			store.errors.renewLease = new Error("connection terminated");
			const running = worker.runOnce();
			await node.started();

			await vi.advanceTimersByTimeAsync(30_000);
			expect(await running).toBe(true);

			expect(store.logged).toEqual([{ stepExecutionId: "step-1", attemptNo: 1, records: [fromNode("before"), fromWorker("warn", expect.stringContaining("lease ended"))] }]);
		});

		it("writes a cancel that stopped the node", async () => {
			const node = talking();
			const { store, worker } = setupFake(node.execute);
			store.renewal = { cancelRequested: true };
			const running = worker.runOnce();
			await node.started();

			await vi.advanceTimersByTimeAsync(10_000);
			expect(await running).toBe(true);

			expect(store.logged.map((batch) => batch.records)).toEqual([
				[fromNode("before")],
				[fromWorker("info", "Step stopped; its run was canceled", { errorCode: "ATTEMPT_CANCELED", errorCategory: "canceled" })],
			]);
		});

		it("does not store what a node logs after its attempt has ended; stdout still gets it", async () => {
			const node = talking({ heedsSignal: false });
			const { store, worker, nodeLogs } = setupFake(node.execute);
			store.renewal = { cancelRequested: true };
			const running = worker.runOnce();
			await node.started();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(await running).toBe(true);
			const written = store.logWrites;

			// The node ignored its signal, and answers when nobody listens any more.
			node.release();
			await vi.advanceTimersByTimeAsync(60_000);

			expect(nodeLogs.map((entry) => entry.message)).toEqual(["before", "after"]);
			expect(messagesOf(store).flat()).not.toContain("after");
			expect(store.logWrites).toBe(written);
		});
	});

	describe("what the worker decides about an attempt", () => {
		const FIVE_MINUTES_MS = 5 * 60 * 1000;
		const delaying: NodeDefinition["execute"] = async (_config, input) => ({ type: "wait", output: input, delayMs: FIVE_MINUTES_MS });

		it("writes a retry and its time", async () => {
			const { store, worker, workerLogs } = setupFake(down, { defaultRetry: RETRYING, attemptNo: 2 });
			await worker.runOnce();

			expect(store.logged).toEqual([
				{
					stepExecutionId: "step-1",
					attemptNo: 2,
					records: [fromWorker("warn", "Step failed; it will be retried", { errorCode: "HTTP_503", errorCategory: "server_error", error: "Service unavailable", retryAt: "2026-12-10T12:00:00.000Z" })],
				},
			]);
			// stdout says what it said before.
			expect(workerLogs).toEqual([
				{
					level: "warn",
					message: "Step failed; it will be retried",
					workerId: "w1",
					stepExecutionId: "step-1",
					attempt: 2,
					errorCode: "HTTP_503",
					errorCategory: "server_error",
					error: "Service unavailable",
					retryAt: "2026-12-10T12:00:00.000Z",
				},
			]);
		});

		it("writes a failure for good, without a time", async () => {
			const { store, worker } = setupFake(down);
			await worker.runOnce();

			expect(store.logged.map((batch) => batch.records)).toEqual([[fromWorker("error", "Step failed", { errorCode: "HTTP_503", errorCategory: "server_error", error: "Service unavailable" })]]);
		});

		it("writes a failure for good when the database schedules no retry", async () => {
			const { store, worker } = setupFake(down, { defaultRetry: RETRYING });
			store.retryAt = null;
			await worker.runOnce();

			expect(store.logged.map((batch) => batch.records)).toEqual([[fromWorker("error", "Step failed", { errorCode: "HTTP_503", errorCategory: "server_error", error: "Service unavailable" })]]);
		});

		it("writes the failure of a step that was not begun: the run had outlived its life", async () => {
			const { store, worker } = setupFake(down, { runExpired: true });
			await worker.runOnce();

			expect(store.logged.map((batch) => batch.records)).toEqual([[fromWorker("error", "Step failed", { errorCode: "RUN_LIFETIME_EXCEEDED", errorCategory: "expired", error: expect.stringContaining("lifetime") })]]);
		});

		it("writes a wait and the time it ends, and says nothing of it on stdout", async () => {
			const { store, worker, workerLogs } = setupFake(delaying);
			await worker.runOnce();

			expect(store.logged).toEqual([{ stepExecutionId: "step-1", attemptNo: 1, records: [fromWorker("info", "Step waits; it continues when its time has come", { resumeAt: "2026-12-10T12:05:00.000Z" })] }]);
			expect(workerLogs).toEqual([]);
		});

		it("writes a wait that would end after the life of the run as the failure it is", async () => {
			const { store, worker } = setupFake(delaying);
			store.parking = { status: "expired" };
			await worker.runOnce();

			expect(store.logged.map((batch) => batch.records)).toEqual([[fromWorker("error", "Step failed", { errorCode: "RUN_LIFETIME_EXCEEDED", errorCategory: "expired", error: expect.stringContaining("lifetime") })]]);
		});

		it("writes nothing about a wait when the run was over or canceled in the meantime", async () => {
			const { store, worker } = setupFake(delaying);
			store.parking = { status: "closed" };
			await worker.runOnce();

			expect(store.logWrites).toBe(0);
		});

		it("writes the end of a wait before it finishes the step, on the attempt that asked to wait, and says nothing of it on stdout", async () => {
			const { store, worker, workerLogs } = setupFake(down, { attemptNo: 2, resume: { output: { kept: true } } });
			const writtenBefore: number[] = [];
			const completeStep = store.completeStep.bind(store);
			store.completeStep = async (params) => {
				writtenBefore.push(store.logged.length);
				return completeStep(params);
			};

			await worker.runOnce();

			expect(store.logged).toEqual([{ stepExecutionId: "step-1", attemptNo: 2, records: [fromWorker("info", "Step continues; its wait is over")] }]);
			expect(writtenBefore).toEqual([1]);
			expect(workerLogs).toEqual([]);
		});

		it("writes the end of a wait and the failure of a step that cannot continue", async () => {
			const { store, worker } = setupFake(down, { node: 42, resume: { output: 5 } });
			await worker.runOnce();

			expect(messagesOf(store)).toEqual([["Step continues; its wait is over"], ["Step failed"]]);
		});

		it("writes that the job was lost when the result is refused because another worker holds it", async () => {
			const { store, worker } = auditStep();
			store.errors.completeStep = new FencingError("job is held by w2");
			await worker.runOnce();

			// The other worker's name stays out of the log of the step.
			expect(store.logged.map((batch) => batch.records)).toEqual([[fromNode("large order from ada", { total: 250, password: "[REDACTED]" })], [fromWorker("warn", "Worker no longer holds the job; its result was dropped")]]);
		});

		it("writes nothing for a job that was lost before its attempt began: there is no attempt to write it for", async () => {
			const { store, worker } = auditStep();
			store.errors.beginAttempt = new FencingError("job is held by w2");
			await worker.runOnce();

			expect(store.logWrites).toBe(0);
		});

		it("writes nothing for a job whose run finished before the step could start", async () => {
			const { store, worker } = auditStep();
			store.attempt = null;
			await worker.runOnce();

			expect(store.logWrites).toBe(0);
		});

		it("writes nothing about a storage error: it is the worker's, not the step's", async () => {
			const { store, worker } = setup({ node: 1, input: {} });
			store.errors.completeStep = new Error("connection terminated");

			await expect(worker.runOnce()).rejects.toThrow("connection terminated");
			expect(store.logWrites).toBe(0);
		});
	});

	describe("a write that fails", () => {
		const reported = (message: string, records: number) => ({ level: "warn", message, workerId: "w1", stepExecutionId: "step-1", attempt: 1, records, error: "connection terminated" });
		const KEPT = "Step log could not be written; its records are kept for the next batch";
		const DROPPED = "Step log could not be written; its records were dropped";

		it("does not fail the step: the result is stored, and stdout says what happened", async () => {
			const { store, worker, workerLogs } = auditStep();
			store.errors.appendStepLogs = new Error("connection terminated");

			expect(await worker.runOnce()).toBe(true);

			expect(store.completed).toHaveLength(1);
			expect(store.failed).toEqual([]);
			expect(store.logged).toEqual([]);
			// Tried before the result and once more after it.
			expect(workerLogs).toEqual([reported(KEPT, 1), reported(DROPPED, 1)]);
		});

		it("does not change what is recorded for a step that failed", async () => {
			const { store, worker, workerLogs } = setupFake(down, { defaultRetry: RETRYING });
			store.errors.appendStepLogs = new Error("connection terminated");

			expect(await worker.runOnce()).toBe(true);

			expect(store.failed).toHaveLength(1);
			expect(workerLogs.map((entry) => entry.message)).toEqual(["Step failed; it will be retried", DROPPED]);
		});

		it("writes the records with the next batch when the database answers again", async () => {
			const { store, worker, workerLogs } = setupFake(async (_config, _input, context) => {
				say(context, "about to fail");
				throw failure("HTTP_500", "server_error", "Internal error");
			});
			store.errors.appendStepLogs = new Error("connection terminated");
			const failStep = store.failStep.bind(store);
			store.failStep = async (params) => {
				store.errors.appendStepLogs = undefined;
				return failStep(params);
			};

			await worker.runOnce();

			expect(messagesOf(store)).toEqual([["about to fail", "Step failed"]]);
			expect(workerLogs.map((entry) => entry.message)).toEqual([KEPT, "Step failed"]);
		});

		it("reports the error without what looks like a secret in it", async () => {
			const { store, worker, workerLogs } = auditStep();
			store.errors.appendStepLogs = new Error("could not connect to postgres://tinyflow:hunter2@db/tinyflow");
			await worker.runOnce();

			expect(workerLogs).toHaveLength(2);
			for (const entry of workerLogs) expect(JSON.stringify(entry)).not.toContain("hunter2");
		});

		it("does not turn a lost job into anything else", async () => {
			const { store, worker, workerLogs } = auditStep();
			store.errors.appendStepLogs = new Error("connection terminated");
			store.errors.completeStep = new FencingError("job is held by w2");

			expect(await worker.runOnce()).toBe(true);

			expect(store.failed).toEqual([]);
			expect(workerLogs.map((entry) => entry.message)).toEqual([KEPT, "Worker no longer holds the job; its result was dropped", DROPPED]);
			expect(workerLogs[2]).toMatchObject({ records: 2 });
		});

		it("does not hide a storage error of the result", async () => {
			const { store, worker } = auditStep();
			store.errors.appendStepLogs = new Error("the log is unreachable");
			store.errors.completeStep = new Error("connection terminated");

			await expect(worker.runOnce()).rejects.toThrow("connection terminated");
		});
	});
});

describe("WorkflowWorker — the HTTP Request node (decisions F14, F17, and F46)", () => {
	/** What the server of the test was sent, and what it answers next. */
	const received: Array<{ method: string; url: string; headers: IncomingHttpHeaders; body: string }> = [];
	let answer: (res: ServerResponse) => void;
	let server: Server;
	let origin: string;
	let node: NodeDefinition;

	beforeAll(async () => {
		server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				received.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
				answer(res);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

		const { port } = server.address() as AddressInfo;
		origin = `http://127.0.0.1:${port}`;
		// The test server is on this machine: an exception, as an installation states one (decision F7).
		node = createHttpRequestNode({ allowedPrivateHosts: [`127.0.0.1:${port}`] });
	});

	afterAll(async () => {
		await new Promise((resolve) => server.close(resolve));
	});

	beforeEach(() => {
		received.length = 0;
	});

	const status = (code: number, headers: Record<string, string> = {}) => {
		answer = (res) => {
			res.writeHead(code, { "content-type": "application/json", ...headers });
			res.end(JSON.stringify({ code }));
		};
	};

	const calling = (config: Record<string, unknown>, options: Partial<SetupOptions> = {}) =>
		setup({
			definition: workflow(
				[
					{ n: 1, kind: "manualTrigger", name: "start" },
					{ n: 2, kind: "httpRequest", name: "call", config },
					{ n: 3, kind: "end" },
				],
				[
					[1, "default", 2],
					[2, "default", 3],
				],
			),
			node: 2,
			input: { order: 7 },
			outputs: [[1, { order: 7 }]],
			extraNodes: [node],
			worker: { random: () => 0.5 },
			...options,
		});

	it("sends the request with the key of the step, and stores the answer as the step's output", async () => {
		status(201);
		const { store, worker } = calling({ method: "POST", url: `${origin}/orders/{{ input.order }}`, body: { order: "{{ input.order }}" } });
		await worker.runOnce();

		expect(store.failed).toEqual([]);
		expect(received).toHaveLength(1);
		expect(received[0]).toMatchObject({ method: "POST", url: "/orders/7", body: JSON.stringify({ order: 7 }) });
		// The same for every attempt of the step, so that the other side can tell a repetition (decision F14).
		expect(received[0].headers["idempotency-key"]).toBe(`run-1:${id(2)}`);

		expect(store.completed).toHaveLength(1);
		expect(store.completed[0].output).toMatchObject({ status: 201, body: { code: 201 } });
	});

	it("waits as long as the other side asked before it tries a 429 again", async () => {
		status(429, { "retry-after": "30" });
		const { store, worker } = calling({ url: `${origin}/orders` });
		await worker.runOnce();

		expect(store.completed).toEqual([]);
		expect(store.failed).toHaveLength(1);
		// Without the header it would be the backoff: half of the first delay of one second.
		expect(store.failed[0]).toMatchObject({ errorCode: "HTTP_ERROR_STATUS", errorCategory: "rate_limited", retryDelayMs: 30_000 });
		expect(store.failed[0].error).toBe(`GET 127.0.0.1:${new URL(origin).port} answered 429`);
	});

	it("tries a 503 again after the backoff of its kind, three times in all", async () => {
		status(503);
		const delays: Array<number | undefined> = [];
		for (const attemptNo of [1, 2, 3]) {
			const { store, worker } = calling({ url: `${origin}/orders` }, { attemptNo });
			await worker.runOnce();
			expect(store.failed[0]).toMatchObject({ errorCode: "HTTP_ERROR_STATUS", errorCategory: "server_error" });
			delays.push(store.failed[0].retryDelayMs);
		}

		expect(delays).toEqual([500, 1000, undefined]);
		expect(received).toHaveLength(3);
	});

	it("does not try again what trying again cannot fix: a 404, and an address that is not called", async () => {
		status(404, { "retry-after": "30" });
		const missing = calling({ url: `${origin}/orders` });
		await missing.worker.runOnce();
		expect(missing.store.failed[0]).toMatchObject({ errorCode: "HTTP_ERROR_STATUS", errorCategory: "client_error", retryDelayMs: undefined });

		received.length = 0;
		const refused = calling({ url: "{{ input.url }}" }, { input: { url: "http://127.0.0.1:9/" } });
		await refused.worker.runOnce();
		expect(refused.store.failed[0]).toMatchObject({ errorCode: "HTTP_ADDRESS_REFUSED", errorCategory: "refused", retryDelayMs: undefined });
		expect(received).toEqual([]);
	});

	it("follows what the node states over the policy of the kind", async () => {
		status(503);
		const once = setup({
			definition: workflow(
				[
					{ n: 1, kind: "manualTrigger" },
					{ n: 2, kind: "httpRequest", config: { url: `${origin}/orders` }, retry: { maxAttempts: 1 } },
				],
				[[1, "default", 2]],
			),
			node: 2,
			input: {},
			outputs: [[1, {}]],
			extraNodes: [node],
		});
		await once.worker.runOnce();

		expect(once.store.failed[0]).toMatchObject({ errorCategory: "server_error", retryDelayMs: undefined });
	});
});

describe("WorkflowWorker — credentials (decisions C3 to C8, F26, F30)", () => {
	const SECRET = "sk_live_51Hq8dK2eZvKYlo2C";
	const REFERENCE = "{{ credentials.stripe_live }}";

	let server: HttpsTestServer;
	let node: NodeDefinition;
	let keys: { opening: OpeningKey; sealing: ReturnType<typeof readSealingKey> };
	let otherKeys: { opening: OpeningKey; sealing: ReturnType<typeof readSealingKey> };

	const makeKeys = () => {
		const pair = generateKeyPair();
		return { opening: readOpeningKey(pair.privateKey), sealing: readSealingKey(pair.publicKey) };
	};

	/** A credential of the run's owner, sealed for these hosts (the server's by default) and this secret. */
	const sealed = (allowedHosts: string[] = [server.host], secret = SECRET, sealWith = keys, name = "stripe_live", changed: Partial<RunCredential> = {}): RunCredential => {
		const identity = { id: id(700), ownerId: "user-1", name, kind: "apiKey" as const, allowedHosts };
		const envelope = seal(sealWith.sealing, identity, { apiKey: secret });
		return { ...identity, keyId: envelope.keyId, encryptedSecret: envelope.encryptedSecret, ...changed };
	};

	beforeAll(async () => {
		// The server of the tests has a self-signed certificate: this process accepts it. The worker under test is not told anything.
		process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
		server = await startHttpsTestServer();
		node = createHttpRequestNode({ allowedPrivateHosts: [server.host, server.otherHost] });
		keys = makeKeys();
		otherKeys = makeKeys();
	});

	afterAll(async () => {
		await server.close();
		delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	});

	beforeEach(() => {
		server.reset();
	});

	/** trigger → httpRequest (with this config) → end, with the worker holding the key unless told otherwise. */
	const calling = (config: Record<string, unknown>, credentials: RunCredential[] = [sealed()], options: Partial<SetupOptions> = {}) => {
		const made = setup({
			definition: workflow(
				[
					{ n: 1, kind: "manualTrigger", name: "start" },
					{ n: 2, kind: "httpRequest", name: "call", config },
					{ n: 3, kind: "end" },
				],
				[
					[1, "default", 2],
					[2, "default", 3],
				],
			),
			node: 2,
			input: { order: 7 },
			outputs: [[1, { order: 7 }]],
			extraNodes: [node],
			worker: { credentialsKey: keys.opening },
			...options,
		});
		made.store.credentials = credentials;
		return made;
	};

	const authorization = { Authorization: `Bearer ${REFERENCE}` };

	it("sends the secret in the header to one of the credential's hosts, and stores nothing of it", async () => {
		const { store, worker, nodeLogs } = calling({ url: server.url("/charges"), headers: authorization });

		await worker.runOnce();

		expect(store.failed).toEqual([]);
		expect(server.requests.map((request) => request.headers.authorization)).toEqual([`Bearer ${SECRET}`]);
		expect(store.credentialAsks).toEqual([{ runId: "run-1", name: "stripe_live" }]);
		expect(JSON.stringify([store.completed, store.logged, nodeLogs])).not.toContain(SECRET);
		// The definition keeps the reference as it was written (decision C3); nothing resolves it in place.
		expect(JSON.stringify(store.context.definition)).toContain(REFERENCE);
	});

	it("scrubs the secret from the output and the logs of a step whose other side echoes it", async () => {
		server.handle((request, response) => json(response, 200, { got: request.headers.authorization }, { "x-echo": String(request.headers.authorization) }));
		const { store, worker, nodeLogs } = calling({ url: server.url("/echo"), headers: authorization });

		await worker.runOnce();

		expect(store.completed[0].output).toMatchObject({ status: 200, body: { got: `Bearer ${REDACTED}` }, headers: { "x-echo": `Bearer ${REDACTED}` } });
		expect(JSON.stringify([store.completed, store.logged, nodeLogs])).not.toContain(SECRET);
	});

	it.each([
		["another host", () => ({ url: `https://${server.otherHost}/charges`, hosts: [server.host], named: server.otherHost })],
		["another port", () => ({ url: server.url("/charges"), hosts: [`127.0.0.1:${server.port + 1}`], named: server.host })],
		["http", () => ({ url: `http://${server.host}/charges`, hosts: [server.host], named: "https" })],
	])("refuses %s, fails the step for good, names the credential and sends nothing", async (_what, make) => {
		const { url, hosts, named } = make();
		const { store, worker } = calling({ url, headers: authorization }, [sealed(hosts)]);

		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "CREDENTIAL_HOST_NOT_ALLOWED", errorCategory: "refused", retryDelayMs: undefined });
		expect(store.failed[0].error).toContain("credentials.stripe_live");
		expect(store.failed[0].error).toContain(named);
		expect(store.failed[0].error).not.toContain(SECRET);
		expect(server.requests).toEqual([]);
	});

	it("keeps the secret across a redirect to a second host of the credential, asking the store once", async () => {
		server.handle((request, response) => {
			if (request.url === "/start") {
				response.writeHead(302, { location: `https://${server.otherHost}/there` });
				response.end();
				return;
			}
			json(response, 200, { host: request.headers.host });
		});
		const { store, worker } = calling({ url: server.url("/start"), headers: authorization }, [sealed([server.host, server.otherHost])]);

		await worker.runOnce();

		expect(store.failed).toEqual([]);
		expect(server.requests.map((request) => [request.headers.host, request.headers.authorization])).toEqual([
			[server.host, `Bearer ${SECRET}`],
			[server.otherHost, `Bearer ${SECRET}`],
		]);
		expect(store.credentialAsks).toHaveLength(1);
	});

	it("does not follow a redirect to a host the credential is not for, and fails the step naming it", async () => {
		server.handle((request, response) => {
			response.writeHead(302, { location: `https://${server.otherHost}/there` });
			response.end();
		});
		const { store, worker } = calling({ url: server.url("/start"), headers: authorization });

		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "CREDENTIAL_HOST_NOT_ALLOWED", errorCategory: "refused" });
		expect(store.failed[0].error).toContain(server.otherHost);
		expect(server.requests).toHaveLength(1);
	});

	it("fails the step for good without a key, and asks the store for nothing (decision F26)", async () => {
		const { store, worker } = calling({ url: server.url("/charges"), headers: authorization }, [sealed()], { worker: { credentialsKey: null } });

		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "CREDENTIALS_NOT_CONFIGURED", errorCategory: "configuration", retryDelayMs: undefined });
		expect(store.failed[0].error).toContain("credentials.stripe_live");
		expect(store.credentialAsks).toEqual([]);
		expect(server.requests).toEqual([]);
	});

	it("fails the step for good when the owner of the run has no credential of the name", async () => {
		const { store, worker } = calling({ url: server.url("/charges"), headers: authorization }, []);

		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "CREDENTIAL_NOT_FOUND", errorCategory: "configuration", retryDelayMs: undefined });
		expect(store.failed[0].error).toContain("credentials.stripe_live");
		expect(server.requests).toEqual([]);
	});

	it("fails the step for good when the credential is sealed for another key (decision F26)", async () => {
		const { store, worker } = calling({ url: server.url("/charges"), headers: authorization }, [sealed([server.host], SECRET, otherKeys)]);

		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "CREDENTIAL_KEY_MISMATCH", errorCategory: "configuration", retryDelayMs: undefined });
		expect(store.failed[0].error).not.toContain(SECRET);
		expect(server.requests).toEqual([]);
	});

	it("fails the step for good when the row is not the one that was sealed", async () => {
		const tampered = sealed(["evil.example"], SECRET, keys, "stripe_live", { allowedHosts: [server.host] });
		const { store, worker } = calling({ url: server.url("/charges"), headers: authorization }, [tampered]);

		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "CREDENTIAL_UNREADABLE", errorCategory: "configuration" });
		expect(server.requests).toEqual([]);
	});

	it("tries the step again when the lookup itself fails, as for any failure of the network", async () => {
		const { store, worker } = calling({ url: server.url("/charges"), headers: authorization });
		store.errors.credentialForRun = new Error("connection terminated");

		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "CREDENTIAL_LOOKUP_FAILED", errorCategory: "network" });
		expect(store.failed[0].retryDelayMs).toEqual(expect.any(Number));
		expect(server.requests).toEqual([]);
	});

	it("sends a reference that arrives as data as the text it is, and asks the store for nothing", async () => {
		// A payload shaped like a reference (a webhook could send one) chooses no credential.
		const { store, worker } = calling({ url: server.url("/echo"), headers: { "X-Echo": "{{ input.text }}" } }, [sealed()], { input: { text: REFERENCE } });

		await worker.runOnce();

		expect(store.failed).toEqual([]);
		expect(server.requests[0].headers["x-echo"]).toBe(REFERENCE);
		expect(store.credentialAsks).toEqual([]);
	});

	it("asks the store for nothing when the step names no credential", async () => {
		const { store, worker } = calling({ url: server.url("/charges"), headers: { Authorization: "Bearer written-out" } });

		await worker.runOnce();

		expect(store.failed).toEqual([]);
		expect(store.credentialAsks).toEqual([]);
	});

	describe("what a node does with a secret it was handed", () => {
		/** A node of the kind httpRequest that asks for the credential and then does as told with the secret. */
		const using = (then: (secret: string, context: NodeExecutionContext) => Promise<NodeResult>) =>
			fakeNode(async (_config, _input, context) => then(await context.credentials.resolve("stripe_live", new URL("https://api.stripe.com/v1")), context), { defaultRetry: RETRYING });

		const run = (execute: NodeDefinition) => {
			const made = setupFake(execute.execute, { worker: { credentialsKey: keys.opening } });
			made.store.credentials = [sealed(["api.stripe.com"])];
			return made;
		};

		it("scrubs it from the output, keys included", async () => {
			const { store, worker } = run(using(async (secret) => ({ type: "success", output: { token: secret, list: [`x ${secret} y`], [secret]: 1 }, selectedPort: "default" })));

			await worker.runOnce();

			expect(store.completed[0].output).toEqual({ token: REDACTED, list: [`x ${REDACTED} y`], [REDACTED]: 1 });
		});

		it("scrubs it from the message and the data of every record the node logs, on stdout and in the log of the step", async () => {
			const { store, worker, nodeLogs } = run(
				using(async (secret, context) => {
					context.logger.log({ level: "info", message: `token ${secret}`, data: { token: secret, list: [secret] }, runId: context.runId, nodeId: context.nodeId, attempt: context.attempt });
					return { type: "success", output: null, selectedPort: "default" };
				}),
			);

			await worker.runOnce();

			expect(nodeLogs).toEqual([expect.objectContaining({ message: `token ${REDACTED}`, data: { token: REDACTED, list: [REDACTED] } })]);
			const stored = store.logged.flatMap((batch) => batch.records).filter((record) => record.source === "node");
			expect(stored).toEqual([expect.objectContaining({ message: `token ${REDACTED}`, data: { token: REDACTED, list: [REDACTED] } })]);
			expect(JSON.stringify([nodeLogs, store.logged])).not.toContain(SECRET);
		});

		it("scrubs it from the error of a step that fails, wherever the failure is written", async () => {
			const { store, worker, workerLogs } = run(
				using(async (secret) => {
					throw failure("HTTP_ERROR_STATUS", "client_error", `POST api.stripe.com answered 401: the key ${secret} was refused`);
				}),
			);

			await worker.runOnce();

			expect(store.failed[0]).toMatchObject({ errorCode: "HTTP_ERROR_STATUS", errorCategory: "client_error", error: `POST api.stripe.com answered 401: the key ${REDACTED} was refused` });
			expect(JSON.stringify([store.failed, store.logged, workerLogs])).not.toContain(SECRET);
		});

		it("scrubs a secret before the message is cut to its stored length, so the cut leaves nothing of it", async () => {
			// Cut first, the message would end seven characters into the secret.
			const { store, worker } = run(
				using(async (secret) => {
					throw new Error(`${"x".repeat(980)} ${secret} ${"y".repeat(100)}`);
				}),
			);

			await worker.runOnce();

			expect(store.failed[0].error).toContain("…[truncated]");
			expect(store.failed[0].error).not.toContain(SECRET.slice(0, 4));
		});

		it("scrubs it from the output of a step that waits", async () => {
			const { store, worker } = run(using(async (secret) => ({ type: "wait", output: { token: secret }, delayMs: 1000 })));

			await worker.runOnce();

			expect(store.parked[0].output).toEqual({ token: REDACTED });
		});
	});
});

describe("WorkflowWorker — the Filter node (decision F36)", () => {
	// start -+-> keep (filter) -> notify (log) -> done
	//        +-> always (log) -> also
	const fanOut = (condition: string) =>
		workflow(
			[
				{ n: 1, kind: "manualTrigger", name: "start" },
				{ n: 2, kind: "filter", name: "keep", config: { condition } },
				{ n: 3, kind: "log", name: "notify", config: { message: "kept" } },
				{ n: 4, kind: "end" },
				{ n: 5, kind: "log", name: "always", config: { message: "every run" } },
				{ n: 6, kind: "end" },
			],
			[
				[1, "default", 2],
				[2, "pass", 3],
				[3, "default", 4],
				[1, "default", 5],
				[5, "default", 6],
			],
		);

	it("hands the input on through pass when the condition holds", async () => {
		const { store, worker } = setup({ definition: fanOut("{{ input.total > 100 }}"), node: 2, input: { total: 250 }, outputs: [[1, { total: 250 }]] });

		await worker.runOnce();

		expect(store.failed).toEqual([]);
		expect(store.completed[0]).toMatchObject({ output: { total: 250 }, next: [{ nodeId: id(3), input: { total: 250 } }], skippedNodeIds: [] });
	});

	it("succeeds, says that it stopped, and skips everything below it when the condition does not hold", async () => {
		const { store, worker } = setup({ definition: fanOut("{{ input.total > 100 }}"), node: 2, input: { total: 5 }, outputs: [[1, { total: 5 }]] });

		await worker.runOnce();

		expect(store.failed).toEqual([]);
		expect(store.completed).toEqual([{ ...LEASE, attemptNo: 1, output: { passed: false }, next: [], skippedNodeIds: [id(3), id(4)] }]);
	});

	it("leaves the other branch of a fan-out alone when it stops", async () => {
		const { store, worker } = setup({ definition: fanOut("false"), node: 2, input: {}, outputs: [[1, {}]] });

		await worker.runOnce();

		expect([...store.completed[0].skippedNodeIds].sort()).toEqual([id(3), id(4)]);
		expect(store.completed[0].skippedNodeIds).not.toContain(id(5));
		expect(store.completed[0].skippedNodeIds).not.toContain(id(6));
	});

	it("fails the step, not the run's shape, when the condition is no boolean", async () => {
		const { store, worker } = setup({ definition: fanOut("{{ input.total }}"), node: 2, input: { total: 5 }, outputs: [[1, { total: 5 }]] });

		await worker.runOnce();

		expect(store.completed).toEqual([]);
		expect(store.failed[0]).toMatchObject({ errorCode: "EXPR_TYPE_MISMATCH", errorCategory: "validation", retryDelayMs: undefined });
	});
});

describe("WorkflowWorker — a retried step (decisions F34, F55)", () => {
	it("counts the attempts the policy sees from the retry: the fourth attempt of a step retried after three is its first", async () => {
		const { store, worker } = setupFake(down, { defaultRetry: RETRYING, attemptNo: 4, attemptsBeforeRetry: 3 });

		await worker.runOnce();

		expect(store.failed[0]).toMatchObject({ errorCode: "HTTP_503", retryDelayMs: expect.any(Number) });
	});

	it("gives up after the policy's attempts counted from the retry, lost attempts aside", async () => {
		const third = setupFake(down, { defaultRetry: RETRYING, attemptNo: 6, attemptsBeforeRetry: 3 });
		await third.worker.runOnce();
		expect(third.store.failed[0]).toMatchObject({ retryDelayMs: undefined });

		const withLost = setupFake(down, { defaultRetry: RETRYING, attemptNo: 6, attemptsBeforeRetry: 3, abandonedAttempts: 1 });
		await withLost.worker.runOnce();
		expect(withLost.store.failed[0]).toMatchObject({ retryDelayMs: expect.any(Number) });
	});

	it("tells the node the attempt number of the trace, not the one the policy counts", async () => {
		const seen: number[] = [];
		const { worker } = setupFake(
			async (_config, input, context) => {
				seen.push(context.attempt);
				return { type: "success", output: input, selectedPort: "default" };
			},
			{ attemptNo: 4, attemptsBeforeRetry: 3 },
		);

		await worker.runOnce();

		expect(seen).toEqual([4]);
	});
});
