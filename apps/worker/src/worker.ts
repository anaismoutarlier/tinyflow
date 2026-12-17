import { randomUUID } from "node:crypto";
import type {
	BeginAttemptOptions,
	BegunAttempt,
	CompleteStepParams,
	FailStepParams,
	FailStepResult,
	Job,
	Lease,
	ParkStepParams,
	ParkStepResult,
	RenewedLease,
	RunCredential,
	StepContext,
	StepLogInput,
} from "@tinyflow/database";
import type { OpeningKey } from "@tinyflow/credentials/open";
import {
	GraphPlanner,
	NodeExecutor,
	classifyError,
	formatConfigIssues,
	resolveRetryPolicy,
	retryDelayMs,
	sanitizeErrorMessage,
	shouldRetry,
	type ErrorClassification,
	type NodeRegistry,
} from "@tinyflow/engine";
import type { ExpressionScope } from "@tinyflow/expressions";
import {
	DEFAULT_RETRY_POLICY,
	NodeConfigError,
	TinyFlowError,
	WorkflowDefinitionSchema,
	type ErrorCategory,
	type NodeLogger,
	type NodeResult,
	type RetryPolicy,
	type WorkflowDefinition,
	type WorkflowNode,
} from "@tinyflow/schemas";
import { createStepCredentials, scrubError, scrubRecord, scrubResult, scrubText, type StepCredentials } from "./credentials.js";
import { createWorkerLog, type WorkerLog } from "./logger.js";
import { StepLog } from "./stepLog.js";

export type { WorkerLog, WorkerLogEntry } from "./logger.js";

/**
 * The part of the database the worker uses. `DatabaseClient` implements it;
 * tests substitute an in-memory fake.
 */
export interface WorkerStore {
	claimJob(workerId: string, leaseSeconds: number): Promise<Job | null>;
	renewLease(lease: Lease, leaseSeconds: number): Promise<RenewedLease | null>;
	beginAttempt(lease: Lease, options?: BeginAttemptOptions): Promise<BegunAttempt | null>;
	loadStepContext(stepExecutionId: string): Promise<StepContext>;
	completeStep(params: CompleteStepParams): Promise<void>;
	failStep(params: FailStepParams): Promise<FailStepResult>;
	parkStep(params: ParkStepParams): Promise<ParkStepResult>;
	appendStepLogs(stepExecutionId: string, attemptNo: number, records: StepLogInput[]): Promise<void>;
	/** The credential of this name among the credentials of the owner of the run, with its sealed secret, or null (decision F30). */
	credentialForRun(runId: string, name: string): Promise<RunCredential | null>;
}

/** How many attempts of one step may be lost with their worker before the step fails (decision F18). */
export const DEFAULT_MAX_ABANDONED_ATTEMPTS = 3;

/** How long a run may live, counted from its creation: 30 days (decision F19). */
export const DEFAULT_RUN_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** How many jobs a worker holds at a time (decision F11). */
export const DEFAULT_CONCURRENCY = 5;

/** The longest one attempt of a step may take: 5 minutes (decision F20). */
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 5 * 60 * 1000;

/** How long a worker that is asked to stop waits for the jobs it holds: 30 seconds. */
export const DEFAULT_SHUTDOWN_GRACE_MS = 30 * 1000;

