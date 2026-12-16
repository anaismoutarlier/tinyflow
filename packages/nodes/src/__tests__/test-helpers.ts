import { NodeExecutor, NodeRegistry } from "@tinyflow/engine";
import type { NodeDefinition, NodeExecutionContext, NodeLogRecord, NodeResult } from "@tinyflow/schemas";

export interface RunOptions {
	trigger?: unknown;
	nodes?: Record<string, { output: unknown }>;
	context?: Partial<NodeExecutionContext>;
}

export interface RunOutcome {
	result: NodeResult;
	/** Records the node sent to context.logger. */
	logs: NodeLogRecord[];
}

/**
 * Runs a node the way the worker does: through the executor, so the config is
 * parsed by the node's schema first and the result is checked afterwards.
 */
export async function runNode<TConfig>(node: NodeDefinition<TConfig>, config: unknown, input: unknown, options: RunOptions = {}): Promise<RunOutcome> {
	const registry = new NodeRegistry();
	registry.register(node);

	const logs: NodeLogRecord[] = [];
	const context: NodeExecutionContext = {
		runId: "run-1",
		nodeId: "node-1",
		attempt: 1,
		idempotencyKey: "run-1:node-1",
		signal: new AbortController().signal,
		scope: { input, trigger: options.trigger ?? {}, nodes: options.nodes ?? {} },
		logger: { log: (record) => logs.push(record) },
		// A test that names a credential hands over a resolver of its own.
		credentials: { resolve: (name) => Promise.reject(new Error(`This test has no credential named ${name}`)) },
		...options.context,
	};

	const result = await new NodeExecutor(registry).execute(node.kind, config, input, context);
	return { result, logs };
}

/** Runs a node that is expected to succeed and returns its output and port. */
export async function runOk<TConfig>(
	node: NodeDefinition<TConfig>,
	config: unknown,
	input: unknown,
	options: RunOptions = {},
): Promise<{ output: unknown; selectedPort: string | null; logs: NodeLogRecord[] }> {
	const { result, logs } = await runNode(node, config, input, options);
	if (result.type !== "success") {
		throw new Error(`Expected a success result but got ${result.type}`);
	}
	return { output: result.output, selectedPort: result.selectedPort, logs };
}

/** Runs a node that is expected to ask to wait and returns its output and what it waits for: a delay or a time. */
export async function runWait<TConfig>(
	node: NodeDefinition<TConfig>,
	config: unknown,
	input: unknown,
	options: RunOptions = {},
): Promise<{ output: unknown; delayMs: number | undefined; resumeAt: Date | undefined }> {
	const { result } = await runNode(node, config, input, options);
	if (result.type !== "wait") {
		throw new Error(`Expected a wait result but got ${result.type}`);
	}
	return { output: result.output, delayMs: "delayMs" in result ? result.delayMs : undefined, resumeAt: "resumeAt" in result ? result.resumeAt : undefined };
}

/** Runs a node that is expected to fail and returns what it threw. */
export async function runError<TConfig>(node: NodeDefinition<TConfig>, config: unknown, input: unknown, options: RunOptions = {}): Promise<unknown> {
	try {
		await runNode(node, config, input, options);
	} catch (error) {
		return error;
	}
	throw new Error("Expected the node to fail, but it succeeded");
}
