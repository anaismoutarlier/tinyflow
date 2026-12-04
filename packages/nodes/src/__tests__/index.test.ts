import { describe, it, expect } from "vitest";
import { NodeRegistry, validateWorkflow } from "@tinyflow/engine";
import type { WorkflowDefinition } from "@tinyflow/schemas";
import { builtinNodes, endNode, ifElseNode, logNode, manualTriggerNode, registerBuiltinNodes, setNode } from "../index.js";

describe("built-in nodes", () => {
	it("exports the five Phase 1 nodes", () => {
		expect(builtinNodes).toEqual([manualTriggerNode, setNode, ifElseNode, logNode, endNode]);
		expect(builtinNodes.map((node) => node.kind)).toEqual(["manualTrigger", "set", "ifElse", "log", "end"]);
	});

	it("registers all of them", () => {
		const registry = registerBuiltinNodes(new NodeRegistry());
		for (const node of builtinNodes) {
			expect(registry.get(node.kind)).toBe(node);
		}
	});

	it.each(builtinNodes.map((node) => [node.kind, node] as const))("%s rejects unknown config keys", (_kind, node) => {
		const minimal: Record<string, unknown> = { set: { fields: [] }, ifElse: { condition: true } };
		const config = minimal[node.kind] ?? {};

		expect(node.configSchema.safeParse(config).success).toBe(true);
		expect(node.configSchema.safeParse({ ...(config as object), unexpected: 1 }).success).toBe(false);
	});

	it.each(builtinNodes.map((node) => [node.kind, node] as const))("%s rejects a config that is not an object", (_kind, node) => {
		for (const config of [null, undefined, "text", 5, []]) {
			expect(node.configSchema.safeParse(config).success).toBe(false);
		}
	});
});

describe("built-in nodes in a workflow", () => {
	const registry = registerBuiltinNodes(new NodeRegistry());

	const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
	const position = { x: 0, y: 0 };

	const definition: WorkflowDefinition = {
		schemaVersion: 1,
		id: id(100),
		version: 1,
		nodes: [
			{ id: id(1), name: "start", kind: "manualTrigger", config: { defaultPayload: { total: 0 } }, position },
			{ id: id(2), name: "shape", kind: "set", config: { fields: [{ name: "order.total", value: "{{ trigger.total }}" }] }, position },
			{ id: id(3), kind: "ifElse", config: { condition: "{{ nodes.shape.output.order.total > 100 }}" }, position },
			{ id: id(4), kind: "log", config: { message: "large order {{ input.order.total }}", level: "warn" }, position },
			{ id: id(5), kind: "end", config: { output: { total: "{{ nodes.shape.output.order.total }}", size: "large" } }, position },
			{ id: id(6), kind: "end", config: {}, position },
		],
		edges: [
			{ id: id(11), from: { nodeId: id(1), port: "default" }, to: { nodeId: id(2), port: "default" } },
			{ id: id(12), from: { nodeId: id(2), port: "default" }, to: { nodeId: id(3), port: "default" } },
			{ id: id(13), from: { nodeId: id(3), port: "true" }, to: { nodeId: id(4), port: "default" } },
			{ id: id(14), from: { nodeId: id(4), port: "default" }, to: { nodeId: id(5), port: "default" } },
			{ id: id(15), from: { nodeId: id(3), port: "false" }, to: { nodeId: id(6), port: "default" } },
		],
	};

	it("passes validation when configs, ports, and references are right", () => {
		expect(validateWorkflow(definition, registry)).toEqual({ valid: true, errors: [] });
	});

	it("fails validation for a bad expression, a bad port, and a reference to a node that is not upstream", () => {
		const broken: WorkflowDefinition = {
			...definition,
			nodes: definition.nodes.map((node) => {
				if (node.id === id(3)) return { ...node, config: { condition: "input.total > 100" } };
				if (node.id === id(6)) return { ...node, config: { output: "{{ nodes.start.output.total }} {{ nodes.missing.output }}" } };
				return node;
			}),
			edges: definition.edges.map((edge) => (edge.id === id(13) ? { ...edge, from: { nodeId: id(3), port: "default" } } : edge)),
		};

		const codes = validateWorkflow(broken, registry).errors.map((error) => `${error.code}:${error.nodeId}`);
		expect(codes.sort()).toEqual([`INVALID_NODE_CONFIG:${id(3)}`, `INVALID_REFERENCE:${id(6)}`, `INVALID_SOURCE_PORT:${id(3)}`].sort());
	});
});
