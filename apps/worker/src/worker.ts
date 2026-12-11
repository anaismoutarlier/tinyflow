import { randomUUID } from "node:crypto";
import type { BeginAttemptOptions, BegunAttempt, CompleteStepParams, FailStepParams, FailStepResult, Job, Lease, StepContext } from "@tinyflow/database";
import {
	GraphPlanner,
	NodeExecutor,
	classifyError,
	formatConfigIssues,
	resolveRetryPolicy,
	retryDelayMs,
	sanitizeErrorMessage,
	shouldRetry,
	type NodeRegistry,
} from "@tinyflow/engine";
import type { ExpressionScope } from "@tinyflow/expressions";
import {
	DEFAULT_RETRY_POLICY,
	TinyFlowError,
	WorkflowDefinitionSchema,
	type ErrorCategory,
	type NodeLogger,
	type NodeResult,
	type RetryPolicy,
	type WorkflowDefinition,
	type WorkflowNode,
} from "@tinyflow/schemas";
import { createWorkerLog, type WorkerLog } from "./logger.js";

export type { WorkerLog, WorkerLogEntry } from "./logger.js";

/**
 * The part of the database the worker uses. `DatabaseClient` implements it;
 * tests substitute an in-memory fake.
 */
export interface WorkerStore {
	claimJob(workerId: string, leaseSeconds: number): Promise<Job | null>;
	beginAttempt(lease: Lease, options?: BeginAttemptOptions): Promise<BegunAttempt | null>;
	loadStepContext(stepExecutionId: string): Promise<StepContext>;
	completeStep(params: CompleteStepParams): Promise<void>;
	failStep(params: FailStepParams): Promise<FailStepResult>;
}

/** How many attempts of one step may be lost with their worker before the step fails (decision F18). */
export const DEFAULT_MAX_ABANDONED_ATTEMPTS = 3;

/** How long a run may live, counted from its creation: 30 days (decision F19). */
export const DEFAULT_RUN_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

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
	/**
	 * How many attempts of one step may be lost with their worker. The step
	 * fails when it is begun after that many. Default: 3.
	 */
	maxAbandonedAttempts?: number;
	/** How long a run may live, in milliseconds from its creation. Default: 30 days. */
	runLifetimeMs?: number;
	/** The source of the jitter of a retry: a number in [0, 1), like Math.random, which is the default. */
	random?: () => number;
	/** How long to wait when the queue is empty. Default: 100. */
	pollIntervalMs?: number;
	/** How long to wait after a storage error. Default: 1000. */
	errorBackoffMs?: number;
}

type StepOutcome =
	| ({ type: "complete" } & Pick<CompleteStepParams, "status" | "output" | "next" | "skippedNodeIds">)
	| { type: "fail"; error: string; errorCode: string; errorCategory: ErrorCategory; retryDelayMs: number | undefined };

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
 * Whether a failed step is tried again is the answer of its retry policy to
 * the category of the error: the policy of the node's kind, with what the
 * node states over it. The worker hands the database a delay and not a time,
 * so the retry is scheduled on the database's clock whatever this machine's
 * clock says. An attempt that was lost with its worker is not counted against
 * the policy; such attempts have a limit of their own.
 *
 * The worker holds no state of its own between those calls, so it can die
 * at any point: the job is still in the queue and becomes claimable again
 * when the lease expires. The cost is that a step may execute more than
 * once (at-least-once), which is why nodes get a stable idempotency key.
 *
 * Non-guarantees: the lease is not renewed, so a node that runs longer than
 * `leaseSeconds` can be started a second time by another worker while the
 * first is still running (its signal is aborted at that point, but a node
 * may ignore the signal).
 */
export class WorkflowWorker {
	readonly workerId: string;

	private readonly store: WorkerStore;
	private readonly logger: NodeLogger;
	private readonly log: WorkerLog;
	private readonly registry: NodeRegistry;
	private readonly executor: NodeExecutor;
	private readonly planner = new GraphPlanner();

	private readonly leaseSeconds: number;
	private readonly maxAbandonedAttempts: number;
	private readonly runLifetimeMs: number;
	private readonly random: () => number;
	private readonly pollIntervalMs: number;
	private readonly errorBackoffMs: number;

	private loop: Promise<void> | null = null;
	private stopping = false;
	private wake: (() => void) | null = null;

