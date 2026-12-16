import { z } from "zod";
import { ExpressionError, isSingleExpression, parseTemplate, renderTemplate, type ExpressionScope } from "@tinyflow/expressions";
import { errorMessage, typeName } from "./shared.js";

// The condition of the If / Else and Filter nodes (decisions D4, F2): a
// boolean, the string "true" or "false", or a single {{ expression }} that
// evaluates to a boolean. Shared, so that the two nodes decide alike.

export const CONDITION_FORMS = 'a boolean, the string "true" or "false", or a single {{ expression }}';

/** The config of a node that is one condition: `{ condition }`, checked as far as a config can be. */
export const ConditionConfigSchema = z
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

export type ConditionConfig = z.infer<typeof ConditionConfigSchema>;

/**
 * Decides the condition. There is no truthiness: it must produce an actual
 * boolean. A condition that yields 0, "", null, or "yes" fails the step
 * instead of quietly deciding, because a wrong decision is much harder to
 * notice than a failed step.
 */
export function evaluateCondition(condition: boolean | string, scope: ExpressionScope): boolean {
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
export function conditionProblem(condition: boolean | string): string | null {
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
