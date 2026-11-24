import { Pool, Client, QueryResult, QueryResultRow } from 'pg';

export interface Job {
  id: string;
  step_execution_id: string;
  available_at: Date;
  claimed_by: string | null;
  lease_expires_at: Date | null;
  lease_token: number;
  created_at: Date;
}

export interface StepExecution {
  id: string;
  run_id: string;
  node_id: string;
  status: string;
  input_json: unknown;
  output_json: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface Run {
  id: string;
  workflow_version_id: string;
  status: string;
  trigger_payload_json: unknown;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

export interface WorkflowVersion {
  id: string;
  workflow_id: string;
  version: number;
  definition_json: Record<string, unknown>;
  published_at: Date;
}

/**
 * Query builder and transaction helper for TinyFlow database operations.
 * All step completion and downstream job creation happens atomically.
 */
export class DatabaseClient {
  constructor(private pool: Pool) {}

  async query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
    return this.pool.query<T>(text, params);
  }

  async transaction<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Claim a single eligible job using FOR UPDATE SKIP LOCKED.
   * Returns null if no job available.
   * Sets lease expiry and increments lease token for fencing.
   */
  async claimJob(workerId: string, leaseExpirySeconds: number = 30): Promise<Job | null> {
    return this.transaction(async (client) => {
      const result = await client.query<Job>(`
        WITH claim AS (
          SELECT id, lease_token
          FROM jobs
          WHERE available_at <= NOW()
            AND (
              lease_expires_at IS NULL
              OR lease_expires_at < NOW()
            )
          ORDER BY available_at, id
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        UPDATE jobs AS j
        SET
          claimed_by = $1,
          lease_expires_at = NOW() + INTERVAL '${leaseExpirySeconds} seconds',
          lease_token = j.lease_token + 1
        FROM claim
        WHERE j.id = claim.id
        RETURNING j.*, (SELECT lease_token FROM claim LIMIT 1) as old_lease_token
      `, [workerId]);

      return result.rows[0] || null;
    });
  }

  /**
   * Complete a step execution and atomically create downstream jobs.
   * Fencing ensures only the current worker (with matching lease_token) can commit.
   */
  async completeStep(
    jobId: string,
    workerId: string,
    leaseToken: number,
    stepExecutionId: string,
    output: unknown,
    downstreamJobs: Array<{ step_execution_id: string }>
  ): Promise<void> {
    return this.transaction(async (client) => {
      // Update step execution
      await client.query(`
        UPDATE step_executions
        SET status = 'succeeded', output_json = $1, updated_at = NOW()
        WHERE id = $2
      `, [JSON.stringify(output), stepExecutionId]);

      // Update step attempt
      await client.query(`
        INSERT INTO step_attempts (step_execution_id, attempt_no, status, started_at, finished_at, lease_token)
        VALUES ($1, 1, 'succeeded', NOW(), NOW(), $2)
      `, [stepExecutionId, leaseToken]);

      // Verify fencing: check that job is still owned by this worker with current lease token
      const jobCheck = await client.query<{ claimed_by: string | null; lease_token: number }>(`
        SELECT claimed_by, lease_token FROM jobs WHERE id = $1
      `, [jobId]);

      if (jobCheck.rows.length === 0) {
        throw new Error(`Job ${jobId} not found`);
      }

      const { claimed_by, lease_token: currentLeaseToken } = jobCheck.rows[0];
      if (claimed_by !== workerId || currentLeaseToken !== leaseToken) {
        throw new Error(`Fencing violation: job leased to different worker or token mismatch`);
      }

      // Delete the claimed job
      await client.query('DELETE FROM jobs WHERE id = $1', [jobId]);

      // Create downstream jobs
      for (const { step_execution_id } of downstreamJobs) {
        await client.query(`
          INSERT INTO jobs (step_execution_id, available_at, lease_token)
          VALUES ($1, NOW(), 0)
        `, [step_execution_id]);
      }
    });
  }

  /**
   * Fail a step and schedule retry if applicable.
   * Atomically updates attempt and potentially reschedules the job.
   */
  async failStep(
    jobId: string,
    workerId: string,
    leaseToken: number,
    stepExecutionId: string,
    error: string,
    retryAt?: Date
  ): Promise<void> {
    return this.transaction(async (client) => {
      // Update step attempt with error
      await client.query(`
        INSERT INTO step_attempts (step_execution_id, attempt_no, status, error, started_at, finished_at, lease_token)
        VALUES ($1, 1, $2, $3, NOW(), NOW(), $4)
      `, [stepExecutionId, retryAt ? 'failed_retryable' : 'failed_terminal', error, leaseToken]);

      // Verify fencing
      const jobCheck = await client.query<{ claimed_by: string | null; lease_token: number }>(`
        SELECT claimed_by, lease_token FROM jobs WHERE id = $1
      `, [jobId]);

      if (jobCheck.rows.length === 0) {
        throw new Error(`Job ${jobId} not found`);
      }

      const { claimed_by, lease_token: currentLeaseToken } = jobCheck.rows[0];
      if (claimed_by !== workerId || currentLeaseToken !== leaseToken) {
        throw new Error(`Fencing violation: job leased to different worker or token mismatch`);
      }

      if (retryAt) {
        // Reschedule the job for retry
        await client.query(`
          UPDATE jobs
          SET claimed_by = NULL, lease_expires_at = NULL, available_at = $1
          WHERE id = $2
        `, [retryAt, jobId]);

        // Mark step as awaiting retry
        await client.query(`
          UPDATE step_executions SET status = 'failed_retryable', updated_at = NOW()
          WHERE id = $1
        `, [stepExecutionId]);
      } else {
        // Terminal failure, delete job
        await client.query('DELETE FROM jobs WHERE id = $1', [jobId]);

        // Mark run as failed
        const run = await client.query<{ run_id: string }>(`
          SELECT run_id FROM step_executions WHERE id = $1
        `, [stepExecutionId]);

        if (run.rows.length > 0) {
          const runId = run.rows[0].run_id;
          await client.query(`
            UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1
          `, [runId]);
        }
      }
    });
  }

  /**
   * Create a new run from a workflow version and trigger payload.
   * Atomically creates the run and initial job.
   */
  async createRun(
    workflowVersionId: string,
    triggerPayload: unknown,
    initialStepExecutionId: string
  ): Promise<string> {
    return this.transaction(async (client) => {
      // Create run
      const runResult = await client.query<{ id: string }>(`
        INSERT INTO runs (workflow_version_id, trigger_payload_json, status, created_at)
        VALUES ($1, $2, 'queued', NOW())
        RETURNING id
      `, [workflowVersionId, JSON.stringify(triggerPayload)]);

      const runId = runResult.rows[0].id;

      // Create initial step execution
      await client.query(`
        INSERT INTO step_executions (run_id, node_id, status, created_at, updated_at)
        VALUES ($1, 'trigger', 'pending', NOW(), NOW())
        WHERE id = $2
      `, [runId, initialStepExecutionId]);

      // Create initial job
      await client.query(`
        INSERT INTO jobs (step_execution_id, available_at, lease_token)
        VALUES ($1, NOW(), 0)
      `, [initialStepExecutionId]);

      return runId;
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