	constructor(options: WorkerOptions) {
		this.store = options.store;
		this.logger = options.logger;
		this.log = options.log ?? createWorkerLog();
		this.registry = options.registry;
		this.executor = new NodeExecutor(options.registry);
		this.workerId = options.workerId ?? `worker-${randomUUID()}`;
		this.leaseSeconds = options.leaseSeconds ?? 30;
		this.maxAbandonedAttempts = options.maxAbandonedAttempts ?? DEFAULT_MAX_ABANDONED_ATTEMPTS;
		this.runLifetimeMs = options.runLifetimeMs ?? DEFAULT_RUN_LIFETIME_MS;
		this.random = options.random ?? Math.random;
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
		const attempt = await this.store.beginAttempt(lease, { runLifetimeMs: this.runLifetimeMs });
		if (!attempt) return; // The run finished, or a cancel was requested, in the meantime; the job is gone.
		const { attemptNo } = attempt;

		// Storage errors from here on are deliberately not caught by `execute`:
		// neither a step whose data could not be read nor a result that could
		// not be written must be turned into a failure of the step.
		const outcome = await this.execute(lease, attempt, leaseEndsAt);

		if (outcome.type === "complete") {
			const { type: _type, ...result } = outcome;
			await this.store.completeStep({ ...lease, attemptNo, ...result });
			return;
		}

		const { retryAt } = await this.store.failStep({
			...lease,
			attemptNo,
			error: outcome.error,
			errorCode: outcome.errorCode,
			errorCategory: outcome.errorCategory,
			retryDelayMs: outcome.retryDelayMs,
			runLifetimeMs: this.runLifetimeMs,
		});

		// After the write: whether the step is tried again is the database's
		// answer. It schedules no retry that would come after the end of the
		// run, and none for a run that is being canceled.
		this.log({
			level: retryAt ? "warn" : "error",
			message: retryAt ? "Step failed; it will be retried" : "Step failed",
			workerId: this.workerId,
			stepExecutionId: lease.stepExecutionId,
			attempt: attemptNo,
			errorCode: outcome.errorCode,
			errorCategory: outcome.errorCategory,
			error: outcome.error,
			...(retryAt ? { retryAt: retryAt.toISOString() } : {}),
		});
	}

	/**
	 * Runs the step's node and decides what to record. Every failure of the
	 * step becomes an outcome. It throws only when the step's data cannot be
	 * read: that is a failure of storage, and nothing is recorded for it
	 * (decision F40).
	 */
	private async execute(lease: Lease, attempt: BegunAttempt, leaseEndsAt: number): Promise<StepOutcome> {
		const { attemptNo, abandonedAttempts } = attempt;

		// Two refusals that come before anything of the step is read.
		if (attempt.runExpired) {
			return toFailure(new TinyFlowError("RUN_LIFETIME_EXCEEDED", "The run reached the end of its lifetime before this step could begin", { category: "expired" }));
		}
		// A step that takes its worker down with it must not be handed to the next worker forever.
		if (abandonedAttempts >= this.maxAbandonedAttempts) {
			return toFailure(
				new TinyFlowError("MAX_ATTEMPTS_EXCEEDED", `The worker was lost ${abandonedAttempts} times while it executed this step (limit: ${this.maxAbandonedAttempts}); the step is not started again`, {
					category: "abandoned",
				}),
			);
		}

		const step = await this.store.loadStepContext(lease.stepExecutionId);

		// Until the node is known, the policy of a kind that states none: one attempt.
		let policy = DEFAULT_RETRY_POLICY;
		try {
			const definition = parseDefinition(step.definition);
			const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
			if (!node) {
				throw new TinyFlowError("WORKFLOW_INVALID", `Node ${step.nodeId} is not part of the workflow`, { category: "configuration" });
			}
			policy = this.retryPolicyOf(node);

			const result = await this.runNode(node, definition, step, attemptNo, leaseEndsAt);
			return this.toOutcome(definition, node.id, result);
		} catch (error) {
			// What the policy has seen: the attempts of the trace without the ones that were lost with their worker.
			const attemptsUsed = attemptNo - abandonedAttempts;
			const failure = toFailure(error);
			const retry = shouldRetry(policy, failure.errorCategory, attemptsUsed);
			return { ...failure, retryDelayMs: retry ? retryDelayMs(policy, attemptsUsed, this.random) : undefined };
		}
	}

	/**
	 * The retry policy of a node: that of its kind, with what the node states
	 * over it. A kind that is not registered has no policy to give; the
	 * executor refuses the node with an error of its own.
	 */
	private retryPolicyOf(node: WorkflowNode): RetryPolicy {
		const resolved = resolveRetryPolicy(this.registry.get(node.kind)?.defaultRetry, node.retry);
		if (!resolved.ok) {
			// The validator refuses such a policy when a workflow is published, so this one was stored without that check.
			throw new TinyFlowError("WORKFLOW_INVALID", `The retry policy of node ${node.id} is invalid: ${resolved.message}`, { category: "configuration" });
		}
		return resolved.policy;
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
				throw new TinyFlowError("WAIT_UNSUPPORTED", "The node asked to wait, which is not supported yet", { category: "configuration" });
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
		throw new TinyFlowError("WORKFLOW_INVALID", `Stored workflow definition is invalid: ${formatConfigIssues(parsed.error.issues)}`, { category: "configuration" });
	}
	return parsed.data;
}

/** The failure of a step as it is recorded, without a retry: the caller adds one where the policy allows it. */
function toFailure(error: unknown): StepOutcome & { type: "fail" } {
	const { code, category, message } = classifyError(error);
	return { type: "fail", error: message, errorCode: code, errorCategory: category, retryDelayMs: undefined };
}

// Structural rather than `instanceof`, so that it keeps working when two copies of the database package are loaded.
function isFencingError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "FENCING_VIOLATION";
}
