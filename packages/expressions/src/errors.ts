export type ExpressionErrorCode =
	| "EXPR_SYNTAX"
	| "EXPR_TOO_LONG"
	| "EXPR_TOO_DEEP"
	| "EXPR_FORBIDDEN_SEGMENT"
	| "EXPR_UNKNOWN_ROOT"
	| "EXPR_MISSING_REFERENCE"
	| "EXPR_TYPE_MISMATCH";

/**
 * Every failure in this package is an ExpressionError.
 *
 * Expressions are deterministic: the same template against the same data
 * fails the same way every time, so `retryable` is always false. The engine
 * classifies errors by that flag (duck-typed), which keeps this package free
 * of dependencies.
 */
export class ExpressionError extends Error {
	readonly retryable = false;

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
