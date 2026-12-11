import type { ErrorCategory } from "./workflow.js";

/**
 * Base class for errors the engine knows how to classify.
 *
 * `category` says what kind of failure this is. The error does not say
 * whether the step is tried again: the retry policy of the step decides that
 * from the category (decision F38). `code` is a stable identifier that is
 * persisted with the attempt, so failures can be grouped without parsing
 * messages.
 */
export class TinyFlowError extends Error {
	readonly code: string;
	readonly category: ErrorCategory;
	/** The underlying error, when this one wraps another. */
	readonly cause?: unknown;

	constructor(code: string, message: string, options: { category?: ErrorCategory; cause?: unknown } = {}) {
		super(message);
		this.name = new.target.name;
		this.code = code;
		this.category = options.category ?? "unknown";
		if (options.cause !== undefined) {
			this.cause = options.cause;
		}
	}
}

/** The node's config is invalid. Retrying cannot help: the workflow definition has to change. */
export class NodeConfigError extends TinyFlowError {
	constructor(message: string, options: { cause?: unknown } = {}) {
		super("NODE_CONFIG_INVALID", message, { ...options, category: "configuration" });
	}
}

/** The node received input it cannot work with (wrong shape, not JSON-safe, too large). */
export class NodeInputError extends TinyFlowError {
	constructor(message: string, options: { cause?: unknown } = {}) {
		super("NODE_INPUT_INVALID", message, { ...options, category: "validation" });
	}
}

/** The node produced something that must not be persisted (not JSON-safe, too large, undeclared port). */
export class NodeOutputError extends TinyFlowError {
	constructor(message: string, options: { cause?: unknown } = {}) {
		super("NODE_OUTPUT_INVALID", message, { ...options, category: "validation" });
	}
}
