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
export const NodeCategorySchema = z.enum(["trigger", "transform", "control", "utility", "action"]);

export type NodeCategory = z.infer<typeof NodeCategorySchema>;

// Names that would collide with the prototype chain when used as nodes.<name> or credentials.<name>.
const RESERVED_NAMES = new Set(["__proto__", "prototype", "constructor"]);

// A name an expression can write after a dot: of a node (nodes.<name>), and of
// a credential (credentials.<name>). `what` begins the messages.
export const identifierNameSchema = (what: string) =>
	z
		.string()
		.max(64)
		.regex(/^[A-Za-z_][A-Za-z0-9_]*$/, `${what} must start with a letter or underscore and contain only letters, digits, and underscores`)
		.refine((name) => !RESERVED_NAMES.has(name), `${what} is reserved`);

// Optional, identifier-shaped handle for a node. Expressions refer to a node's
// output as nodes.<name>.output; a node without a name cannot be referenced.
// Uniqueness within a workflow is checked by the graph validator.
export const NodeNameSchema = identifierNameSchema("Node name");

// What went wrong in a failed attempt, as far as trying again is concerned
// (decisions F17, F37). A node states the category on the error it throws; an
// error that states none is `unknown`. The last two are never stated by a
// node: `abandoned` is an attempt that was lost with its worker, `expired` one
// that the life of its run ended.
export const ErrorCategorySchema = z.enum([
	"timeout",
	"network",
	"rate_limited",
	"server_error",
	"client_error",
	"validation",
	"configuration",
	"refused",
	"too_large",
	"canceled",
	"unknown",
	"abandoned",
	"expired",
]);

export type ErrorCategory = z.infer<typeof ErrorCategorySchema>;

// The categories that trying again can fix. The default policy retries on these.
export const TRANSIENT_ERROR_CATEGORIES = ["timeout", "network", "rate_limited", "server_error"] as const satisfies readonly ErrorCategory[];

// What a policy may retry on: every category but the three that end a step whatever the policy says (decision F39).
export const RetryableCategorySchema = z.enum(["timeout", "network", "rate_limited", "server_error", "client_error", "validation", "configuration", "refused", "too_large", "unknown"]);

export type RetryableCategory = z.infer<typeof RetryableCategorySchema>;

// The bounds of a retry policy (decision F17).
export const RETRY_LIMITS = {
	maxAttempts: 10,
	minInitialDelayMs: 100,
	maxMultiplier: 10,
	maxDelayMs: 60 * 60 * 1000,
} as const;

const retryPolicyFields = {
	// Executions of the step in all, the first one included. 1 means no retry.
	maxAttempts: z.number().int().min(1).max(RETRY_LIMITS.maxAttempts),
	// The wait before the second attempt. Every later wait is the one before it times `multiplier`, up to `maxDelayMs`.
	initialDelayMs: z.number().int().min(RETRY_LIMITS.minInitialDelayMs).max(RETRY_LIMITS.maxDelayMs),
	multiplier: z.number().min(1).max(RETRY_LIMITS.maxMultiplier),
	maxDelayMs: z.number().int().min(0).max(RETRY_LIMITS.maxDelayMs),
	// `full`: the wait is a random time between zero and the computed one.
	jitter: z.enum(["none", "full"]),
	retryOn: z.array(RetryableCategorySchema),
};

// Retry policy: complete and within its bounds. A node kind states one as its default.
export const RetryPolicySchema = z
	.object(retryPolicyFields)
	.refine((policy) => policy.initialDelayMs <= policy.maxDelayMs, { message: "The first delay must not be longer than the longest delay", path: ["initialDelayMs"] });

export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

// What a node states over the default of its kind: any of the fields, each
// within its bounds. Checked when a workflow is validated, not when it is saved.
export const RetryOverrideSchema = z.object(retryPolicyFields).partial().strict();

export type RetryOverride = z.infer<typeof RetryOverrideSchema>;

// The policy of a kind that states none: one attempt (decision F17).
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
	maxAttempts: 1,
	initialDelayMs: 1000,
	multiplier: 2,
	maxDelayMs: 60_000,
	jitter: "full",
	retryOn: [...TRANSIENT_ERROR_CATEGORIES],
};

