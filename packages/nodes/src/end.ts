import { z } from "zod";
import { collectReferences, resolveDeep } from "@tinyflow/expressions";
import type { NodeDefinition } from "@tinyflow/schemas";
import { JsonSchema, checkTemplates } from "./shared.js";

const EndConfigSchema = z
	.object({
		// What the branch ends with: any JSON, with {{ expressions }} in its strings.
		// Omitted: the node's input.
		output: JsonSchema.optional(),
	})
	.strict()
	.superRefine((config, ctx) => {
		checkTemplates(config.output, ctx, ["output"]);
	});

export type EndConfig = z.infer<typeof EndConfigSchema>;

/**
 * Ends a branch. Its output is the result of that branch.
 *
 * It has no output ports, so it selects none (`selectedPort: null`) and
 * nothing can be scheduled after it. The executor checks the output like any
 * other step's: JSON-safe and within the size limit.
 */
export const endNode: NodeDefinition<EndConfig> = {
	kind: "end",
	category: "control",
	configSchema: EndConfigSchema,
	ports: {
		inputs: ["default"],
		outputs: [],
	},
	references(config) {
		return collectReferences(config.output);
	},
	async execute(config, input, context) {
		// `output: null` is a mapping (the result is null); only a missing key passes the input through.
		const output = config.output !== undefined ? resolveDeep(config.output, context.scope) : input;

		return {
			type: "success",
			output,
			selectedPort: null,
		};
	},
};
