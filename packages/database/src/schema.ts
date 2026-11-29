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
}

export interface WorkflowDraft {
  workflow_id: string;
  definition_json: Record<string, unknown>;
  updated_at: Date;
}

export interface WorkflowVersion {
  id: string;
  workflow_id: string;
  version: number;
  definition_json: Record<string, unknown>;
  published_at: Date;
}

export interface Run {
  id: string;
  workflow_version_id: string;
  status: 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'canceled';
  trigger_payload_json: unknown;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  cancellation_requested_at: Date | null;
}

export interface StepExecution {
  id: string;
  run_id: string;
  node_id: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed_retryable' | 'failed_terminal' | 'skipped';
  input_json: unknown;
  output_json: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface StepAttempt {
  id: string;
  step_execution_id: string;
  attempt_no: number;
  status: 'pending' | 'running' | 'succeeded' | 'failed_retryable' | 'failed_terminal';
  error: string | null;
  error_code: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  lease_token: number;
  created_at: Date;
}

export interface Job {
  id: string;
  step_execution_id: string;
  available_at: Date;
  claimed_by: string | null;
  lease_expires_at: Date | null;
  lease_token: number;
  created_at: Date;
}

export interface TriggerDelivery {
  id: string;
  workflow_id: string;
  source: string;
  delivery_id: string;
  run_id: string | null;
  created_at: Date;
}

export interface Credential {
  id: string;
  owner_id: string;
  provider: string;
  encrypted_secret: Buffer;
  created_at: Date;
}

export type DatabaseSchema = {
  users: User;
  sessions: Session;
  workflows: Workflow;
  workflow_drafts: WorkflowDraft;
  workflow_versions: WorkflowVersion;
  runs: Run;
  step_executions: StepExecution;
  step_attempts: StepAttempt;
  jobs: Job;
  trigger_deliveries: TriggerDelivery;
  credentials: Credential;
};
