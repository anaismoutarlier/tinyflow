import { randomUUID } from "node:crypto";
import type { CompleteStepParams, FailStepParams, Job, Lease, StepContext } from "@tinyflow/database";
import { GraphPlanner, NodeExecutor, classifyError, formatConfigIssues, sanitizeErrorMessage, type NodeRegistry } from "@tinyflow/engine";
import type { ExpressionScope } from "@tinyflow/expressions";
import { TinyFlowError, WorkflowDefinitionSchema, type NodeLogger, type NodeResult, type WorkflowDefinition, type WorkflowNode } from "@tinyflow/schemas";
import { createWorkerLog, type WorkerLog } from "./logger.js";

export type { WorkerLog, WorkerLogEntry } from "./logger.js";

/**
 * The part of the database the worker uses. `DatabaseClient` implements it;
 * tests substitute an in-memory fake.
 */
export interface WorkerStore {
	claimJob(workerId: string, leaseSeconds: number): Promise<Job | null>;
	beginAttempt(lease: Lease): Promise<{ attemptNo: number } | null>;
	loadStepContext(stepExecutionId: string): Promise<StepContext>;
	completeStep(params: CompleteStepParams): Promise<void>;
	failStep(params: FailStepParams): Promise<void>;
}

export interface WorkerOptions {
	store: WorkerStore;
	registry: NodeRegistry;
	/** Where records logged by nodes go. */
	logger: NodeLogger;
	/** Where the worker's own messages go. Default: JSON lines on stdout. */
	log?: WorkerLog;
	/** Must be unique among running workers. Default: a random id. */
	workerId?: string;
	/** How long a claimed job is protected from other workers. Default: 30. */
	leaseSeconds?: number;
	/** How many times a step is executed before its failure is final. Default: 3. */
	maxAttempts?: number;
	/** How long a failed step waits before its next attempt. Default: 5000. */
	retryDelayMs?: number;
	/** How long to wait when the queue is empty. Default: 100. */
	pollIntervalMs?: number;
	/** How long to wait after a storage error. Default: 1000. */
	errorBackoffMs?: number;
}

type StepOutcome =
	| ({ type: "complete" } & Pick<CompleteStepParams, "status" | "output" | "next" | "skippedNodeIds">)
	| { type: "fail"; error: string; errorCode: string; retry: boolean };

/**
 * Claims jobs from the queue and executes the workflow steps they stand for.
 *
 * One step goes through four storage calls, each its own transaction:
 *
 *   claimJob      take a job; the lease keeps other workers away
 *   beginAttempt  record that execution starts (and learn the attempt number)
 *   — execute the node; nothing is written while it runs —
 *   completeStep  store the result and schedule what follows, or
 *   failStep      store the failure and schedule a retry or fail the run
 *
 * The worker holds no state of its own between those calls, so it can die
 * at any point: the job is still in the queue and becomes claimable again
 * when the lease expires. The cost is that a step may execute more than
 * once (at-least-once), which is why nodes get a stable idempotency key.
 *
 * Non-guarantees: the lease is not renewed, so a node that runs longer than
 * `leaseSeconds` can be started a second time by another worker while the
 * first is still running (its signal is aborted at that point, but a node
 * may ignore the signal). And the retry time is computed on this machine's
 * clock, while the queue compares it with the database's.
 */
export class WorkflowWorker {
	readonly workerId: string;

	private readonly store: WorkerStore;
	private readonly logger: NodeLogger;
	private readonly log: WorkerLog;
	private readonly executor: NodeExecutor;
	private readonly planner = new GraphPlanner();

	private readonly leaseSeconds: number;
	private readonly maxAttempts: number;
	private readonly retryDelayMs: number;
	private readonly pollIntervalMs: number;
	private readonly errorBackoffMs: number;

	private loop: Promise<void> | null = null;
	private stopping = false;
	private wake: (() => void) | null = null;

	constructor(options: WorkerOptions) {
		this.store = options.store;
		this.logger = options.logger;
		this.log = options.log ?? createWorkerLog();
		this.executor = new NodeExecutor(options.registry);
		this.workerId = options.workerId ?? `worker-${randomUUID()}`;
		this.leaseSeconds = options.leaseSeconds ?? 30;
		this.maxAttempts = options.maxAttempts ?? 3;
		this.retryDelayMs = options.retryDelayMs ?? 5000;
		this.pollIntervalMs = options.pollIntervalMs ?? 100;
		this.errorBackoffMs = options.errorBackoffMs ?? 1000;
	}

