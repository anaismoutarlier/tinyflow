import { z } from "zod";
import {
	collectReferences,
	evaluateValue,
	formatPath,
	getPath,
	parsePath,
	parseTemplate,
	type Expression,
	type ExpressionScope,
	type PathSegment,
} from "@tinyflow/expressions";
import { REDACTED, isSecretKey, redact, sanitizeForLog, sanitizeLogMessage, toJsonSafe } from "@tinyflow/engine";
import { LogLevelSchema, type NodeDefinition } from "@tinyflow/schemas";
import { checkTemplates, defineOwn, errorMessage } from "./shared.js";

export const MAX_LOG_FIELDS = 100;

/** Logged in place of a selected field that the input does not have. */
export const MISSING_FIELD = "[missing]";

const LogConfigSchema = z
	.object({
		level: LogLevelSchema.default("info"),
		// Text with optional {{ expressions }}
		message: z.string().optional(),
		// Paths into the input to log, e.g. `user.email` or `items[0].sku`. Omitted: the whole input.
		fields: z.array(z.string()).max(MAX_LOG_FIELDS).optional(),
	})
	.strict()
	.superRefine((config, ctx) => {
		checkTemplates(config.message, ctx, ["message"]);

		const seen = new Set<string>();
		(config.fields ?? []).forEach((field, index) => {
			const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ["fields", index] });

			let key: string;
			try {
				key = fieldKey(parsePath(field));
			} catch (error) {
				issue(errorMessage(error));
				return;
			}

			if (seen.has(key)) {
				issue(`Field "${field}" is listed more than once`);
				return;
			}
			seen.add(key);
		});
	});

export type LogConfig = z.infer<typeof LogConfigSchema>;

/**
 * Writes one structured record to `context.logger` and passes its input on
 * unchanged.
 *
 * Whatever reaches the logger is lossy on purpose: secrets are redacted,
 * control characters are escaped, and the record is cut to a bounded size.
 * None of that touches the output, which downstream steps still need intact.
 *
 * The two halves of the config are strict in different ways. A reference in
 * `message` that cannot be resolved fails the step, like everywhere else. A
 * path in `fields` that the input does not have is logged as "[missing]":
 * `fields` describes what to look at, and a debugging aid that fails the run
 * because one optional property is absent would get in the way.
 */
export const logNode: NodeDefinition<LogConfig> = {
	kind: "log",
	category: "utility",
	configSchema: LogConfigSchema,
	ports: {
		inputs: ["default"],
		outputs: ["default"],
	},
	references(config) {
		return collectReferences(config.message);
	},
	async execute(config, input, context) {
		// Rendered before anything is logged: a message that fails leaves no record behind.
		const message = renderMessage(config.message ?? "", context.scope);
		const data = config.fields === undefined ? input : selectFields(input, config.fields);

		context.logger.log({
			level: config.level,
			message,
			data: sanitizeForLog(data),
			runId: context.runId,
			nodeId: context.nodeId,
			attempt: context.attempt,
		});

		return {
			type: "success",
			output: input,
			selectedPort: "default",
		};
	},
};

function renderMessage(source: string, scope: ExpressionScope): string {
	let message = "";
	for (const part of parseTemplate(source).parts) {
		if (part.type === "text") {
			message += part.value;
			continue;
		}

		// Evaluated even when the result is hidden, so a missing reference still fails.
		const value = evaluateValue(part.expression, scope);
		message += readsSecret(part.expression) ? REDACTED : stringify(value);
	}
	return sanitizeLogMessage(message);
}

// Text has no keys to redact by, so the path that was read decides. This also
// hides `nodes.refreshToken.output.value`, on the assumption that a node with
// such a name produces what it is named after.
function readsSecret(expression: Expression): boolean {
	switch (expression.type) {
		case "literal":
			return false;
		case "path":
			return expression.segments.some((segment) => typeof segment === "string" && isSecretKey(segment));
		case "not":
			return readsSecret(expression.operand);
		case "binary":
		case "coalesce":
			return readsSecret(expression.left) || readsSecret(expression.right);
	}
}

function stringify(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "object" && value !== null) return JSON.stringify(redact(toJsonSafe(value)));
	return String(value);
}

function selectFields(input: unknown, fields: string[]): Record<string, unknown> {
	const data: Record<string, unknown> = {};
	for (const field of fields) {
		const segments = parsePath(field);
		const lookup = getPath(input, segments);
		defineOwn(data, fieldKey(segments), lookup.found ? lookup.value : MISSING_FIELD);
	}
	return data;
}

// The canonical spelling of a path, so `a.b` and `a["b"]` are the same field
// and the record is keyed the same way however the config wrote it.
function fieldKey(segments: PathSegment[]): string {
	return formatPath("", segments);
}
