import { z } from "zod";
import { NodeDefinition, NodeExecutionContext, NodeResult } from "@tinyflow/schemas";

// Node hardening TODOs below are tracked in docs/PHASE_1_TODO.md (Part B);
// the design behind them is in docs/PHASE_1_NODE_HARDENING.md.

// Config schemas
// TODO(all nodes): make config schemas .strict() so unknown/misspelled keys are rejected instead of silently dropped
// TODO(all nodes): throw typed errors (config / input / expression) so the worker can classify terminal vs retryable
// TODO(all nodes): output must be JSON-safe and size-bounded before it is persisted (no undefined, NaN, BigInt, cycles)
const ManualTriggerConfigSchema = z.object({});
type ManualTriggerConfig = z.infer<typeof ManualTriggerConfigSchema>;

const EndConfigSchema = z.object({});
type EndConfig = z.infer<typeof EndConfigSchema>;

const LogConfigSchema = z.object({
	message: z.string().optional(),
	fields: z.array(z.string()).optional(),
});
type LogConfig = z.infer<typeof LogConfigSchema>;

const SetConfigSchema = z.object({
	fields: z.array(
		z.object({
			name: z.string(),
			value: z.unknown(),
		}),
	),
});
type SetConfig = z.infer<typeof SetConfigSchema>;

const IfElseConfigSchema = z.object({
	condition: z.union([z.string(), z.boolean()]),
});
type IfElseConfig = z.infer<typeof IfElseConfigSchema>;

// TODO(manualTrigger): spec'd "optional initial JSON" config is missing (no default payload)
// TODO(manualTrigger): normalize the payload — a run created without one yields undefined/null output today
// TODO(manualTrigger): validate the payload is JSON-safe and within a size limit
export const manualTriggerNode: NodeDefinition<ManualTriggerConfig> = {
	kind: "manualTrigger",
	configSchema: ManualTriggerConfigSchema,
	ports: {
		inputs: [],
		outputs: ["default"],
	},
	async execute(_config: ManualTriggerConfig, input: unknown, _context: NodeExecutionContext): Promise<NodeResult> {
		return {
			type: "success",
			output: input, // Pass through the trigger payload
			selectedPort: "default",
		};
	},
};

// TODO(end): spec'd "optional output mapping" config is missing (final workflow output is always the raw input)
// TODO(end): returns selectedPort "default" although the node declares no output ports
// TODO(end): final output must be JSON-safe and size-bounded
export const endNode: NodeDefinition<EndConfig> = {
	kind: "end",
	configSchema: EndConfigSchema,
	ports: {
		inputs: ["default"],
		outputs: [],
	},
	async execute(_config: EndConfig, input: unknown, _context: NodeExecutionContext): Promise<NodeResult> {
		return {
			type: "success",
			output: input,
			selectedPort: "default",
		};
	},
};

// TODO(log): config.fields is accepted but ignored — should select which input paths get logged
// TODO(log): config.message should be a template ({{ ... }} references), it is logged verbatim today
// TODO(log): redact secrets (authorization, cookie, password, token, ...) before anything is written
// TODO(log): bound the output (depth, string length, total size) and strip control chars / newlines (log injection)
// TODO(log): emit a structured entry (runId, nodeId, attempt) through an injectable logger instead of console.log
export const logNode: NodeDefinition<LogConfig> = {
	kind: "log",
	configSchema: LogConfigSchema,
	ports: {
		inputs: ["default"],
		outputs: ["default"],
	},
	async execute(config: LogConfig, input: unknown, _context: NodeExecutionContext): Promise<NodeResult> {
		// TODO: sanitize and log the message
		console.log("[LOG]", config.message || "", input);
		return {
			type: "success",
			output: input,
			selectedPort: "default",
		};
	},
};

// TODO(set): values are literals only — spec requires references ({{ input.x }}, {{ nodes.a.output.y }}) as well
// TODO(set): validate field names — empty, duplicate, and "__proto__" / "constructor" / "prototype" are accepted today
// TODO(set): z.unknown() lets `value` be omitted entirely; the field then vanishes when the output is serialized
// TODO(set): arrays pass the object check and are spread into { "0": ..., "1": ... }; null input throws
// TODO(set): no nested target paths (user.address.city) and no merge/replace mode
// TODO(set): cap the number of fields and the size of the resulting object
export const setNode: NodeDefinition<SetConfig> = {
	kind: "set",
	configSchema: SetConfigSchema,
	ports: {
		inputs: ["default"],
		outputs: ["default"],
	},
	async execute(config: SetConfig, input: unknown, _context: NodeExecutionContext): Promise<NodeResult> {
		if (typeof input !== "object" || input === null) {
			throw new Error("Set node expects object input");
		}

		const output = { ...input } as Record<string, unknown>;

		for (const { name, value } of config.fields) {
			output[name] = value;
		}

		return {
			type: "success",
			output,
			selectedPort: "default",
		};
	},
};

// TODO(ifElse): no expression evaluation — only the literals true / "true" / "1" select the true branch
// TODO(ifElse): any other string ("yes", " TRUE ", "{{ input.x > 10 }}") silently selects false; must be an error
// TODO(ifElse): define strict semantics for non-boolean results, missing references, and type mismatches
// TODO(ifElse): reject unparseable conditions at config-validation time, not at run time
// TODO(ifElse): the final else branch below is unreachable (schema only allows string | boolean)
export const ifElseNode: NodeDefinition<IfElseConfig> = {
	kind: "ifElse",
	configSchema: IfElseConfigSchema,
	ports: {
		inputs: ["default"],
		outputs: ["true", "false"],
	},
	async execute(config: IfElseConfig, input: unknown, _context: NodeExecutionContext): Promise<NodeResult> {
		// Simple boolean evaluation
		// TODO parse expressions like {{ nodes.foo.output.value > 10 }}
		let conditionResult: boolean;

		if (typeof config.condition === "boolean") {
			conditionResult = config.condition;
		} else if (typeof config.condition === "string") {
			// For now, simple string -> boolean conversion
			conditionResult = config.condition.toLowerCase() === "true" || config.condition === "1";
		} else {
			conditionResult = !!config.condition;
		}

		return {
			type: "success",
			output: input,
			selectedPort: conditionResult ? "true" : "false",
		};
	},
};
