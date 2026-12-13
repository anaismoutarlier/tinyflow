import { z } from 'zod';

// Execution schemas for database models
export const ExecutionSchema = z.object({
  runId: z.string().uuid(),
  workflowVersionId: z.string().uuid(),
  status: z.enum(['queued', 'running', 'waiting', 'succeeded', 'failed', 'canceled']),
  triggerPayload: z.unknown(),
  createdAt: z.date(),
  startedAt: z.date().nullable(),
  finishedAt: z.date().nullable()
});

export type Execution = z.infer<typeof ExecutionSchema>;

export const StepExecutionSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  nodeId: z.string(),
  status: z.enum(['pending', 'running', 'waiting', 'succeeded', 'failed_retryable', 'failed_terminal', 'skipped']),
  inputJson: z.unknown(),
  outputJson: z.unknown().nullable(),
  createdAt: z.date(),
  updatedAt: z.date()
});

export type StepExecution = z.infer<typeof StepExecutionSchema>;

export const StepAttemptSchema = z.object({
  id: z.string().uuid(),
  stepExecutionId: z.string().uuid(),
  attemptNo: z.number().int().nonnegative(),
  status: z.enum(['pending', 'running', 'succeeded', 'failed_retryable', 'failed_terminal']),
  error: z.string().nullable(),
  startedAt: z.date().nullable(),
  finishedAt: z.date().nullable(),
  leaseToken: z.number().int().nonnegative(),
  createdAt: z.date()
});

export type StepAttempt = z.infer<typeof StepAttemptSchema>;

export const JobSchema = z.object({
  id: z.string().uuid(),
  stepExecutionId: z.string().uuid(),
  availableAt: z.date(),
  claimedBy: z.string().nullable(),
  leaseExpiresAt: z.date().nullable(),
  leaseToken: z.number().int().nonnegative(),
  createdAt: z.date()
});

export type Job = z.infer<typeof JobSchema>;
