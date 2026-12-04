import { describe, it, expect } from "vitest";
import { ExpressionError } from "@tinyflow/expressions";
import { NodeConfigError, NodeInputError, TinyFlowError } from "@tinyflow/schemas";
import { classifyError } from "../errors.js";

describe("classifyError", () => {
	it("treats typed node errors as terminal and keeps their code", () => {
		expect(classifyError(new NodeConfigError("bad config"))).toEqual({
			code: "NODE_CONFIG_INVALID",
			retryable: false,
			message: "bad config",
		});
		expect(classifyError(new NodeInputError("bad input"))).toMatchObject({ code: "NODE_INPUT_INVALID", retryable: false });
	});

	it("treats expression errors as terminal", () => {
		const error = new ExpressionError("EXPR_MISSING_REFERENCE", "Reference input.x cannot be resolved");
		expect(classifyError(error)).toMatchObject({ code: "EXPR_MISSING_REFERENCE", retryable: false });
	});

	it("respects an explicitly retryable typed error", () => {
		const error = new TinyFlowError("UPSTREAM_UNAVAILABLE", "503 from upstream", { retryable: true });
		expect(classifyError(error)).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
	});

	it("treats a ZodError as terminal", () => {
		// Recognized by name, so the engine does not need zod as a dependency.
		const zodError = Object.assign(new Error("Expected string, received number"), { name: "ZodError", issues: [] });
		expect(classifyError(zodError)).toMatchObject({ code: "VALIDATION_FAILED", retryable: false });
	});

	it("treats unknown errors as retryable", () => {
		expect(classifyError(new Error("socket hang up"))).toEqual({ code: "UNKNOWN_ERROR", retryable: true, message: "socket hang up" });
		expect(classifyError(new TypeError("x is not a function"))).toMatchObject({ code: "UNKNOWN_ERROR", retryable: true });
		expect(classifyError("a thrown string")).toMatchObject({ code: "UNKNOWN_ERROR", retryable: true, message: "a thrown string" });
		expect(classifyError(undefined)).toMatchObject({ code: "UNKNOWN_ERROR", retryable: true });
	});

	it("ignores retryable / code properties of the wrong type", () => {
		const odd = Object.assign(new Error("odd"), { retryable: "yes", code: 42 });
		expect(classifyError(odd)).toMatchObject({ code: "UNKNOWN_ERROR", retryable: true });
	});

	it("keeps a string code from a foreign error (e.g. Node's ECONNRESET) but still retries it", () => {
		const error = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
		expect(classifyError(error)).toMatchObject({ code: "ECONNRESET", retryable: true });
	});

	it("sanitizes the message", () => {
		const error = new Error("failed with password=hunter2\nsecond line " + "x".repeat(2000));
		const { message } = classifyError(error);
		expect(message).not.toContain("hunter2");
		expect(message).not.toContain("\n");
		expect(message.length).toBeLessThanOrEqual(1000);
	});
});
