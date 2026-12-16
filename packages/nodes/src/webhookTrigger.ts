import { z } from "zod";
import { LIMITS, findJsonProblem } from "@tinyflow/engine";
import { NodeInputError, type NodeDefinition } from "@tinyflow/schemas";

// A header name as HTTP writes one (RFC 9110, `token`), as the HTTP Request node checks one.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const MAX_PREFIX_LENGTH = 32;

const HeaderNameSchema = z.string().regex(HEADER_NAME, "A header name is made of letters, digits, and the characters !#$%&'*+-.^_`|~");

const WebhookTriggerConfigSchema = z
	.object({
		// When given, every request must carry a signature (decision F32): an
		// HMAC-SHA256 of the raw body with the workflow's signing secret, in
		// this header, after this prefix (`sha256=`), in this encoding.
		signature: z
			.object({
				header: HeaderNameSchema,
				prefix: z
					.string()
					.max(MAX_PREFIX_LENGTH)
					.regex(/^[ -~]*$/, "A prefix is printable ASCII")
					.optional(),
				encoding: z.enum(["hex", "base64"]).default("hex"),
			})
			.strict()
			.optional(),
		// The header that carries the delivery ID of the sender (decision F33):
		// a delivery that arrives twice starts one run. Without it, every request is a run.
		deliveryIdHeader: HeaderNameSchema.optional(),
	})
	.strict();

export type WebhookTriggerConfig = z.infer<typeof WebhookTriggerConfigSchema>;

/**
 * Starts a run from a webhook request (decisions F31 to F33). The receiver
 * (`POST /api/hooks/:webhookToken`) checks the token, the signature, and the
 * limits, and hands the run its payload: `{ body, headers, query }` of the
 * request, without the headers that authenticate it. The node passes that on
 * as its output, which every later step sees as `trigger`.
 *
 * The config is read by the receiver, not by the node: it says how a
 * signature and a delivery ID are read from a request. A test run of the
 * draft hands the node a payload written by hand, and the node takes any
 * JSON, as the manual trigger does.
 */
export const webhookTriggerNode: NodeDefinition<WebhookTriggerConfig> = {
	kind: "webhookTrigger",
	category: "trigger",
	configSchema: WebhookTriggerConfigSchema,
	ports: {
		inputs: [],
		outputs: ["default"],
	},
	async execute(_config, input) {
		const payload = input ?? {};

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
