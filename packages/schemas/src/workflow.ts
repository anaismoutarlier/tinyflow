import { z } from 'zod';

// Node kinds
export const NodeKindSchema = z.enum([
  'manualTrigger',
  'webhookTrigger',
  'scheduleTrigger',
  'set',
  'filter',
  'ifElse',
  'httpRequest',
  'delay',
  'log',
  'end'
]);

export type NodeKind = z.infer<typeof NodeKindSchema>;

// Workflow node definition
export const WorkflowNodeSchema = z.object({
  id: z.string().uuid(),
  kind: NodeKindSchema,
  config: z.record(z.unknown()),
  position: z.object({
    x: z.number(),
    y: z.number()
  })
});

export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;

// Workflow edge definition
export const WorkflowEdgeSchema = z.object({
  id: z.string().uuid(),
  from: z.object({
    nodeId: z.string().uuid(),
    port: z.string()
  }),
  to: z.object({
    nodeId: z.string().uuid(),
    port: z.string()
  })
});

export type WorkflowEdge = z.infer<typeof WorkflowEdgeSchema>;

// Complete workflow definition
export const WorkflowDefinitionSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().uuid(),
  version: z.number().int().nonnegative(),
  nodes: z.array(WorkflowNodeSchema),
  edges: z.array(WorkflowEdgeSchema)
});

export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

// Run status
export const RunStatusSchema = z.enum(['queued', 'running', 'waiting', 'succeeded', 'failed', 'canceled']);
export type RunStatus = z.infer<typeof RunStatusSchema>;

// Step execution status
export const StepStatusSchema = z.enum([
  'pending',
  'running',
  'succeeded',
  'failed_retryable',
  'failed_terminal',
  'skipped'
]);
export type StepStatus = z.infer<typeof StepStatusSchema>;

// Retry policy
export const RetryPolicySchema = z.object({
  maxAttempts: z.number().int().min(1),
  initialDelayMs: z.number().nonnegative(),
  multiplier: z.number().positive(),
  maxDelayMs: z.number().nonnegative(),
  jitter: z.enum(['none', 'full']),
  retryOn: z.array(z.string())
});

export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

// Node execution context
export interface NodeExecutionContext {
  runId: string;
  nodeId: string;
  attempt: number;
  idempotencyKey: string;
  signal: AbortSignal;
}

// Node result types
export type NodeResult =
  | { type: 'success'; output: unknown; selectedPort: string }
  | { type: 'skipped'; reason: string }
  | { type: 'wait'; resumeAt: Date };

export const NodeResultSchema: z.ZodType<NodeResult> = z.union([
  z.object({ type: z.literal('success'), output: z.unknown(), selectedPort: z.string() }),
  z.object({ type: z.literal('skipped'), reason: z.string() }),
  z.object({ type: z.literal('wait'), resumeAt: z.date() })
]);

// Node definition interface
export interface NodeDefinition<TConfig = unknown> {
  kind: NodeKind;
  configSchema: z.ZodType<TConfig>;
  ports: {
    inputs: string[];
    outputs: string[];
  };
  execute(
    config: TConfig,
    input: unknown,
    context: NodeExecutionContext
  ): Promise<NodeResult>;
}
