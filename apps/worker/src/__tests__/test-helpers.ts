import { z } from "zod";
import type { NodeDefinition, NodeKind, WorkflowDefinition } from "@tinyflow/schemas";

/** A valid node/edge/workflow id for the number `n`. */
export const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export interface TestNode {
	n: number;
	kind: NodeKind;
	name?: string;
	config?: Record<string, unknown>;
}

export type TestEdge = [from: number, port: string, to: number];

/** Builds a workflow definition from numbered nodes and `[from, port, to]` edges. */
export function workflow(nodes: TestNode[], edges: TestEdge[]): WorkflowDefinition {
	return {
		schemaVersion: 1,
		id: id(900),
		version: 1,
		nodes: nodes.map(({ n, kind, name, config }) => ({
			id: id(n),
			...(name === undefined ? {} : { name }),
			kind,
			config: config ?? {},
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
 * A node whose behavior the test supplies. Registered under a kind that has
 * no real implementation yet, so it can sit in a workflow that passes the
 * workflow schema.
 */
export function fakeNode(execute: NodeDefinition["execute"], kind: NodeKind = "httpRequest"): NodeDefinition {
	return {
		kind,
		category: "utility",
		configSchema: z.object({}).passthrough(),
		ports: { inputs: ["default"], outputs: ["default"] },
		execute,
	};
}
