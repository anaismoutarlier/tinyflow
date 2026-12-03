import { z } from "zod";
import type { ExpressionScope, PathReference } from "@tinyflow/expressions";

// Node kinds
export const NodeKindSchema = z.enum([
	"manualTrigger",
	"webhookTrigger",
	"scheduleTrigger",
	"set",
	"filter",
	"ifElse",
	"httpRequest",
	"delay",
	"log",
	"end",
]);

export type NodeKind = z.infer<typeof NodeKindSchema>;

// How a node is grouped in the node catalog (and, later, in the editor's palette)
export const NodeCategorySchema = z.enum(["trigger", "transform", "control", "utility"]);

export type NodeCategory = z.infer<typeof NodeCategorySchema>;

// Names that would collide with the prototype chain when used as nodes.<name>.
const RESERVED_NODE_NAMES = new Set(["__proto__", "prototype", "constructor"]);

// Optional, identifier-shaped handle for a node. Expressions refer to a node's
// output as nodes.<name>.output; a node without a name cannot be referenced.
// Uniqueness within a workflow is checked by the graph validator.
export const NodeNameSchema = z
	.string()
	.max(64)
	.regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Node name must start with a letter or underscore and contain only letters, digits, and underscores")
	.refine((name) => !RESERVED_NODE_NAMES.has(name), "Node name is reserved");

// Workflow node definition
export const WorkflowNodeSchema = z.object({
	id: z.string().uuid(),
	name: NodeNameSchema.optional(),
	kind: NodeKindSchema,
	config: z.record(z.unknown()),
	position: z.object({
		x: z.number(),
		y: z.number(),
	}),
});

export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;

// Workflow edge definition
export const WorkflowEdgeSchema = z.object({
	id: z.string().uuid(),
	from: z.object({
		nodeId: z.string().uuid(),
		port: z.string(),
	}),
	to: z.object({
		nodeId: z.string().uuid(),
		port: z.string(),
	}),
});

export type WorkflowEdge = z.infer<typeof WorkflowEdgeSchema>;

// Complete workflow definition
export const WorkflowDefinitionSchema = z.object({
	schemaVersion: z.literal(1),
	id: z.string().uuid(),
	version: z.number().int().nonnegative(),
	nodes: z.array(WorkflowNodeSchema),
	edges: z.array(WorkflowEdgeSchema),
});

export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

// Run status
export const RunStatusSchema = z.enum(["queued", "running", "waiting", "succeeded", "failed", "canceled"]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

// Step execution status
export const StepStatusSchema = z.enum(["pending", "running", "succeeded", "failed_retryable", "failed_terminal", "skipped"]);
export type StepStatus = z.infer<typeof StepStatusSchema>;

// Retry policy
export const RetryPolicySchema = z.object({
	maxAttempts: z.number().int().min(1),
	initialDelayMs: z.number().nonnegative(),
	multiplier: z.number().positive(),
	maxDelayMs: z.number().nonnegative(),
	jitter: z.enum(["none", "full"]),
	retryOn: z.array(z.string()),
});

export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

// Structured log record emitted by nodes (the log node today)
export const LogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export interface NodeLogRecord {
	level: LogLevel;
	message: string;
	data: unknown;
	runId: string;
	nodeId: string;
	attempt: number;
}

// Where node log records go. Injected so nodes never write to the console
// themselves: the worker decides the sink, and tests can capture records.
export interface NodeLogger {
	log(record: NodeLogRecord): void;
}

// Node execution context
export interface NodeExecutionContext {
	runId: string;
	nodeId: string;
	// 1 for the first execution of this step, +1 for every later one (retry or crash recovery)
	attempt: number;
	// Stable across attempts of the same step: a side-effecting node hands it to
	// the remote system so that a retried call can be recognized as a duplicate.
	idempotencyKey: string;
	signal: AbortSignal;
	// Data that {{ expressions }} in this node's config can read
	scope: ExpressionScope;
	logger: NodeLogger;
}

// Node result types.
// selectedPort names the output port the run continues on; null is only valid
// for a node that declares no output ports (end).
export type NodeResult =
	| { type: "success"; output: unknown; selectedPort: string | null }
	| { type: "skipped"; reason: string }
	| { type: "wait"; resumeAt: Date };

export const NodeResultSchema = z.union([
	z.object({ type: z.literal("success"), output: z.any(), selectedPort: z.string().nullable() }),
	z.object({ type: z.literal("skipped"), reason: z.string() }),
	z.object({ type: z.literal("wait"), resumeAt: z.date() }),
]) as z.ZodType<NodeResult>;

// Node definition interface
export interface NodeDefinition<TConfig = unknown> {
	kind: NodeKind;
	category: NodeCategory;
	// Input type is unknown so schemas may apply defaults and transforms
	configSchema: z.ZodType<TConfig, z.ZodTypeDef, unknown>;
	ports: {
		inputs: string[];
		outputs: string[];
	};
	// Paths the node's {{ expressions }} read, for static validation
	// (a nodes.<name> reference must point at an upstream node). Omit if the config has no templates.
	references?(config: TConfig): PathReference[];
	execute(config: TConfig, input: unknown, context: NodeExecutionContext): Promise<NodeResult>;
}
