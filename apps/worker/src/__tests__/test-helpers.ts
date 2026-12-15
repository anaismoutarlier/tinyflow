import { z } from "zod";
import { TRANSIENT_ERROR_CATEGORIES, TinyFlowError, type ErrorCategory, type NodeDefinition, type NodeKind, type RetryPolicy, type WorkflowDefinition, type WorkflowNode } from "@tinyflow/schemas";

/** A valid node/edge/workflow id for the number `n`. */
export const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export interface TestNode {
	n: number;
	kind: NodeKind;
	name?: string;
	config?: Record<string, unknown>;
	/** What the node states over the retry policy of its kind. */
	retry?: WorkflowNode["retry"];
}

export type TestEdge = [from: number, port: string, to: number];

/** Builds a workflow definition from numbered nodes and `[from, port, to]` edges. */
export function workflow(nodes: TestNode[], edges: TestEdge[]): WorkflowDefinition {
	return {
		schemaVersion: 1,
		id: id(900),
		version: 1,
		nodes: nodes.map(({ n, kind, name, config, retry }) => ({
			id: id(n),
			...(name === undefined ? {} : { name }),
			kind,
			config: config ?? {},
			...(retry === undefined ? {} : { retry }),
			position: { x: 0, y: 0 },
		})),
		edges: edges.map(([from, port, to], index) => ({
			id: id(500 + index),
			from: { nodeId: id(from), port },
			to: { nodeId: id(to), port: "default" },
		})),
	};
}

/**
 * The policy the HTTP node is to have (decision F17): three attempts, on the
 * errors that trying again can fix, after 1 s and then 2 s, with full jitter.
 */
export const RETRYING: RetryPolicy = {
	maxAttempts: 3,
	initialDelayMs: 1000,
	multiplier: 2,
	maxDelayMs: 60_000,
	jitter: "full",
	retryOn: [...TRANSIENT_ERROR_CATEGORIES],
};

/** An error as a node throws it: one that states its code and its category. */
export const failure = (code: string, category: ErrorCategory, message: string): TinyFlowError => new TinyFlowError(code, message, { category });

/**
 * A node whose behavior the test supplies. Registered under the kind of the
 * HTTP Request node, whose place it takes in the registry of the test, so it
 * can sit in a workflow that passes the workflow schema. Without
 * `defaultRetry` the kind has the policy of a kind that states none: one
 * attempt.
 */
export function fakeNode(execute: NodeDefinition["execute"], options: { kind?: NodeKind; defaultRetry?: RetryPolicy } = {}): NodeDefinition {
	return {
		kind: options.kind ?? "httpRequest",
		category: "utility",
		configSchema: z.object({}).passthrough(),
		ports: { inputs: ["default"], outputs: ["default"] },
		...(options.defaultRetry === undefined ? {} : { defaultRetry: options.defaultRetry }),
		execute,
	};
}
