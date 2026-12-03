import { z } from "zod";
import { ExpressionError, collectReferences, isSingleExpression, parseTemplate, renderTemplate, type ExpressionScope } from "@tinyflow/expressions";
import type { NodeDefinition } from "@tinyflow/schemas";
import { errorMessage, typeName } from "./shared.js";

const CONDITION_FORMS = 'a boolean, the string "true" or "false", or a single {{ expression }}';

const IfElseConfigSchema = z
	.object({
		condition: z.union([z.boolean(), z.string()], {
			errorMap: () => ({ message: `Condition must be ${CONDITION_FORMS}` }),
		}),
	})
	.strict()
	.superRefine((config, ctx) => {
		const problem = conditionProblem(config.condition);
		if (problem) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem, path: ["condition"] });
		}
	});

export type IfElseConfig = z.infer<typeof IfElseConfigSchema>;

/**
 * Routes the run to the `true` or the `false` port.
 *
 * There is no truthiness: the condition must produce an actual boolean.
 * A condition that yields 0, "", null, or "yes" fails the step instead of
 * quietly picking a branch, because a wrong branch is much harder to notice
 * than a failed step.
 */
export const ifElseNode: NodeDefinition<IfElseConfig> = {
	kind: "ifElse",
	category: "control",
	configSchema: IfElseConfigSchema,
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

function evaluateCondition(condition: boolean | string, scope: ExpressionScope): boolean {
	if (typeof condition === "boolean") return condition;
	if (condition === "true") return true;
	if (condition === "false") return false;

	const value = renderTemplate(condition, scope);
	if (typeof value !== "boolean") {
		// The type only: the value itself may be sensitive, and this message is persisted.
		throw new ExpressionError("EXPR_TYPE_MISMATCH", `Condition must evaluate to a boolean but got ${typeName(value)}`);
	}
	return value;
}

/** Returns why a condition can never work, or null if it can. */
function conditionProblem(condition: boolean | string): string | null {
	if (typeof condition === "boolean" || condition === "true" || condition === "false") return null;

	let template;
	try {
		template = parseTemplate(condition);
	} catch (error) {
		return errorMessage(error);
	}

	if (!isSingleExpression(template)) {
		return `Condition must be ${CONDITION_FORMS}, with nothing before or after the braces`;
	}

	const [part] = template.parts;
	if (part.type === "expr" && part.expression.type === "literal" && typeof part.expression.value !== "boolean") {
		return `Condition is a constant (${typeName(part.expression.value)}) and can never be a boolean`;
	}
	return null;
}
