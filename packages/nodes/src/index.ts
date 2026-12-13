import type { NodeRegistry } from "@tinyflow/engine";
import type { NodeDefinition } from "@tinyflow/schemas";
import { delayNode } from "./delay.js";
import { endNode } from "./end.js";
import { ifElseNode } from "./ifElse.js";
import { logNode } from "./log.js";
import { manualTriggerNode } from "./manualTrigger.js";
import { setNode } from "./set.js";

export { manualTriggerNode, type ManualTriggerConfig } from "./manualTrigger.js";
export { setNode, MAX_SET_FIELDS, type SetConfig } from "./set.js";
export { ifElseNode, type IfElseConfig } from "./ifElse.js";
export { delayNode, MAX_DELAY_MS, MIN_DELAY_MS, type DelayConfig } from "./delay.js";
export { logNode, MAX_LOG_FIELDS, MISSING_FIELD, type LogConfig } from "./log.js";
export { endNode, type EndConfig } from "./end.js";

/** The Phase 1 nodes, and the Delay node of Phase 4. Each lives in its own file. */
export const builtinNodes: NodeDefinition[] = [manualTriggerNode, setNode, ifElseNode, delayNode, logNode, endNode];

export function registerBuiltinNodes(registry: NodeRegistry): NodeRegistry {
	for (const node of builtinNodes) {
		registry.register(node);
	}
	return registry;
}