export interface WorkerOptions {
	store: WorkerStore;
	registry: NodeRegistry;
	/** Where records logged by nodes go. */
	logger: NodeLogger;
	/** Where the worker's own messages go. Default: JSON lines on stdout. */
	log?: WorkerLog;
	/** Must be unique among running workers. Default: a random id. */
	workerId?: string;
	/**
	 * How long a claimed job is protected from other workers. The worker renews
	 * the lease every third of it for as long as the node of the job runs.
	 * Default: 30.
	 */
	leaseSeconds?: number;
	/** How many jobs the worker holds at a time, each with a lease of its own. A whole number, 1 or more. Default: 5. */
	concurrency?: number;
	/**
	 * The longest one attempt of a step may take, in milliseconds. A node that
	 * runs longer is told to stop, and the attempt fails as a `timeout`.
	 * Default: 5 minutes.
	 */
	attemptTimeoutMs?: number;
	/**
	 * How long `stop()` waits for the jobs in hand, in milliseconds, before it
	 * lets them go. Default: 30 seconds.
	 */
	shutdownGraceMs?: number;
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
	/**
	 * The private key that opens a credential (decision F26). Null, the
	 * default, for a worker that has none: it runs every step that names no
	 * credential, and fails one that does with CREDENTIALS_NOT_CONFIGURED.
	 */
	credentialsKey?: OpeningKey | null;
}

type StepOutcome =
	| ({ type: "complete" } & Pick<CompleteStepParams, "status" | "output" | "next" | "skippedNodeIds">)
	| ({ type: "wait" } & Pick<ParkStepParams, "output" | "delayMs" | "resumeAt">)
	| { type: "fail"; error: string; errorCode: string; errorCategory: ErrorCategory; retryDelayMs: number | undefined };

/** A job the worker holds: claimed, and not yet recorded or let go. */
interface HeldJob {
	lease: Lease;
	/**
	 * When the claim was sent, on this machine's clock. The lease is counted
	 * from then, so that it ends here no later than in the database.
	 */
	claimedAt: number;
	/**
	 * Aborted when the node of the job must stop: the lease is lost, a cancel
	 * was requested, the attempt took too long, or the worker is stopping. The
	 * reason says which.
	 */
	controller: AbortController;
	/**
	 * The log of the attempt (decision F22), from when the attempt has begun:
	 * what its node logs, and what the worker says about the attempt.
	 */
	stepLog?: StepLog;
}

/**
 * Why a job was let go while its node ran: the lease is lost or has ended, or
 * the worker is stopping. Nothing is recorded for the step, not even a
 * failure: it is, or soon will be, another worker's.
 */
class JobGivenUp extends Error {
	constructor(message: string) {
		super(message);
		this.name = "JobGivenUp";
	}
}

/** The longest delay a timer takes: above it, Node.js fires the timer at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The message for a job that another worker has, or that is gone: the same whether a renewal or a write found it out. */
const LEASE_LOST = "Worker no longer holds the job; its result was dropped";

const noop = () => {};

