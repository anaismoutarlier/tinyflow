import { describe, it, expect } from "vitest";
import { ExpressionError } from "@tinyflow/expressions";
import { ErrorCategorySchema, NodeConfigError, NodeInputError, NodeOutputError, TinyFlowError } from "@tinyflow/schemas";
import { classifyError } from "../errors.js";

describe("classifyError", () => {
	it("keeps the code and the category of a typed node error", () => {
		expect(classifyError(new NodeConfigError("bad config"))).toEqual({
			code: "NODE_CONFIG_INVALID",
			category: "configuration",
			message: "bad config",
		});
		expect(classifyError(new NodeInputError("bad input"))).toMatchObject({ code: "NODE_INPUT_INVALID", category: "validation" });
		expect(classifyError(new NodeOutputError("bad output"))).toMatchObject({ code: "NODE_OUTPUT_INVALID", category: "validation" });
	});

	it("puts an expression error in the category validation", () => {
		const error = new ExpressionError("EXPR_MISSING_REFERENCE", "Reference input.x cannot be resolved");
		expect(classifyError(error)).toMatchObject({ code: "EXPR_MISSING_REFERENCE", category: "validation" });
	});

	it.each(ErrorCategorySchema.options)("believes an error that states the category %s", (category) => {
		const error = new TinyFlowError("SOME_CODE", "it failed", { category });
		expect(classifyError(error)).toEqual({ code: "SOME_CODE", category, message: "it failed" });
	});

	it("believes a category on an error of any class", () => {
		// Read from the value, not from its class, so it keeps working when two copies of a package are loaded.
		const error = Object.assign(new Error("503 from upstream"), { code: "HTTP_503", category: "server_error" });
		expect(classifyError(error)).toMatchObject({ code: "HTTP_503", category: "server_error" });
	});

	it("puts a ZodError in the category validation", () => {
		// Recognized by name, so the engine does not need zod as a dependency.
		const zodError = Object.assign(new Error("Expected string, received number"), { name: "ZodError", issues: [] });
		expect(classifyError(zodError)).toMatchObject({ code: "VALIDATION_FAILED", category: "validation" });
	});

	it("puts an error that states no category in the category unknown (decision F37)", () => {
		expect(classifyError(new Error("socket hang up"))).toEqual({ code: "UNKNOWN_ERROR", category: "unknown", message: "socket hang up" });
		expect(classifyError(new TypeError("x is not a function"))).toMatchObject({ code: "UNKNOWN_ERROR", category: "unknown" });
		expect(classifyError("a thrown string")).toMatchObject({ code: "UNKNOWN_ERROR", category: "unknown", message: "a thrown string" });
		expect(classifyError(undefined)).toMatchObject({ code: "UNKNOWN_ERROR", category: "unknown" });
		expect(classifyError(new TinyFlowError("SOMETHING", "went wrong"))).toMatchObject({ code: "SOMETHING", category: "unknown" });
	});

	it("ignores a category it does not know, and a code of the wrong type", () => {
		expect(classifyError(Object.assign(new Error("odd"), { category: "flaky", code: 42 }))).toMatchObject({ code: "UNKNOWN_ERROR", category: "unknown" });
		expect(classifyError(Object.assign(new Error("odd"), { category: 7 }))).toMatchObject({ category: "unknown" });
	});

	it("no longer reads `retryable`: an error cannot ask for a retry (decision F38)", () => {
		const error = Object.assign(new Error("try me again"), { retryable: true });
		expect(classifyError(error)).toEqual({ code: "UNKNOWN_ERROR", category: "unknown", message: "try me again" });
	});

	it("keeps a string code from a foreign error (e.g. Node's ECONNRESET) without guessing its category", () => {
		const error = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
		expect(classifyError(error)).toMatchObject({ code: "ECONNRESET", category: "unknown" });
	});

	it("passes on how long the other side asked to wait (decision F46)", () => {
		const error = Object.assign(new TinyFlowError("HTTP_ERROR_STATUS", "POST api.example.com answered 429", { category: "rate_limited" }), { retryAfterMs: 30_000 });
		expect(classifyError(error)).toEqual({ code: "HTTP_ERROR_STATUS", category: "rate_limited", message: "POST api.example.com answered 429", retryAfterMs: 30_000 });

		expect(classifyError(Object.assign(new TinyFlowError("X", "now", { category: "server_error" }), { retryAfterMs: 0 }))).toMatchObject({ retryAfterMs: 0 });
		// Read from the value like the category, whatever the class of the error.
		expect(classifyError(Object.assign(new Error("busy"), { category: "rate_limited", retryAfterMs: 1500 }))).toMatchObject({ category: "rate_limited", retryAfterMs: 1500 });
	});

	it.each([undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, "30", true, { ms: 30 }])("states no wait for an error whose retryAfterMs is %s", (retryAfterMs) => {
		const error = Object.assign(new TinyFlowError("SOME_CODE", "it failed", { category: "rate_limited" }), { retryAfterMs });
		expect(classifyError(error)).toEqual({ code: "SOME_CODE", category: "rate_limited", message: "it failed" });
	});

	it("sanitizes the message", () => {
		const error = new Error("failed with password=hunter2\nsecond line " + "x".repeat(2000));
		const { message } = classifyError(error);
		expect(message).not.toContain("hunter2");
		expect(message).not.toContain("\n");
		expect(message.length).toBeLessThanOrEqual(1000);
	});
});
