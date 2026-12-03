import { z } from "zod";
import { LIMITS, findJsonProblem } from "@tinyflow/engine";
import { NodeInputError, type NodeDefinition } from "@tinyflow/schemas";
import { JsonSchema } from "./shared.js";

const ManualTriggerConfigSchema = z
	.object({
		// Used when a run is started without a payload. A literal: the trigger is
		// the first step, so there is nothing an expression could refer to.
		defaultPayload: JsonSchema.optional(),
	})
	.strict();

export type ManualTriggerConfig = z.infer<typeof ManualTriggerConfigSchema>;

/**
 * Starts a run. Its input is the payload the run was created with, and its
 * output is what every later step sees as `trigger`.
 *
 * The payload is the one value in a run that comes straight from outside, so
 * this is where it is checked: later steps can rely on it being plain,
 * bounded JSON.
 */
export const manualTriggerNode: NodeDefinition<ManualTriggerConfig> = {
	kind: "manualTrigger",
	category: "trigger",
	configSchema: ManualTriggerConfigSchema,
	ports: {
		inputs: [],
		outputs: ["default"],
	},
	async execute(config, input) {
		// Only a missing payload falls back; 0, false and "" are real payloads.
		const payload = input ?? config.defaultPayload ?? {};

		const problem = findJsonProblem(payload, { maxBytes: LIMITS.nodeOutputBytes });
		if (problem) {
			throw new NodeInputError(`Trigger payload cannot be used: ${problem}`);
		}

		return {
			type: "success",
			output: payload,
			selectedPort: "default",
		};
	},
};
