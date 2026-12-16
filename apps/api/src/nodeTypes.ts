import { Router } from "express";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { NodeRegistry } from "@tinyflow/engine";
import { DEFAULT_RETRY_POLICY, type NodeDefinition, type NodeType, type NodeTypesResponse } from "@tinyflow/schemas";

function describeNode(node: NodeDefinition): NodeType {
	// Inlined (no $ref), so an entry can be used without the rest of the document.
	const { $schema: _dialect, ...configSchema } = zodToJsonSchema(node.configSchema, { $refStrategy: "none" }) as Record<string, unknown>;

	return {
		kind: node.kind,
		category: node.category,
		ports: { inputs: [...node.ports.inputs], outputs: [...node.ports.outputs] },
		configSchema,
		// Where the config may name a credential (decision F28); a kind that states none sends no secret.
		secretFields: [...(node.secretFields ?? [])],
		// What the worker applies to a node of this kind that states no policy of its own (decision F42).
		defaultRetry: node.defaultRetry ?? DEFAULT_RETRY_POLICY,
	};
}

/**
 * The node catalog (system-design §11.5): one entry per node in the registry,
 * so a kind without an implementation is not offered.
 */
export function createNodeTypesRouter(registry: NodeRegistry): Router {
	const router = Router();

	// The registry is filled before the app is built and does not change afterwards.
	const catalog: NodeTypesResponse = { nodeTypes: registry.all().map(describeNode) };

	router.get("/node-types", (req, res) => {
		res.json(catalog);
	});

	return router;
}
