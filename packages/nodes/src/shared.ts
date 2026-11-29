import { z } from "zod";
import { collectReferences } from "@tinyflow/expressions";
import { LIMITS, findJsonProblem } from "@tinyflow/engine";

/**
 * Any JSON value that TinyFlow could store as a step output.
 *
 * Configs normally arrive from a JSONB column and are JSON by construction,
 * but a definition can also be built in code; this keeps NaN, undefined,
 * Dates and the like out of configs either way.
 */
export const JsonSchema = z.unknown().superRefine((value, ctx) => {
	if (value === undefined) {
		ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Required" });
		return;
	}
	const problem = findJsonProblem(value, { maxBytes: LIMITS.nodeOutputBytes });
	if (problem) {
		ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Not valid JSON for a step value (${problem})` });
	}
});

/**
 * Schema refinement: every string inside `value` must be a template that
 * parses. Reports the parser's message at `path`, so a broken expression is
 * found when the workflow is saved rather than when a run reaches the node.
 */
export function checkTemplates(value: unknown, ctx: z.RefinementCtx, path: (string | number)[] = []): void {
	try {
		collectReferences(value);
	} catch (error) {
		ctx.addIssue({ code: z.ZodIssueCode.custom, message: errorMessage(error), path });
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Describes a value's type for error messages, without revealing the value. */
export function typeName(value: unknown): string {
	if (value === null) return "null";
	if (value === undefined) return "undefined";
	if (Array.isArray(value)) return "an array";
	if (typeof value === "object") return "an object";
	if (typeof value === "string") return "a string";
	if (typeof value === "number") return "a number";
	if (typeof value === "boolean") return "a boolean";
	return typeof value;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/**
 * Sets a property whose key comes from config or data. Plain assignment would
 * invoke the `__proto__` setter for that key; this always creates an ordinary
 * own property.
 */
export function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}
