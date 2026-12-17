import type { CredentialKind, ErrorCategory, LogLevel } from '@tinyflow/schemas';

export interface User {
  id: string;
  owner_id: string | null;
  username: string;
  password_hash: string;
  created_at: Date;
}

export interface Session {
  id: string;
  owner_id: string;
  user_id: string;
  token_hash: string;
  created_at: Date;
  expires_at: Date;
  last_seen_at: Date | null;
}

export interface Workflow {
  id: string;
  owner_id: string;
  name: string;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

export interface WorkflowDraft {
  workflow_id: string;
  /** The owner of the workflow. Every table below has one since migration 006. */
  owner_id: string;
  definition_json: Record<string, unknown>;
  /** Incremented on every save. */
  revision: number;
  updated_at: Date;
}

export interface WorkflowVersion {
  id: string;
  workflow_id: string;
  owner_id: string;
  version: number;
  definition_json: Record<string, unknown>;
  published_at: Date;
}

/** The copy of a draft that a test run executes. Never changed after it is written. */
export interface DraftSnapshot {
  id: string;
  workflow_id: string;
  owner_id: string;
  definition_json: Record<string, unknown>;
  created_at: Date;
}

export interface Run {
  id: string;
  workflow_id: string;
  owner_id: string;
  /** Set for a run of a published version. Exactly one of this and draft_snapshot_id is set. */
  workflow_version_id: string | null;
  /** Set for a test run. */
  draft_snapshot_id: string | null;
  rerun_of_run_id: string | null;
  status: 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'canceled';
  trigger_payload_json: unknown;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  cancellation_requested_at: Date | null;
  /** When the run was last reopened by a retry (decision F34); null for a run that never was. */
  reopened_at: Date | null;
}

export interface StepExecution {
  id: string;
  run_id: string;
  owner_id: string;
  node_id: string;
  status: 'pending' | 'running' | 'waiting' | 'succeeded' | 'failed_retryable' | 'failed_terminal' | 'skipped';
  input_json: unknown;
  output_json: unknown;
  /** When the step continues, or was to continue, after its wait, on the database's clock; null for a step that never waited. */
  resume_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface StepAttempt {
  id: string;
  step_execution_id: string;
  owner_id: string;
  attempt_no: number;
  status: 'pending' | 'running' | 'succeeded' | 'failed_retryable' | 'failed_terminal';
  error: string | null;
  error_code: string | null;
  /** What kind of failure ended the attempt; null for an attempt that did not fail. */
  error_category: ErrorCategory | null;
  started_at: Date | null;
  finished_at: Date | null;
  /** When the step is tried again after this attempt, on the database's clock; null if it is not. */
  retry_at: Date | null;
  lease_token: number;
  created_at: Date;
}

export interface StepLog {
  /** A number that only grows: the order the records were written in. PostgreSQL's BIGINT, which `pg` hands over as text. */
  id: string;
  owner_id: string;
  /** The run of the step: a copy, for reading the log of a run in order. */
  run_id: string;
  step_execution_id: string;
  attempt_no: number;
  /** Who wrote the record: the step's node, or the worker about the attempt. */
  source: 'node' | 'worker';
  level: LogLevel;
  message: string;
  data: unknown;
  created_at: Date;
}

export interface Job {
  id: string;
  step_execution_id: string;
  owner_id: string;
  available_at: Date;
  claimed_by: string | null;
  lease_expires_at: Date | null;
  lease_token: number;
  created_at: Date;
}

export interface TriggerDelivery {
  id: string;
  workflow_id: string;
  owner_id: string;
  source: string;
  delivery_id: string;
  run_id: string | null;
  created_at: Date;
}

export interface Credential {
  id: string;
  owner_id: string;
  kind: CredentialKind;
  /** The envelope of packages/credentials. The API's role cannot read it (migration 012). */
  encrypted_secret: Buffer;
  created_at: Date;
  /** How a workflow refers to the credential. One per owner. */
  name: string;
  /** Exact hosts, with a port where it is not 443. */
  allowed_hosts: string[];
  /** Which public key the secret is sealed for. */
  key_id: string;
  /** The last time the secret was replaced. */
  updated_at: Date;
}

export type DatabaseSchema = {
  users: User;
  sessions: Session;
  workflows: Workflow;
  workflow_drafts: WorkflowDraft;
  workflow_versions: WorkflowVersion;
  draft_snapshots: DraftSnapshot;
  runs: Run;
  step_executions: StepExecution;
  step_attempts: StepAttempt;
  step_logs: StepLog;
  jobs: Job;
  trigger_deliveries: TriggerDelivery;
  credentials: Credential;
};