/**
 * Claims jobs from the queue and executes the workflow steps they stand for.
 *
 * One step goes through these storage calls, each its own transaction:
 *
 *   claimJob      take a job; the lease keeps other workers away
 *   beginAttempt  record that execution starts (and learn the attempt number)
 *   — execute the node; while it runs, nothing is written but —
 *   renewLease    keep the job, every third of the lease (decision F20)
 *   completeStep  store the result and schedule what follows, or
 *   failStep      store the failure and schedule a retry or fail the run, or
 *   parkStep      store the result of a node that asked to wait, until its time
 *
 * A step that waited (decision F21) comes back as a job when its time has
 * come. `beginAttempt` says so, and the step is finished with the output it
 * had: its node is not executed a second time, no attempt is recorded, and
 * what follows is scheduled as for any step. A step that cannot continue
 * then, because its node is gone from the workflow, fails for good.
 *
 * A renewal is also how the worker hears of what happened to the job while
 * its node ran. The lease is lost: the node is told to stop and nothing is
 * recorded, because the step is another worker's now. A cancel was requested
 * for the run: the node is told to stop and the step fails as `canceled`.
 * The database cannot be reached: the renewal is tried again until the lease
 * ends on this machine's clock, then the node is told to stop and nothing is
 * recorded. An attempt also has a longest time of its own, after which the
 * node is told to stop and the step fails as a `timeout`.
 *
 * The worker holds up to `concurrency` jobs at a time (decision F11), each
 * with its own renewals.
 *
 * An attempt has a log (decisions F15 and F22): what its node logs, and what
 * the worker decides about it (a retry and its time, a wait and its end, a
 * failure, a cancel, a lost job). The records go to stdout as before, and
 * to the database in batches, each a storage call of its own
 * (`appendStepLogs`): with every renewal that kept the lease, before the
 * result, and once more when the worker is done with the job. An attempt
 * whose worker dies keeps the batches that were written. A batch that cannot
 * be written is reported on stdout and never changes what becomes of the
 * step. What the worker decides is written after the result it describes,
 * so a worker that dies between the two leaves the result without its record.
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
 * A step that names a credential (decisions C5, F30) gets a resolver in its
 * context: the credential is found by its name among those of the owner of
 * the run when the step runs, opened with the worker's key, and handed over
 * for a destination it is allowed for. The secrets a step opened are scrubbed
 * from its output, its error, and its log before they are stored.
 *
 * Non-guarantees: a node may ignore its signal. The worker does not wait for
 * such a node: it records what the step came to, or nothing, and whatever the
 * node answers later is dropped. The node itself goes on in this process
 * until it ends. And a lease can still be lost while its node runs, when the
 * renewals do not reach the database in time; the step is then started a
 * second time by another worker.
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
	private readonly concurrency: number;
	private readonly attemptTimeoutMs: number;
	private readonly shutdownGraceMs: number;
	private readonly maxAbandonedAttempts: number;
	private readonly runLifetimeMs: number;
	private readonly random: () => number;
	private readonly pollIntervalMs: number;
	private readonly errorBackoffMs: number;
	private readonly credentialsKey: OpeningKey | null;

	private loop: Promise<void> | null = null;
	private stopping = false;
	/** When `stop()` was called: the time given to the jobs in hand counts from then. */
	private stopAskedAt = 0;
	/** The jobs in hand, each with a promise that resolves when the worker is done with it. */
	private readonly inHand = new Map<HeldJob, Promise<void>>();
	/** No claim before this time: the pause after a storage error. */
	private pausedUntil = 0;
	/** The wait the loop is in, if any. */
	private waiting: { end: () => void; forWork: boolean } | null = null;

	constructor(options: WorkerOptions) {
		this.store = options.store;
		this.logger = options.logger;
		this.log = options.log ?? createWorkerLog();
		this.registry = options.registry;
		this.executor = new NodeExecutor(options.registry);
		this.workerId = options.workerId ?? `worker-${randomUUID()}`;
		this.leaseSeconds = options.leaseSeconds ?? 30;
		this.concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
		this.attemptTimeoutMs = options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
		this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
		this.maxAbandonedAttempts = options.maxAbandonedAttempts ?? DEFAULT_MAX_ABANDONED_ATTEMPTS;
		this.runLifetimeMs = options.runLifetimeMs ?? DEFAULT_RUN_LIFETIME_MS;
		this.random = options.random ?? Math.random;
		this.pollIntervalMs = options.pollIntervalMs ?? 100;
		this.errorBackoffMs = options.errorBackoffMs ?? 1000;
		this.credentialsKey = options.credentialsKey ?? null;

		// A worker that holds no job would claim none, and say nothing about it.
		if (!Number.isInteger(this.concurrency) || this.concurrency < 1) {
			throw new RangeError(`concurrency must be a whole number, 1 or more, got ${this.concurrency}`);
		}
	}

	/**
	 * Processes jobs until `stop()` is called, up to `concurrency` of them at
	 * a time. The returned promise resolves when the loop has ended and no job
	 * is in hand; it does not reject, because a storage error is logged and
	 * followed by a pause rather than ending the worker.
	 */
	start(): Promise<void> {
		if (!this.loop) {
			this.stopping = false;
			this.loop = this.run();
		}
		return this.loop;
	}

	/**
	 * Stops claiming jobs, and resolves once no job is in hand. The jobs in
	 * hand are given `shutdownGraceMs` to end and be recorded. One that takes
	 * longer is let go: its node is told to stop and nothing is recorded for
	 * it, so its lease runs out and another worker takes the step.
	 */
	async stop(): Promise<void> {
		if (!this.stopping) {
			this.stopping = true;
			this.stopAskedAt = Date.now();
		}
		this.waiting?.end();

		// Without a loop the jobs in hand are those of `runOnce()` calls that are still under way.
		if (this.loop) await this.loop;
		else await this.drain();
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
		const job = await this.claim();
		if (!job) return false;

		await this.hold(job, this.handle(job));
		return true;
	}

	private async run(): Promise<void> {
		this.log({ level: "info", message: "Worker started", workerId: this.workerId });

		while (!this.stopping) {
			const pause = this.pausedUntil - Date.now();
			if (pause > 0) {
				await this.wait(pause, false);
				continue;
			}
			if (this.inHand.size >= this.concurrency) {
				await this.wait(this.pollIntervalMs, true);
				continue;
			}

			try {
				const job = await this.claim();
				if (!job) {
					await this.wait(this.pollIntervalMs, true);
					continue;
				}
				// Not awaited: the loop goes on to the next job while this one is worked on.
				void this.hold(
					job,
					this.handle(job).catch((error) => this.storageFailed(error, job.lease)),
				);
			} catch (error) {
				this.storageFailed(error);
			}
		}

		await this.drain();
		this.log({ level: "info", message: "Worker stopped", workerId: this.workerId });
	}

	private async claim(): Promise<HeldJob | null> {
		// Taken before the claim so that the local idea of the lease ends no later than the database's.
		const claimedAt = Date.now();
		const job = await this.store.claimJob(this.workerId, this.leaseSeconds);
		if (!job) return null;

		const lease: Lease = { jobId: job.id, workerId: this.workerId, leaseToken: job.lease_token, stepExecutionId: job.step_execution_id };
		return { lease, claimedAt, controller: new AbortController() };
	}

	/** Counts a job as in hand until the work on it has ended, whichever way it ends. */
	private hold(job: HeldJob, work: Promise<void>): Promise<void> {
		const ended = work.finally(() => {
			this.inHand.delete(job);
			// There is room for a job again, and a step that was completed may have scheduled the next one.
			if (this.waiting?.forWork) this.waiting.end();
		});
		this.inHand.set(job, ended.then(noop, noop));
		return ended;
	}

	/**
	 * Works on a claimed job to its end: its step is recorded, or the job is
	 * let go. Rejects only when storage fails for a reason other than fencing.
	 */
	private async handle(job: HeldJob): Promise<void> {
		const { lease } = job;
		try {
			await this.process(job);
		} catch (error) {
			if (error instanceof JobGivenUp) {
				this.log({ level: "warn", message: error.message, workerId: this.workerId, jobId: lease.jobId, stepExecutionId: lease.stepExecutionId });
				job.stepLog?.note("warn", error.message);
				return;
			}
			if (!isFencingError(error)) throw error;
			// Another worker owns the step now and will record its own result.
			// Recording anything here, even a failure, would overwrite it.
			this.log({
				level: "warn",
				message: LEASE_LOST,
				workerId: this.workerId,
				jobId: lease.jobId,
				stepExecutionId: lease.stepExecutionId,
				error: sanitizeErrorMessage(error),
			});
			// Without the error: it names the worker that holds the job now.
			job.stepLog?.note("warn", LEASE_LOST);
		} finally {
			// What is left of the attempt's log, and what was said about its end.
			// The log of an attempt is not its result: it is written whoever holds the job.
			await job.stepLog?.close();
		}
	}

	/** The log of an attempt that has begun. A batch that cannot be written is the worker's to report, not the step's to fail for. */
	private openStepLog(lease: Lease, attemptNo: number): StepLog {
		return new StepLog(
			(records) => this.store.appendStepLogs(lease.stepExecutionId, attemptNo, records),
			({ error, records, kept }) =>
				this.log({
					level: "warn",
					message: kept ? "Step log could not be written; its records are kept for the next batch" : "Step log could not be written; its records were dropped",
					workerId: this.workerId,
					stepExecutionId: lease.stepExecutionId,
					attempt: attemptNo,
					records,
					error: sanitizeErrorMessage(error),
				}),
		);
	}

	/**
	 * A storage error in the loop, from a claim or from the work on a job: it
	 * is logged, and the loop claims nothing for a while. Jobs in hand go on.
	 */
	private storageFailed(error: unknown, lease?: Lease): void {
		const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
		this.log({
			level: "error",
			message: "Storage error; backing off",
			workerId: this.workerId,
			...(lease ? { jobId: lease.jobId, stepExecutionId: lease.stepExecutionId } : {}),
			...(typeof code === "string" ? { errorCode: code } : {}),
			error: sanitizeErrorMessage(error),
		});
		this.pausedUntil = Date.now() + this.errorBackoffMs;
	}

	/**
	 * The end of a shutdown: waits for the jobs in hand until the time given
	 * to them is over, then lets go of the ones that are left.
	 */
	private async drain(): Promise<void> {
		if (this.inHand.size === 0) return;

		let timer: ReturnType<typeof setTimeout> | undefined;
		const graceOver = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, Math.min(Math.max(0, this.stopAskedAt + this.shutdownGraceMs - Date.now()), MAX_TIMER_MS));
		});
		await Promise.race([Promise.all(this.inHand.values()), graceOver]);
		clearTimeout(timer);

		// Nothing is written for these: their leases run out, and another worker takes the steps.
		const letGo = [...this.inHand.values()];
		for (const job of this.inHand.keys()) {
			job.controller.abort(new JobGivenUp("Worker is stopping; the job was let go, for another worker to take when its lease has run out"));
		}
		// Not for long: a node that ignores its signal is not waited for.
		await Promise.all(letGo);
	}

	private async process(job: HeldJob): Promise<void> {
		const { lease } = job;
		const attempt = await this.store.beginAttempt(lease, { runLifetimeMs: this.runLifetimeMs });
		if (!attempt) return; // The run finished, or a cancel was requested, in the meantime; the job is gone.
		const { attemptNo } = attempt;

		// There is an attempt to keep a log for from here on.
		const stepLog = this.openStepLog(lease, attemptNo);
		job.stepLog = stepLog;

		// Storage errors from here on are deliberately not caught by `execute`:
		// neither a step whose data could not be read nor a result that could
		// not be written must be turned into a failure of the step.
		let outcome: StepOutcome;
		if (attempt.resume) {
			outcome = await this.finishWait(lease, attempt.resume.output);
			// For the log of the step only: a wait that went as asked is nothing the worker's output reports.
			stepLog.note("info", "Step continues; its wait is over");
		} else {
			outcome = await this.execute(job, attempt);
		}

		// Before the result (decision F22): once the result is stored, the next
		// step may begin, and its records must come after these.
		await stepLog.flush();

		if (outcome.type === "complete") {
			const { type: _type, ...result } = outcome;
			await this.store.completeStep({ ...lease, attemptNo, ...result });
			return;
		}

		if (outcome.type === "wait") {
			const { type: _type, ...wait } = outcome;
			const parked = await this.store.parkStep({ ...lease, attemptNo, ...wait, runLifetimeMs: this.runLifetimeMs });

			if (parked.status === "waiting") {
				stepLog.note("info", "Step waits; it continues when its time has come", { resumeAt: parked.resumeAt.toISOString() });
			}
			// The database's answer, as for a retry: it begins no wait that would end after the run.
			if (parked.status === "expired") {
				const failure = { errorCode: "RUN_LIFETIME_EXCEEDED", errorCategory: "expired", error: "The step asked to wait until after the end of the run's lifetime" };
				this.log({ level: "error", message: "Step failed", workerId: this.workerId, stepExecutionId: lease.stepExecutionId, attempt: attemptNo, ...failure });
				stepLog.note("error", "Step failed", failure);
			}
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

		// What the worker's output says of the step, and the log of the step
		// with it: the same, without what the log of a step already knows.
		const about = { workerId: this.workerId, stepExecutionId: lease.stepExecutionId, attempt: attemptNo };

		// A cancel that went as asked is no error of the worker's.
		if (outcome.errorCategory === "canceled") {
			const canceled = { errorCode: outcome.errorCode, errorCategory: outcome.errorCategory };
			this.log({ level: "info", message: "Step stopped; its run was canceled", ...about, ...canceled });
			stepLog.note("info", "Step stopped; its run was canceled", canceled);
			return;
		}

		// After the write: whether the step is tried again is the database's
		// answer. It schedules no retry that would come after the end of the
		// run, and none for a run that is being canceled.
		const level = retryAt ? "warn" : "error";
		const message = retryAt ? "Step failed; it will be retried" : "Step failed";
		const failure = {
			errorCode: outcome.errorCode,
			errorCategory: outcome.errorCategory,
			error: outcome.error,
			...(retryAt ? { retryAt: retryAt.toISOString() } : {}),
		};
		this.log({ level, message, ...about, ...failure });
		stepLog.note(level, message, failure);
	}

	/**
	 * Runs the step's node and decides what to record. Every failure of the
	 * step becomes an outcome. It throws in two cases, and nothing is recorded
	 * for either: the step's data cannot be read, which is a failure of
	 * storage (decision F40), or the job was let go while its node ran.
	 */
	private async execute(job: HeldJob, attempt: BegunAttempt): Promise<StepOutcome> {
		const { lease } = job;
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

		// The credentials of this attempt: what its node may ask for, and what must not be stored (decision F30).
		const credentials = createStepCredentials(this.store, this.credentialsKey, step.runId);

		// Until the node is known, the policy of a kind that states none: one attempt.
		let policy = DEFAULT_RETRY_POLICY;
		try {
			const definition = parseDefinition(step.definition);
			const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
			if (!node) {
				throw new TinyFlowError("WORKFLOW_INVALID", `Node ${step.nodeId} is not part of the workflow`, { category: "configuration" });
			}
			policy = this.retryPolicyOf(node);

			const result = scrubResult(await this.runNode(node, definition, step, attemptNo, job, credentials), credentials.secrets());
			return this.toOutcome(definition, node.id, result);
		} catch (error) {
			// Not a failure of the step: the step is not this worker's to record any more.
			if (error instanceof JobGivenUp) throw error;

			// What the policy has seen: the attempts since the latest retry (decision F55), without the ones that were lost with their worker.
			const attemptsUsed = attemptNo - attempt.attemptsBeforeRetry - abandonedAttempts;
			// Scrubbed before the message is cut, and once more after: nothing of a secret reaches the record.
			const secrets = credentials.secrets();
			const classification = classifyError(scrubError(error, secrets));
			classification.message = scrubText(classification.message, secrets);
			const retry = shouldRetry(policy, classification.category, attemptsUsed);
			// What the other side asked to wait makes the wait of a retry longer. It never causes one (decision F46).
			return { ...failureOf(classification), retryDelayMs: retry ? retryDelayMs(policy, attemptsUsed, this.random, classification.retryAfterMs) : undefined };
		}
	}

	/**
	 * Finishes a step that waited and whose time has come (decision F21): what
	 * follows it is planned from the output its node produced when it asked to
	 * wait. The node is not executed, so there is nothing to keep a lease for
	 * and nothing a retry could do better: a step that cannot continue fails
	 * for good, on the attempt that asked to wait. The life of the run and the
	 * attempts that were lost before the wait are not held against it.
	 *
	 * Throws, like `execute`, when the step's data cannot be read.
	 */
	private async finishWait(lease: Lease, output: unknown): Promise<StepOutcome> {
		const step = await this.store.loadStepContext(lease.stepExecutionId);

		try {
			const definition = parseDefinition(step.definition);
			const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
			if (!node) {
				throw new TinyFlowError("WORKFLOW_INVALID", `Node ${step.nodeId} is not part of the workflow`, { category: "configuration" });
			}
			const kind = this.registry.get(node.kind);
			if (!kind) {
				throw new NodeConfigError(`Unknown node kind "${node.kind}"`);
			}

			// Nothing records a port the node chose: a node that waits has one output port, or none (the executor refuses any other).
			const plan = this.planner.planNext(definition, node.id, kind.ports.outputs[0] ?? null);
			return {
				type: "complete",
				output,
				next: plan.next.map((next) => ({ nodeId: next, input: output })),
				skippedNodeIds: plan.skipped,
			};
		} catch (error) {
			return toFailure(error);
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

	/**
	 * Executes the node, for as long as the job is kept and no longer than an
	 * attempt may take. When the node is told to stop, what is thrown is why,
	 * not what the node made of it; a node that ignores its signal is not
	 * waited for.
	 */
	private async runNode(node: WorkflowNode, definition: WorkflowDefinition, step: StepContext, attemptNo: number, job: HeldJob, credentials: StepCredentials): Promise<NodeResult> {
		const { signal } = job.controller;
		// The worker is stopping, and let the job go before its node began.
		if (signal.aborted) throw signal.reason;

		let interrupt: () => void = noop;
		const interrupted = new Promise<never>((_resolve, reject) => {
			interrupt = () => reject(signal.reason);
		});
		signal.addEventListener("abort", interrupt, { once: true });

		const stopKeeping = this.keepLease(job);
		const limit = setTimeout(
			() => {
				const seconds = this.attemptTimeoutMs / 1000;
				job.controller.abort(new TinyFlowError("ATTEMPT_TIMEOUT", `The step ran for ${seconds} seconds, the longest an attempt may take, and was stopped`, { category: "timeout" }));
			},
			Math.min(this.attemptTimeoutMs, MAX_TIMER_MS),
		);

		// stdout keeps receiving every record (decision F15); the log of the attempt gets it too, for as long as the attempt lasts.
		// A secret the step has opened by then is scrubbed from the record first (decision F30).
		const { stepLog } = job;
		const logger: NodeLogger = {
			log: (record) => {
				const scrubbed = scrubRecord(record, credentials.secrets());
				this.logger.log(scrubbed);
				stepLog?.logger.log(scrubbed);
			},
		};

		try {
			const running = this.executor.execute(node.kind, node.config, step.input, {
				runId: step.runId,
				nodeId: step.nodeId,
				attempt: attemptNo,
				// No attempt number in the key: a retry must look like the same request to the remote system.
				idempotencyKey: `${step.runId}:${step.nodeId}`,
				signal,
				scope: this.buildScope(definition, step),
				logger,
				credentials: credentials.resolver,
			});
			// A node may answer long after it was told to stop. Nobody listens by then.
			running.catch(noop);

			return await Promise.race([running, interrupted]);
		} catch (error) {
			throw signal.aborted ? signal.reason : error;
		} finally {
			clearTimeout(limit);
			stopKeeping();
			signal.removeEventListener("abort", interrupt);
		}
	}

	/**
	 * Keeps the job while its node runs (decision F20): renews the lease every
	 * third of it, and aborts the job's signal when the job cannot be kept or
	 * a cancel was requested for its run. Returns what ends the keeping.
	 *
	 * The lease is counted on this machine's clock from when a renewal was
	 * sent, not from when it was answered: the database counted from some
	 * moment in between, so the lease ends here no later than there.
	 */
	private keepLease(job: HeldJob): () => void {
		const { lease, controller } = job;
		const leaseMs = this.leaseSeconds * 1000;
		const every = leaseMs / 3;

		let stopped = false;
		let renewTimer: ReturnType<typeof setTimeout> | undefined;
		let endTimer: ReturnType<typeof setTimeout> | undefined;

		const stop = () => {
			stopped = true;
			clearTimeout(renewTimer);
			clearTimeout(endTimer);
		};

		// Its own timer, so that a renewal that is never answered does not keep the node running past the lease.
		const endLeaseAt = (time: number) => {
			clearTimeout(endTimer);
			endTimer = setTimeout(
				() => controller.abort(new JobGivenUp("The job's lease ended before it could be renewed; the job was let go and its result was dropped")),
				Math.max(0, time - Date.now()),
			);
		};

		const renewIn = (ms: number) => {
			renewTimer = setTimeout(() => void renew(), Math.max(0, ms));
		};

		// One renewal at a time: the next is set up when this one has been answered.
		const renew = async () => {
			const sentAt = Date.now();
			let renewed: RenewedLease | null;
			try {
				renewed = await this.store.renewLease(lease, this.leaseSeconds);
			} catch (error) {
				if (stopped) return;
				this.log({
					level: "warn",
					message: "Lease renewal failed; it will be tried again",
					workerId: this.workerId,
					jobId: lease.jobId,
					stepExecutionId: lease.stepExecutionId,
					error: sanitizeErrorMessage(error),
				});
				// Until the lease ends on this machine's clock: the timer of that is still set.
				renewIn(Math.min(every, this.errorBackoffMs));
				return;
			}
			if (stopped) return;

			if (!renewed) {
				controller.abort(new JobGivenUp(LEASE_LOST));
			} else if (renewed.cancelRequested) {
				controller.abort(new TinyFlowError("ATTEMPT_CANCELED", "The run was canceled while this step was executing; the step was stopped", { category: "canceled" }));
			} else {
				endLeaseAt(sentAt + leaseMs);
				renewIn(sentAt + every - Date.now());
				// With each renewal (decision F22), and not waited for: a worker that
				// dies from here on leaves what its node logged so far. Only when the
				// job is kept: one that is let go writes its log at its end.
				void job.stepLog?.flush();
			}
		};

		// Whatever aborts the signal ends the keeping at once, before another timer can fire.
		controller.signal.addEventListener("abort", stop, { once: true });
		endLeaseAt(job.claimedAt + leaseMs);
		renewIn(job.claimedAt + every - Date.now());

		return () => {
			stop();
			controller.signal.removeEventListener("abort", stop);
		};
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
				// What follows is planned when the wait is over (`finishWait`): the workflow is read again then.
				return "delayMs" in result
					? { type: "wait", output: result.output, delayMs: result.delayMs }
					: { type: "wait", output: result.output, resumeAt: result.resumeAt };
		}
	}

	/**
	 * A wait of the loop that `stop()` cuts short. One for work is also cut
	 * short when a job in hand ends; the pause after a storage error is not.
	 */
	private wait(ms: number, forWork: boolean): Promise<void> {
		if (this.stopping) return Promise.resolve();

		return new Promise((resolve) => {
			const end = () => {
				clearTimeout(timer);
				this.waiting = null;
				resolve();
			};
			const timer = setTimeout(end, Math.min(ms, MAX_TIMER_MS));
			this.waiting = { end, forWork };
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
	return failureOf(classifyError(error));
}

function failureOf({ code, category, message }: ErrorClassification): StepOutcome & { type: "fail" } {
	return { type: "fail", error: message, errorCode: code, errorCategory: category, retryDelayMs: undefined };
}

// Structural rather than `instanceof`, so that it keeps working when two copies of the database package are loaded.
function isFencingError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "FENCING_VIOLATION";
}
