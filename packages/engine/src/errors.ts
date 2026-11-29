import { sanitizeErrorMessage } from "./sanitize.js";

export interface ErrorClassification {
	/** Stable identifier persisted with the attempt. */
	code: string;
	/** Whether running the same step again could succeed. */
	retryable: boolean;
	/** Sanitized, length-bounded text that is safe to persist. */
	message: string;
}

/**
 * Decides what a thrown value means for the step that threw it (decision D9).
 *
 * - An error that says so itself (`retryable: boolean`, i.e. TinyFlowError
 *   and ExpressionError) is believed. Those are deterministic failures —
 *   bad config, bad input, bad expression — and are terminal.
 * - A ZodError is a validation failure and terminal.
 * - Anything else is unknown: it may be a transient fault (network, database)
 *   or a bug. It is retried; the worker's attempt cap keeps a deterministic
 *   bug from retrying forever.
 *
 * Detection is structural rather than `instanceof` so that it keeps working
 * when two copies of a package are loaded.
 */
export function classifyError(error: unknown): ErrorClassification {
	const message = sanitizeErrorMessage(error);
	const fields = typeof error === "object" && error !== null ? (error as { code?: unknown; retryable?: unknown; name?: unknown }) : {};
	const code = typeof fields.code === "string" && fields.code !== "" ? fields.code : undefined;

	if (typeof fields.retryable === "boolean") {
		return { code: code ?? "UNKNOWN_ERROR", retryable: fields.retryable, message };
	}

	if (fields.name === "ZodError") {
		return { code: "VALIDATION_FAILED", retryable: false, message };
	}

	return { code: code ?? "UNKNOWN_ERROR", retryable: true, message };
}

/**
 * Renders schema validation issues as one line, e.g.
 * `fields.0.name: Required; mode: Invalid enum value`.
 * Typed structurally so the engine does not depend on zod.
 */
export function formatConfigIssues(issues: ReadonlyArray<{ path: ReadonlyArray<string | number>; message: string }>): string {
	return issues.map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message)).join("; ");
}
