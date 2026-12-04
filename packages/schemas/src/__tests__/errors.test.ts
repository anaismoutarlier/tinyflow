import { describe, it, expect } from "vitest";
import { NodeConfigError, NodeInputError, NodeOutputError, TinyFlowError } from "../errors.js";

describe("typed errors", () => {
	it.each([
		[NodeConfigError, "NODE_CONFIG_INVALID"],
		[NodeInputError, "NODE_INPUT_INVALID"],
		[NodeOutputError, "NODE_OUTPUT_INVALID"],
	])("%o is terminal and carries a stable code", (ErrorClass, code) => {
		const error = new ErrorClass("boom");
		expect(error).toBeInstanceOf(TinyFlowError);
		expect(error).toBeInstanceOf(Error);
		expect(error.code).toBe(code);
		expect(error.retryable).toBe(false);
		expect(error.message).toBe("boom");
		expect(error.name).toBe(ErrorClass.name);
	});

	it("lets a TinyFlowError be declared retryable", () => {
		const error = new TinyFlowError("UPSTREAM_UNAVAILABLE", "try again", { retryable: true });
		expect(error.retryable).toBe(true);
		expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
	});

	it("keeps the original error as the cause", () => {
		const cause = new Error("root");
		expect(new NodeConfigError("bad config", { cause }).cause).toBe(cause);
	});
});
