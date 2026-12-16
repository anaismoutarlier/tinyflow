import { collectReferences } from "@tinyflow/expressions";
import type { NodeDefinition } from "@tinyflow/schemas";
import { ConditionConfigSchema, evaluateCondition, type ConditionConfig } from "./condition.js";

export type IfElseConfig = ConditionConfig;

/**
 * Routes the run to the `true` or the `false` port.
 *
 * The condition is the shared one (condition.ts): an actual boolean, never
 * truthiness. A condition that yields 0, "", null, or "yes" fails the step
 * instead of quietly picking a branch, because a wrong branch is much harder
 * to notice than a failed step.
 */
export const ifElseNode: NodeDefinition<IfElseConfig> = {
	kind: "ifElse",
	category: "control",
	configSchema: ConditionConfigSchema,
	ports: {
		inputs: ["default"],
		outputs: ["true", "false"],
	},
	references(config) {
		return collectReferences(config.condition);
	},
	async execute(config, input, context) {
		const result = evaluateCondition(config.condition, context.scope);

		return {
			type: "success",
			output: input,
			selectedPort: result ? "true" : "false",
		};
	},
};
