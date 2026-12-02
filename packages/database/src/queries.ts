import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import type { Job, Run, StepExecution } from "./schema.js";

export type { Job, Run, StepExecution, WorkflowVersion } from "./schema.js";

/** Longest error text the step_attempts.error column holds. */
const MAX_ERROR_LENGTH = 1000;

const ABANDONED_CODE = "ATTEMPT_ABANDONED";
const ABANDONED_MESSAGE = "The worker stopped before finishing this attempt (its lease expired)";

/**
 * Proof that a worker holds a job: the job, the worker, and the fencing token
 * the job had when the worker claimed it. Every write a worker makes on
 * behalf of a job presents this and is refused if the job has moved on.
 */
export interface Lease {
	jobId: string;
	workerId: string;
	leaseToken: number;
	stepExecutionId: string;
}

export interface CreateRunParams {
	workflowVersionId: string;
	triggerNodeId: string;
	triggerPayload: unknown;
}

export interface CompleteStepParams extends Lease {
	attemptNo: number;
	/** `skipped` records a step whose node decided not to run. Default: `succeeded`. */
	status?: "succeeded" | "skipped";
	output: unknown;
	/** Nodes to run next, each with the input it will receive. */
	next: Array<{ nodeId: string; input: unknown }>;
	/** Nodes that can no longer run (the branches that were not taken). */
	skippedNodeIds: string[];
}

export interface FailStepParams extends Lease {
	attemptNo: number;
	error: string;
	errorCode: string;
	/** When to run the step again. Omit for a failure that must not be retried. */
	retryAt?: Date;
}

/** Everything a worker needs to execute one step. */
export interface StepContext {
	stepExecutionId: string;
	runId: string;
	nodeId: string;
	input: unknown;
	triggerPayload: unknown;
	/** The definition the run executes, as stored: its published version, or its draft snapshot for a test run. */
	definition: unknown;
	/** Outputs of the steps of this run that have succeeded so far. */
	outputs: Array<{ nodeId: string; output: unknown }>;
}

/**
 * A worker tried to write on behalf of a job it no longer holds: its lease
 * expired and another worker claimed the job, or the job is already finished.
 * The write was rolled back. The worker must drop the work — another worker
 * owns the step now — and must not retry or record a failure.
 */
export class FencingError extends Error {
	readonly code = "FENCING_VIOLATION";
	readonly retryable = false;

	constructor(message: string) {
		super(message);
		this.name = "FencingError";
	}
}

/**
 * The durable job queue and step state machine.
 *
 * Delivery is at-least-once: a job stays in the table until the transaction
 * that records its step's result deletes it, so a worker that dies mid-step
 * leaves the job behind for another worker to claim once the lease expires.
 * What keeps "at least once" from turning into corrupted state:
 *
 * - Fencing. Claiming a job increments its lease_token. Every later write
 *   re-reads the job FOR UPDATE and requires the same worker and token, so a
 *   worker that was presumed dead cannot overwrite its successor.
 * - One transaction per transition. A step's result, its attempt record, the
 *   removal of its job, and the creation of the next steps and their jobs
 *   commit together or not at all.
 * - Uniqueness. One step per (run, node), one job per step, one attempt per
 *   number (migration 003), so a repeated transition cannot duplicate work.
 *
 * Lock order is always run row, then job row. Two branches of one run that
 * finish at the same moment are serialized by the run lock, which is what
 * makes "is this the last unfinished step?" safe to ask.
 */
export class DatabaseClient {
	constructor(private pool: Pool) {}

