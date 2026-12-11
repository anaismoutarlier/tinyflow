import { describe, it, expect } from "vitest";
import { NodeConfigError, NodeInputError, NodeOutputError, TinyFlowError } from "../errors.js";

describe("typed errors", () => {
	it.each([
		[NodeConfigError, "NODE_CONFIG_INVALID", "configuration"],
		[NodeInputError, "NODE_INPUT_INVALID", "validation"],
		[NodeOutputError, "NODE_OUTPUT_INVALID", "validation"],
	])("%o carries a stable code and its category", (ErrorClass, code, category) => {
		const error = new ErrorClass("boom");
		expect(error).toBeInstanceOf(TinyFlowError);
		expect(error).toBeInstanceOf(Error);
		expect(error.code).toBe(code);
		expect(error.category).toBe(category);
		expect(error.message).toBe("boom");
		expect(error.name).toBe(ErrorClass.name);
	});

	it("lets a TinyFlowError state its category", () => {
		const error = new TinyFlowError("UPSTREAM_UNAVAILABLE", "try again", { category: "server_error" });
		expect(error.category).toBe("server_error");
		expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
	});

	it("is of the category unknown when it states none", () => {
		expect(new TinyFlowError("SOMETHING", "went wrong").category).toBe("unknown");
	});

	it("does not say whether it can be retried: the policy of the step decides (decision F38)", () => {
		expect(new TinyFlowError("SOMETHING", "went wrong")).not.toHaveProperty("retryable");
		expect(new NodeConfigError("bad config")).not.toHaveProperty("retryable");
	});

	it("keeps the original error as the cause", () => {
		const cause = new Error("root");
		expect(new NodeConfigError("bad config", { cause }).cause).toBe(cause);
	});
});
