export type ExpressionErrorCode =
	| "EXPR_SYNTAX"
	| "EXPR_TOO_LONG"
	| "EXPR_TOO_DEEP"
	| "EXPR_FORBIDDEN_SEGMENT"
	| "EXPR_UNKNOWN_ROOT"
	| "EXPR_MISSING_REFERENCE"
	| "EXPR_CREDENTIAL_NOT_ALLOWED"
	| "EXPR_TYPE_MISMATCH";

/**
 * Every failure in this package is an ExpressionError.
 *
 * Expressions are deterministic: the same template against the same data
 * fails the same way every time, so the category is always `validation`,
 * which no default retry policy retries. The engine reads the category from
 * the error (duck-typed), which keeps this package free of dependencies.
 */
export class ExpressionError extends Error {
	readonly category = "validation";

	constructor(
		readonly code: ExpressionErrorCode,
		message: string,
		/** Offset into the expression (or template) source, when known. */
		readonly position?: number,
	) {
		super(message);
		this.name = "ExpressionError";
	}
}
