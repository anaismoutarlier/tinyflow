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
		} else if (result.type === "wait") {
			// Stored when the wait begins, and handed to the next steps when it is over.
			checkOutput(definition, result.output);
			checkWait(definition, result);
		}
		return result;
	}
}

// A step that waits is finished later without its node (decision F21), and
// nothing records a port the node chose: the run continues on the node's one
// output port. The wait itself is a delay or a time, never both.
function checkWait(definition: NodeDefinition, wait: { delayMs?: unknown; resumeAt?: unknown }): void {
	const { outputs } = definition.ports;
	if (outputs.length > 1) {
		throw new NodeOutputError(`${definition.kind} node asked to wait, which a node with several output ports cannot do (${outputs.join(", ")})`);
	}

	const { delayMs, resumeAt } = wait;
	if ((delayMs === undefined) === (resumeAt === undefined)) {
		throw new NodeOutputError(`${definition.kind} node asked to wait without saying how long: it must give a delay or a time, and not both`);
	}
	if (delayMs !== undefined && !(typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs >= 0)) {
		throw new NodeOutputError(`${definition.kind} node asked to wait for a delay that is not a number of milliseconds, 0 or more`);
	}
	if (resumeAt !== undefined && !(resumeAt instanceof Date && !Number.isNaN(resumeAt.getTime()))) {
		throw new NodeOutputError(`${definition.kind} node asked to wait until a time that is not a valid date`);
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

// No port is always a valid answer: the run continues on none, and what is
// below the node is skipped (decision F36). A node without outputs can answer
// nothing else.
function checkSelectedPort(definition: NodeDefinition, selectedPort: string | null): void {
	const { outputs } = definition.ports;

	if (selectedPort === null) return;

	if (!outputs.includes(selectedPort)) {
		const expected = outputs.length > 0 ? `expected one of: ${outputs.join(", ")}` : "the node has no output ports";
		throw new NodeOutputError(`${definition.kind} node selected unknown output port "${selectedPort}" (${expected})`);
	}
}