	/**
	 * Processes jobs until `stop()` is called. The returned promise resolves
	 * when the loop has ended; it does not reject, because a storage error is
	 * logged and followed by a pause rather than ending the worker.
	 */
	start(): Promise<void> {
		if (!this.loop) {
			this.stopping = false;
			this.loop = this.run();
		}
		return this.loop;
	}

	/** Stops claiming jobs and resolves once the step in flight, if any, has been recorded. */
	async stop(): Promise<void> {
		this.stopping = true;
		this.wake?.();
		await this.loop;
		this.loop = null;
	}

	/**
	 * Claims and processes at most one job. Returns false if the queue had
	 * nothing to claim.
	 *
	 * Rejects only when storage fails for a reason other than fencing. Nothing
	 * is recorded in that case; the job stays leased to this worker and is
	 * claimed again, by any worker, once the lease expires.
	 */
	async runOnce(): Promise<boolean> {
		// Taken before the claim so that the local idea of the lease ends no later than the database's.
		const claimedAt = Date.now();
		const job = await this.store.claimJob(this.workerId, this.leaseSeconds);
		if (!job) return false;

		const lease: Lease = { jobId: job.id, workerId: this.workerId, leaseToken: job.lease_token, stepExecutionId: job.step_execution_id };

		try {
			await this.process(lease, claimedAt + this.leaseSeconds * 1000);
		} catch (error) {
			if (!isFencingError(error)) throw error;
			// Another worker owns the step now and will record its own result.
			// Recording anything here, even a failure, would overwrite it.
			this.log({
				level: "warn",
				message: "Worker no longer holds the job; its result was dropped",
				workerId: this.workerId,
				jobId: lease.jobId,
				stepExecutionId: lease.stepExecutionId,
				error: sanitizeErrorMessage(error),
			});
		}
		return true;
	}

	private async run(): Promise<void> {
		this.log({ level: "info", message: "Worker started", workerId: this.workerId });

		while (!this.stopping) {
			try {
				const worked = await this.runOnce();
				if (!worked) await this.sleep(this.pollIntervalMs);
			} catch (error) {
				this.log({ level: "error", message: "Storage error; backing off", workerId: this.workerId, error: sanitizeErrorMessage(error) });
				await this.sleep(this.errorBackoffMs);
			}
		}

		this.log({ level: "info", message: "Worker stopped", workerId: this.workerId });
	}

	private async process(lease: Lease, leaseEndsAt: number): Promise<void> {
		const attempt = await this.store.beginAttempt(lease);
		if (!attempt) return; // The run finished, or a cancel was requested, in the meantime; the job is gone.
		const { attemptNo } = attempt;

		// Storage errors from here on are deliberately not caught by `execute`:
		// a result that could not be written must not be turned into a failure of the step.
		const outcome = await this.execute(lease, attemptNo, leaseEndsAt);

		if (outcome.type === "complete") {
			const { type: _type, ...result } = outcome;
			await this.store.completeStep({ ...lease, attemptNo, ...result });
			return;
		}

		await this.store.failStep({
			...lease,
			attemptNo,
			error: outcome.error,
			errorCode: outcome.errorCode,
			retryAt: outcome.retry ? new Date(Date.now() + this.retryDelayMs) : undefined,
		});
	}

	/** Runs the step's node and decides what to record. Never throws: every failure becomes an outcome. */
	private async execute(lease: Lease, attemptNo: number, leaseEndsAt: number): Promise<StepOutcome> {
		try {
			// Attempts abandoned by crashed workers count. A step that takes its
			// worker down with it must not be handed to the next worker forever.
			if (attemptNo > this.maxAttempts) {
				throw new TinyFlowError("MAX_ATTEMPTS_EXCEEDED", `Step was started ${attemptNo - 1} times without finishing (limit: ${this.maxAttempts})`);
			}

			const step = await this.store.loadStepContext(lease.stepExecutionId);
			const definition = parseDefinition(step.definition);
			const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
			if (!node) {
				throw new TinyFlowError("WORKFLOW_INVALID", `Node ${step.nodeId} is not part of the workflow`);
			}

			const result = await this.runNode(node, definition, step, attemptNo, leaseEndsAt);
			return this.toOutcome(definition, node.id, result);
		} catch (error) {
			const { code, retryable, message } = classifyError(error);
			const retry = retryable && attemptNo < this.maxAttempts;

			this.log({
				level: retry ? "warn" : "error",
				message: retry ? "Step failed; it will be retried" : "Step failed",
				workerId: this.workerId,
				stepExecutionId: lease.stepExecutionId,
				attempt: attemptNo,
				errorCode: code,
				error: message,
			});
			return { type: "fail", error: message, errorCode: code, retry };
		}
	}

