import { NodeConfigError, NodeOutputError, type NodeDefinition, type NodeExecutionContext, type NodeResult } from "@tinyflow/schemas";
import { formatConfigIssues } from "./errors.js";
import { NodeRegistry } from "./registry.js";
import { LIMITS, findJsonProblem } from "./sanitize.js";

/**
 * Executes individual nodes given their configuration and input.
 * Does not handle database persistence or job queuing.
 *
 * The executor is the one place every node passes through, so the checks
 * that must hold for all nodes live here rather than in each node:
 * the config matches the node's schema before the node runs, and what the
 * node returns can be persisted and routed afterwards.
 */
export class NodeExecutor {
	constructor(private readonly registry: NodeRegistry) {}

	async execute(nodeKind: string, config: unknown, input: unknown, context: NodeExecutionContext): Promise<NodeResult> {
		const definition = this.registry.find(nodeKind);
		if (!definition) {
			throw new NodeConfigError(`Unknown node kind "${nodeKind}"`);
		}

		const parsed = definition.configSchema.safeParse(config);
		if (!parsed.success) {
			throw new NodeConfigError(`Invalid config for ${nodeKind} node: ${formatConfigIssues(parsed.error.issues)}`, { cause: parsed.error });
		}

		const result = await definition.execute(parsed.data, input, context);

		if (result.type === "success") {
			checkOutput(definition, result.output);
			checkSelectedPort(definition, result.selectedPort);
		}
		return result;
	}
}

// The output is stored as JSONB and becomes the input of the next step. A
// value that serialization would silently change is a bug in the node, and
// failing here keeps it from spreading into later steps.
function checkOutput(definition: NodeDefinition, output: unknown): void {
	const problem = findJsonProblem(output, { maxBytes: LIMITS.nodeOutputBytes });
	if (problem) {
		throw new NodeOutputError(`Output of ${definition.kind} node cannot be stored: ${problem}`);
	}
}

function checkSelectedPort(definition: NodeDefinition, selectedPort: string | null): void {
	const { outputs } = definition.ports;

	if (selectedPort === null) {
		if (outputs.length > 0) {
			throw new NodeOutputError(`${definition.kind} node did not select an output port (expected one of: ${outputs.join(", ")})`);
		}
		return;
	}

	if (!outputs.includes(selectedPort)) {
		const expected = outputs.length > 0 ? `expected one of: ${outputs.join(", ")}` : "the node has no output ports";
		throw new NodeOutputError(`${definition.kind} node selected unknown output port "${selectedPort}" (${expected})`);
	}
}
