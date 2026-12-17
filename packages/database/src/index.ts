import { Pool, Client } from 'pg';
import { runMigrations } from './migrator.js';

export type { DatabaseSchema, User, Session, Workflow, WorkflowDraft, DraftSnapshot, StepAttempt, StepLog, Credential } from './schema.js';
export {
  DatabaseClient,
  FencingError,
  RunNotVisibleError,
  USER_ID_SETTING,
  type Job,
  type StepExecution,
  type Run,
  type WorkflowVersion,
  type Lease,
  type CompleteStepParams,
  type FailStepParams,
  type FailStepResult,
  type ParkStepParams,
  type ParkStepResult,
  type BeginAttemptOptions,
  type BegunAttempt,
  type RenewedLease,
  type StepContext,
  type WorkflowRecord,
  type WebhookState,
  type CreateWorkflowParams,
  type UpdateWorkflowParams,
  type PageCursor,
  type ListWorkflowsParams,
  type WorkflowListEntry,
  type WorkflowPage,
  type DraftRecord,
  type SaveDraftParams,
  type SaveDraftResult,
  type LockCredentials,
  type PublishDraftParams,
  type PublishDraftResult,
  type VersionListEntry,
  type ListVersionsParams,
  type VersionPage,
  type VersionRecord,
  type StartedRun,
  type StartRunParams,
  type StartRunResult,
  type CreateTestRunParams,
  type CreateTestRunResult,
  type SetWebhookSecretResult,
  type ClearWebhookSecretResult,
  type WebhookLookup,
  type WebhookLimits,
  type WebhookStartPlan,
  type StartWebhookRunParams,
  type StartWebhookRunResult,
  type RerunRunParams,
  type RerunRunResult,
  type RunRecord,
  type CancelRunResult,
  type RetryStepResult,
  type ListRunsParams,
  type RunPage,
  type RunOutput,
  type FailedStep,
  type RunDetail,
  type StepAttemptRecord,
  type StepRecord,
  type StepDetail,
  type StepLogInput,
  type StepLogRecord,
  type ListRunLogsParams,
  type StepLogPage,
  type CredentialRecord,
  type CreateCredentialParams,
  type CreateCredentialResult,
  type CredentialChange,
  type DeleteCredentialParams,
  type WorkflowInUse,
  type DeleteCredentialResult,
  type RunCredential
} from './queries.js';
export { runMigrations, listMigrationFiles, defaultMigrationsDir, type MigrationResult } from './migrator.js';
export {
  API_ROLE,
  WORKER_ROLE,
  checkRole,
  resolveConnectionString,
  roleConnectionString,
  setRoleLogin,
  type ServiceDatabaseVariable
} from './roles.js';

export class Database {
  private pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  async migrate(): Promise<void> {
    const { applied } = await runMigrations(this.pool);
    console.log(
      applied.length === 0
        ? '✓ Database is up to date'
        : `✓ Applied migrations: ${applied.join(', ')}`
    );
  }

  async query(text: string, params?: unknown[]): Promise<any> {
    return this.pool.query(text, params);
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

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export { Client, Pool };