	async query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
		return this.pool.query<T>(text, params);
	}

	async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const result = await fn(client);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			// If the rollback fails too, the connection is broken; the original error is the one to report.
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	/**
	 * Creates a run of a published version, the step for its trigger node, and
	 * the job for that step. The payload becomes the trigger step's input.
	 */
	async createRun(params: CreateRunParams): Promise<{ runId: string; stepExecutionId: string }> {
		return this.transaction(async (client) => {
			const payload = toJson(params.triggerPayload);

			// The run's workflow is read from the version, so the two cannot disagree.
			const run = await client.query<{ id: string }>(
				`
				INSERT INTO runs (workflow_id, workflow_version_id, trigger_payload_json, status)
				SELECT v.workflow_id, v.id, $2::jsonb, 'queued'
				FROM workflow_versions v
				WHERE v.id = $1
				RETURNING id
				`,
				[params.workflowVersionId, payload],
			);
			if (run.rows.length === 0) {
				throw new Error(`Workflow version ${params.workflowVersionId} not found`);
			}
			const runId = run.rows[0].id;

			const step = await client.query<{ id: string }>(
				"INSERT INTO step_executions (run_id, node_id, status, input_json) VALUES ($1, $2, 'pending', $3::jsonb) RETURNING id",
				[runId, params.triggerNodeId, payload],
			);
			const stepExecutionId = step.rows[0].id;

			await client.query("INSERT INTO jobs (step_execution_id) VALUES ($1)", [stepExecutionId]);

			return { runId, stepExecutionId };
		});
	}

	/**
	 * Claims one job that is due and not leased, or returns null.
	 *
	 * FOR UPDATE SKIP LOCKED lets concurrent workers each take a different job
	 * instead of queueing behind the same row. A job whose lease has expired is
	 * claimable again; that is the crash recovery path. The incremented
	 * lease_token is the fencing token for everything the worker does next.
	 */
	async claimJob(workerId: string, leaseSeconds: number = 30): Promise<Job | null> {
		const result = await this.pool.query<Job>(
			`
			WITH claim AS (
				SELECT id
				FROM jobs
				WHERE available_at <= NOW()
					AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
				ORDER BY available_at, id
				LIMIT 1
				FOR UPDATE SKIP LOCKED
			)
			UPDATE jobs AS j
			SET claimed_by = $1,
				lease_expires_at = NOW() + make_interval(secs => $2),
				lease_token = j.lease_token + 1
			FROM claim
			WHERE j.id = claim.id
			RETURNING j.*
			`,
			[workerId, leaseSeconds],
		);

		return result.rows[0] ?? null;
	}

	/**
	 * Records that a worker is about to execute a step and returns the attempt
	 * number, or null if there is nothing to execute (the run has finished in
	 * the meantime; the job is removed).
	 *
	 * An attempt that is still marked running at this point belongs to a worker
	 * that died: it is closed as abandoned, and this attempt is numbered after
	 * it. Crashes therefore count towards the attempt limit, which stops a step
	 * that kills its worker from being retried forever.
	 */
	async beginAttempt(lease: Lease): Promise<{ attemptNo: number } | null> {
		return this.transaction(async (client) => {
			const run = await this.lockRun(client, lease);
			await this.assertLease(client, lease);

			const step = await client.query<Pick<StepExecution, "status">>("SELECT status FROM step_executions WHERE id = $1", [lease.stepExecutionId]);
			const stepFinished = ["succeeded", "skipped", "failed_terminal"].includes(step.rows[0].status);

			if (isFinished(run.status) || stepFinished) {
				await client.query("DELETE FROM jobs WHERE id = $1", [lease.jobId]);
				if (isFinished(run.status)) {
					await this.settleUnfinishedSteps(client, run.id);
				}
				return null;
			}

			await client.query(
				`
				UPDATE step_attempts
				SET status = 'failed_retryable', error_code = $2, error = $3, finished_at = NOW()
				WHERE step_execution_id = $1 AND status = 'running'
				`,
				[lease.stepExecutionId, ABANDONED_CODE, ABANDONED_MESSAGE],
			);

			const attempt = await client.query<{ attempt_no: number }>(
				`
				INSERT INTO step_attempts (step_execution_id, attempt_no, status, started_at, lease_token)
				SELECT $1, COALESCE(MAX(attempt_no), 0) + 1, 'running', NOW(), $2
				FROM step_attempts
				WHERE step_execution_id = $1
				RETURNING attempt_no
				`,
				[lease.stepExecutionId, lease.leaseToken],
			);

			await client.query("UPDATE step_executions SET status = 'running', updated_at = NOW() WHERE id = $1", [lease.stepExecutionId]);
			await client.query("UPDATE runs SET status = 'running', started_at = COALESCE(started_at, NOW()) WHERE id = $1 AND status = 'queued'", [run.id]);

			return { attemptNo: attempt.rows[0].attempt_no };
		});
	}

	/** Loads what a worker needs to execute a step. Read-only. */
	async loadStepContext(stepExecutionId: string): Promise<StepContext> {
		// A run has a published version or a draft snapshot, never both (migration 004),
		// so exactly one of the two joins finds a row.
		const step = await this.pool.query<{
			id: string;
			run_id: string;
			node_id: string;
			input_json: unknown;
			trigger_payload_json: unknown;
			definition_json: unknown;
		}>(
			`
			SELECT s.id, s.run_id, s.node_id, s.input_json, r.trigger_payload_json,
				COALESCE(v.definition_json, d.definition_json) AS definition_json
			FROM step_executions s
			JOIN runs r ON r.id = s.run_id
			LEFT JOIN workflow_versions v ON v.id = r.workflow_version_id
			LEFT JOIN draft_snapshots d ON d.id = r.draft_snapshot_id
			WHERE s.id = $1
			`,
			[stepExecutionId],
		);

		const row = step.rows[0];
		if (!row) {
			throw new Error(`Step execution ${stepExecutionId} not found`);
		}

		// An output never changes once its step has succeeded, so reading without a lock is safe.
		const outputs = await this.pool.query<{ node_id: string; output_json: unknown }>(
			"SELECT node_id, output_json FROM step_executions WHERE run_id = $1 AND status = 'succeeded' ORDER BY created_at, id",
			[row.run_id],
		);

		return {
			stepExecutionId: row.id,
			runId: row.run_id,
			nodeId: row.node_id,
			input: row.input_json,
			triggerPayload: row.trigger_payload_json,
			definition: row.definition_json,
			outputs: outputs.rows.map((output) => ({ nodeId: output.node_id, output: output.output_json })),
		};
	}

	/**
	 * Records a step's result and schedules what follows, atomically.
	 *
	 * Either all of it is committed — output stored, attempt closed, job
	 * removed, next steps and their jobs created, untaken branches marked
	 * skipped, run marked succeeded if nothing is left — or, if the worker no
	 * longer holds the job, none of it (FencingError).
	 */
	async completeStep(params: CompleteStepParams): Promise<void> {
		return this.transaction(async (client) => {
			const run = await this.lockRun(client, params);
			await this.assertLease(client, params);

			await client.query("UPDATE step_executions SET status = $2, output_json = $3::jsonb, updated_at = NOW() WHERE id = $1", [
				params.stepExecutionId,
				params.status ?? "succeeded",
				toJson(params.output),
			]);
			await this.finishAttempt(client, params, "succeeded", null, null);
			await client.query("DELETE FROM jobs WHERE id = $1", [params.jobId]);

			// A run that already failed (a sibling branch hit a terminal error while
			// this step was executing) keeps this step's result but goes no further.
			if (run.status !== "running") return;

			for (const { nodeId, input } of params.next) {
				const created = await client.query<{ id: string }>(
					`
					INSERT INTO step_executions (run_id, node_id, status, input_json)
					VALUES ($1, $2, 'pending', $3::jsonb)
					ON CONFLICT (run_id, node_id) DO NOTHING
					RETURNING id
					`,
					[run.id, nodeId, toJson(input)],
				);
				// No row back means the step already exists, and so does (or did) its job.
				if (created.rows.length > 0) {
					await client.query("INSERT INTO jobs (step_execution_id) VALUES ($1)", [created.rows[0].id]);
				}
			}

			for (const nodeId of params.skippedNodeIds) {
				await client.query("INSERT INTO step_executions (run_id, node_id, status) VALUES ($1, $2, 'skipped') ON CONFLICT (run_id, node_id) DO NOTHING", [
					run.id,
					nodeId,
				]);
			}

			await client.query(
				`
				UPDATE runs
				SET status = 'succeeded', finished_at = NOW()
				WHERE id = $1
					AND status = 'running'
					AND NOT EXISTS (
						SELECT 1 FROM step_executions
						WHERE run_id = $1 AND status IN ('pending', 'running', 'failed_retryable')
					)
				`,
				[run.id],
			);
		});
	}

	/**
	 * Records a failed attempt, atomically.
	 *
	 * With `retryAt` the job is released and becomes claimable again at that
	 * time. Without it the failure is terminal: the step and the run fail, and
	 * every step of the run that has not finished is settled so that nothing
	 * is left waiting on a run that is over.
	 */
	async failStep(params: FailStepParams): Promise<void> {
		return this.transaction(async (client) => {
			const run = await this.lockRun(client, params);
			await this.assertLease(client, params);

			// There is no point retrying a step of a run that is already over.
			const retryAt = isFinished(run.status) ? undefined : params.retryAt;
			const status = retryAt ? "failed_retryable" : "failed_terminal";

			await this.finishAttempt(client, params, status, params.error.slice(0, MAX_ERROR_LENGTH), params.errorCode);
			await client.query("UPDATE step_executions SET status = $2, updated_at = NOW() WHERE id = $1", [params.stepExecutionId, status]);

			if (retryAt) {
				await client.query("UPDATE jobs SET claimed_by = NULL, lease_expires_at = NULL, available_at = $2 WHERE id = $1", [params.jobId, retryAt]);
				return;
			}

			await client.query("DELETE FROM jobs WHERE id = $1", [params.jobId]);

			if (!isFinished(run.status)) {
				await client.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [run.id]);
				await this.settleUnfinishedSteps(client, run.id);
			}
		});
	}

	async close(): Promise<void> {
		await this.pool.end();
	}

	/**
	 * Locks the run a step belongs to for the rest of the transaction.
	 * Always called first, before the job row is locked.
	 */
	private async lockRun(client: PoolClient, lease: Lease): Promise<Pick<Run, "id" | "status">> {
		const result = await client.query<Pick<Run, "id" | "status">>(
			`
			SELECT id, status
			FROM runs
			WHERE id = (SELECT run_id FROM step_executions WHERE id = $1)
			FOR UPDATE
			`,
			[lease.stepExecutionId],
		);

		if (result.rows.length === 0) {
			// The run was deleted, and its steps and jobs with it.
			throw new FencingError(`Job ${lease.jobId} no longer exists`);
		}
		return result.rows[0];
	}

	/**
	 * The fencing check. Locks the job row, so the answer stays true until the
	 * transaction ends. Only the token decides, not the clock: an expired lease
	 * that nobody else has claimed is still this worker's to finish.
	 */
	private async assertLease(client: PoolClient, lease: Lease): Promise<void> {
		const result = await client.query<Pick<Job, "claimed_by" | "lease_token">>("SELECT claimed_by, lease_token FROM jobs WHERE id = $1 FOR UPDATE", [
			lease.jobId,
		]);

		const job = result.rows[0];
		if (!job) {
			throw new FencingError(`Job ${lease.jobId} no longer exists; its step was already finished`);
		}
		if (job.claimed_by !== lease.workerId || job.lease_token !== lease.leaseToken) {
			throw new FencingError(
				`Job ${lease.jobId} is no longer held by ${lease.workerId} with token ${lease.leaseToken} ` +
					`(now ${job.claimed_by ?? "unclaimed"}, token ${job.lease_token})`,
			);
		}
	}

	private async finishAttempt(
		client: PoolClient,
		params: Lease & { attemptNo: number },
		status: "succeeded" | "failed_retryable" | "failed_terminal",
		error: string | null,
		errorCode: string | null,
	): Promise<void> {
		const result = await client.query(
			`
			UPDATE step_attempts
			SET status = $3, error = $4, error_code = $5, finished_at = NOW()
			WHERE step_execution_id = $1 AND attempt_no = $2
			`,
			[params.stepExecutionId, params.attemptNo, status, error, errorCode],
		);

		if (result.rowCount !== 1) {
			throw new Error(`Attempt ${params.attemptNo} of step ${params.stepExecutionId} was never started`);
		}
	}

	/**
	 * Called once a run is over. Removes the jobs nobody is working on and
	 * closes the steps they belonged to: a step that never ran becomes
	 * skipped; a step that ran without succeeding (waiting for a retry, or
	 * abandoned by a dead worker) becomes failed_terminal.
	 *
	 * A job with a live lease is left alone. Its worker is in the middle of the
	 * step, will find the run finished at its next write, and settles it then.
	 */
	private async settleUnfinishedSteps(client: PoolClient, runId: string): Promise<void> {
		await client.query(
			`
			DELETE FROM jobs j
			USING step_executions s
			WHERE j.step_execution_id = s.id
				AND s.run_id = $1
				AND (j.claimed_by IS NULL OR j.lease_expires_at < NOW())
			`,
			[runId],
		);

		await client.query(
			`
			UPDATE step_attempts a
			SET status = 'failed_terminal', error_code = $2, error = $3, finished_at = NOW()
			FROM step_executions s
			WHERE a.step_execution_id = s.id
				AND s.run_id = $1
				AND a.status = 'running'
				AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.step_execution_id = s.id)
			`,
			[runId, ABANDONED_CODE, ABANDONED_MESSAGE],
		);

		await client.query(
			`
			UPDATE step_executions s
			SET status = CASE WHEN s.status = 'pending' THEN 'skipped' ELSE 'failed_terminal' END, updated_at = NOW()
			WHERE s.run_id = $1
				AND s.status IN ('pending', 'running', 'failed_retryable')
				AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.step_execution_id = s.id)
			`,
			[runId],
		);
	}
}

function isFinished(runStatus: string): boolean {
	return runStatus === "succeeded" || runStatus === "failed" || runStatus === "canceled";
}

// Always serialized here and cast to jsonb in the query. Left to the driver, an
// array would be sent as a PostgreSQL array and a string as invalid JSON.
// undefined is stored as SQL NULL.
function toJson(value: unknown): string | null {
	return value === undefined ? null : JSON.stringify(value);
}
