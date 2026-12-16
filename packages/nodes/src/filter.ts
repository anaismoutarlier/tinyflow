import { collectReferences } from "@tinyflow/expressions";
import type { NodeDefinition } from "@tinyflow/schemas";
import { ConditionConfigSchema, evaluateCondition, type ConditionConfig } from "./condition.js";

export type FilterConfig = ConditionConfig;

/**
 * Lets a run go on, or stops it (decisions F2, F36).
 *
 * The condition is the one of If / Else. When it holds, the input is handed
 * on through the port `pass`. When it does not, the step succeeds all the
 * same, says so in its output, and selects no port: everything below it is
 * skipped, and the run can still succeed. A Filter that stops is a decision,
 * not a failure and not a step that never ran.
 */
export const filterNode: NodeDefinition<FilterConfig> = {
	kind: "filter",
	category: "control",
	configSchema: ConditionConfigSchema,
	ports: {
		inputs: ["default"],
		outputs: ["pass"],
	},
	references(config) {
		return collectReferences(config.condition);
	},
	async execute(config, input, context) {
		if (evaluateCondition(config.condition, context.scope)) {
			return { type: "success", output: input, selectedPort: "pass" };
		}
		return { type: "success", output: { passed: false }, selectedPort: null };
	},
};
