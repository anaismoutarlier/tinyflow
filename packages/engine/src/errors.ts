import { ErrorCategorySchema, type ErrorCategory } from "@tinyflow/schemas";
import { sanitizeErrorMessage } from "./sanitize.js";

export interface ErrorClassification {
	/** Stable identifier persisted with the attempt. */
	code: string;
	/** What kind of failure it is. The retry policy of the step decides from it whether the step is tried again. */
	category: ErrorCategory;
	/** Sanitized, length-bounded text that is safe to persist. */
	message: string;
}

const CATEGORIES: ReadonlySet<unknown> = new Set(ErrorCategorySchema.options);

/**
 * Decides what a thrown value means for the step that threw it (decisions
 * F17 and F37, which replace D9).
 *
 * - An error that states its category (TinyFlowError, ExpressionError, and
 *   whatever a node throws) is believed.
 * - A ZodError is a validation failure.
 * - Anything else is `unknown`: it may be a transient fault or a bug. No
 *   default policy retries it; a node that knows better states a category.
 *
 * It does not say whether the step is retried: that is the policy's answer
 * (see shouldRetry), not the error's.
 *
 * Detection is structural rather than `instanceof` so that it keeps working
 * when two copies of a package are loaded.
 */
export function classifyError(error: unknown): ErrorClassification {
	const message = sanitizeErrorMessage(error);
	const fields = typeof error === "object" && error !== null ? (error as { code?: unknown; category?: unknown; name?: unknown }) : {};
	const code = typeof fields.code === "string" && fields.code !== "" ? fields.code : undefined;

	if (CATEGORIES.has(fields.category)) {
		return { code: code ?? "UNKNOWN_ERROR", category: fields.category as ErrorCategory, message };
	}

	if (fields.name === "ZodError") {
		return { code: "VALIDATION_FAILED", category: "validation", message };
	}

	return { code: code ?? "UNKNOWN_ERROR", category: "unknown", message };
}

/**
 * Renders schema validation issues as one line, e.g.
 * `fields.0.name: Required; mode: Invalid enum value`.
 * Typed structurally so the engine does not depend on zod.
 */
export function formatConfigIssues(issues: ReadonlyArray<{ path: ReadonlyArray<string | number>; message: string }>): string {
	return issues.map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message)).join("; ");
}
