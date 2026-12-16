import type { NodeRegistry } from "@tinyflow/engine";
import type { NodeDefinition } from "@tinyflow/schemas";
import { delayNode } from "./delay.js";
import { endNode } from "./end.js";
import { filterNode } from "./filter.js";
import { createHttpRequestNode, httpRequestNode, type HttpRequestNodeOptions } from "./httpRequest.js";
import { ifElseNode } from "./ifElse.js";
import { logNode } from "./log.js";
import { manualTriggerNode } from "./manualTrigger.js";
import { setNode } from "./set.js";
import { webhookTriggerNode } from "./webhookTrigger.js";

export { manualTriggerNode, type ManualTriggerConfig } from "./manualTrigger.js";
export { webhookTriggerNode, type WebhookTriggerConfig } from "./webhookTrigger.js";
export { setNode, MAX_SET_FIELDS, type SetConfig } from "./set.js";
export { ifElseNode, type IfElseConfig } from "./ifElse.js";
export { filterNode, type FilterConfig } from "./filter.js";
export { CONDITION_FORMS, ConditionConfigSchema, conditionProblem, evaluateCondition, type ConditionConfig } from "./condition.js";
export { delayNode, MAX_DELAY_MS, MIN_DELAY_MS, type DelayConfig } from "./delay.js";
export {
	createHttpRequestNode,
	httpRequestNode,
	HttpRequestError,
	HTTP_METHODS,
	DEFAULT_HTTP_TIMEOUT_MS,
	MIN_HTTP_TIMEOUT_MS,
	MAX_HTTP_TIMEOUT_MS,
	MAX_HTTP_REDIRECTS,
	MAX_HTTP_HEADERS,
	MAX_HTTP_QUERY_PARAMETERS,
	MAX_HTTP_REQUEST_BODY_BYTES,
	DEFAULT_IDEMPOTENCY_HEADER,
	type HttpRequestConfig,
	type HttpRequestNodeOptions,
} from "./httpRequest.js";
export { parseAllowedPrivateHosts } from "./httpAddress.js";
export type { ResolveName, ResolvedAddress } from "./httpClient.js";
export { logNode, MAX_LOG_FIELDS, MISSING_FIELD, type LogConfig } from "./log.js";
export { endNode, type EndConfig } from "./end.js";

/** The Phase 1 nodes, and the Delay and HTTP Request nodes of Phase 4. Each lives in its own file. */
export const builtinNodes: NodeDefinition[] = [manualTriggerNode, webhookTriggerNode, setNode, ifElseNode, filterNode, delayNode, httpRequestNode, logNode, endNode];

/**
 * Registers the built-in nodes. The options are those of the HTTP Request
 * node: the API and the worker hand in the exceptions of the installation
 * (decisions F7 and F47), and the node that is registered is then one that
 * knows them rather than the exported one.
 */
export function registerBuiltinNodes(registry: NodeRegistry, options?: HttpRequestNodeOptions): NodeRegistry {
	for (const node of builtinNodes) {
		registry.register(node === httpRequestNode && options !== undefined ? createHttpRequestNode(options) : node);
	}
	return registry;
}