// The `retry` of a node as a definition stores it: the shape only, so that a
// draft with a value out of bounds can be saved. The graph validator holds it
// to RetryOverrideSchema (INVALID_RETRY_POLICY, decision F41).
export const NodeRetrySchema = z
	.object({
		maxAttempts: z.number(),
		initialDelayMs: z.number(),
		multiplier: z.number(),
		maxDelayMs: z.number(),
		jitter: z.string(),
		retryOn: z.array(z.string()),
	})
	.partial()
	.strict();

export type NodeRetry = z.infer<typeof NodeRetrySchema>;

// Workflow node definition
export const WorkflowNodeSchema = z.object({
	id: z.string().uuid(),
	name: NodeNameSchema.optional(),
	kind: NodeKindSchema,
	config: z.record(z.unknown()),
	// Fields of the retry policy that differ from the default of the node's kind (decision F5)
	retry: NodeRetrySchema.optional(),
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

// Step execution status. `waiting`: the node has run and asked to wait; the step continues at its `resume_at`.
export const StepStatusSchema = z.enum(["pending", "running", "waiting", "succeeded", "failed_retryable", "failed_terminal", "skipped"]);
export type StepStatus = z.infer<typeof StepStatusSchema>;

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

// What a validator is told of a credential (decisions C4, F28): its name and
// the hosts it may be sent to, each written as a URL writes its host. Never the secret.
export interface KnownCredential {
	name: string;
	allowedHosts: string[];
}

// Hands a node the secret of a credential for one request (decisions C5, F30).
// The worker finds the credential by its name among those of the run's owner
// and refuses a destination that is not one of its hosts: a node asks again
// for every request it sends, a redirect included. It throws when there is no
// such credential, when the destination is refused, or when the worker cannot
// open it. A node sends the secret and keeps it nowhere.
export interface CredentialResolver {
	resolve(name: string, destination: URL): Promise<string>;
}

// Node execution context
export interface NodeExecutionContext {
	runId: string;
	nodeId: string;
	// 1 for the first execution of this step, +1 for every later one (retry or crash recovery): the attempt's number in the trace
	attempt: number;
	// Stable across attempts of the same step: a side-effecting node hands it to
	// the remote system so that a retried call can be recognized as a duplicate.
	idempotencyKey: string;
	signal: AbortSignal;
	// Data that {{ expressions }} in this node's config can read
	scope: ExpressionScope;
	logger: NodeLogger;
	credentials: CredentialResolver;
}

// Node result types.
// selectedPort names the output port the run continues on; null is only valid
// for a node that declares no output ports (end).
// `wait` (decision F21): the step is over for the node, and the run continues
// after a delay or at a time. The output is stored now and handed to the next
// steps then; the node is not called a second time. A delay is added to the
// database's clock. The run continues on the node's one output port.
export type NodeResult =
	| { type: "success"; output: unknown; selectedPort: string | null }
	| { type: "skipped"; reason: string }
	| ({ type: "wait"; output: unknown } & ({ delayMs: number } | { resumeAt: Date }));

export const NodeResultSchema = z.union([
	z.object({ type: z.literal("success"), output: z.any(), selectedPort: z.string().nullable() }),
	z.object({ type: z.literal("skipped"), reason: z.string() }),
	z.object({ type: z.literal("wait"), output: z.any(), delayMs: z.number().min(0) }),
	z.object({ type: z.literal("wait"), output: z.any(), resumeAt: z.date() }),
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
	// The paths of the config whose text may name a credential, as {{ credentials.<name> }}
	// (decision F28): the keys from the config down, joined by dots, `*` for any key.
	// Omit for a node that sends no secret: the validator refuses a credential anywhere else.
	secretFields?: string[];
	// What the config already tells of where a credential would be sent, for
	// static validation: one message for each credential that a destination
	// written out in the config does not accept (decision C4). Called with the
	// credentials the node names. Omit if the node cannot tell before it runs.
	credentialProblems?(config: TConfig, credentials: KnownCredential[]): string[];
	// When a failed step of this kind is tried again. Omit for DEFAULT_RETRY_POLICY: one attempt.
	// A node of the kind may state its own `retry` over it.
	defaultRetry?: RetryPolicy;
	execute(config: TConfig, input: unknown, context: NodeExecutionContext): Promise<NodeResult>;
}