	private async runNode(node: WorkflowNode, definition: WorkflowDefinition, step: StepContext, attemptNo: number, leaseEndsAt: number): Promise<NodeResult> {
		// After the lease another worker may start the same step, so the node is
		// told to stop. Whether it does is up to the node.
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error("The job's lease expired")), Math.max(0, leaseEndsAt - Date.now()));

		try {
			return await this.executor.execute(node.kind, node.config, step.input, {
				runId: step.runId,
				nodeId: step.nodeId,
				attempt: attemptNo,
				// No attempt number in the key: a retry must look like the same request to the remote system.
				idempotencyKey: `${step.runId}:${step.nodeId}`,
				signal: controller.signal,
				scope: this.buildScope(definition, step),
				logger: this.logger,
			});
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * What the node's expressions can read: its own input, and the outputs of
	 * the nodes upstream of it. A node on another branch is not upstream, so
	 * its output is not visible even if that branch happens to have run first.
	 */
	private buildScope(definition: WorkflowDefinition, step: StepContext): ExpressionScope {
		const upstream = this.planner.ancestors(definition, step.nodeId);
		const outputs = new Map(step.outputs.map(({ nodeId, output }) => [nodeId, output]));
		const hasIncomingEdge = new Set(definition.edges.map((edge) => edge.to.nodeId));

		const scope: ExpressionScope = { input: step.input, trigger: step.triggerPayload, nodes: {} };

		for (const node of definition.nodes) {
			if (!upstream.has(node.id) || !outputs.has(node.id)) continue;
			const output = outputs.get(node.id);

			// `trigger` is what the trigger node produced (the payload after its
			// checks and defaults), not the raw payload the run was created with.
			if (!hasIncomingEdge.has(node.id)) scope.trigger = output;
			if (node.name !== undefined) scope.nodes[node.name] = { output };
		}
		return scope;
	}

	private toOutcome(definition: WorkflowDefinition, nodeId: string, result: NodeResult): StepOutcome {
		switch (result.type) {
			case "success": {
				const plan = this.planner.planNext(definition, nodeId, result.selectedPort);
				return {
					type: "complete",
					output: result.output,
					next: plan.next.map((next) => ({ nodeId: next, input: result.output })),
					skippedNodeIds: plan.skipped,
				};
			}
			case "skipped": {
				// A node that did not run has no output to pass on, so nothing downstream runs either.
				const plan = this.planner.planNext(definition, nodeId, null);
				return { type: "complete", status: "skipped", output: null, next: [], skippedNodeIds: plan.skipped };
			}
			case "wait":
				throw new TinyFlowError("WAIT_UNSUPPORTED", "The node asked to wait, which is not supported yet");
		}
	}

	/** A pause that `stop()` can cut short. */
	private sleep(ms: number): Promise<void> {
		if (this.stopping) return Promise.resolve();

		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.wake = null;
				resolve();
			};
			const timer = setTimeout(done, ms);
			this.wake = done;
		});
	}
}

// The definition was validated when it was published, but it is read back
// from a JSONB column; checking its shape again costs little and turns a
// corrupted row into a clear terminal error instead of a TypeError.
function parseDefinition(definition: unknown): WorkflowDefinition {
	const parsed = WorkflowDefinitionSchema.safeParse(definition);
	if (!parsed.success) {
		throw new TinyFlowError("WORKFLOW_INVALID", `Stored workflow definition is invalid: ${formatConfigIssues(parsed.error.issues)}`);
	}
	return parsed.data;
}

// Structural rather than `instanceof`, so that it keeps working when two copies of the database package are loaded.
function isFencingError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "FENCING_VIOLATION";
}
