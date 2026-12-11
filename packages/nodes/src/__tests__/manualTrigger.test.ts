import { describe, it, expect } from "vitest";
import { NodeConfigError, NodeInputError } from "@tinyflow/schemas";
import { manualTriggerNode } from "../manualTrigger.js";
import { runError, runOk } from "./test-helpers.js";

describe("manualTrigger", () => {
	it("declares no inputs and one output", () => {
		expect(manualTriggerNode.kind).toBe("manualTrigger");
		expect(manualTriggerNode.ports).toEqual({ inputs: [], outputs: ["default"] });
	});

	it.each([[{ orderId: 42, items: ["a", "b"] }], [[1, 2, 3]], ["text"], [0], [false]])("passes the run payload %j through", async (payload) => {
		const { output, selectedPort } = await runOk(manualTriggerNode, {}, payload);
		expect(output).toEqual(payload);
		expect(selectedPort).toBe("default");
	});

	it.each([[undefined], [null]])("uses defaultPayload when the run has no payload (%s)", async (payload) => {
		const { output } = await runOk(manualTriggerNode, { defaultPayload: { source: "manual" } }, payload);
		expect(output).toEqual({ source: "manual" });
	});

	it.each([[undefined], [null]])("produces an empty object when there is neither a payload nor a default (%s)", async (payload) => {
		const { output } = await runOk(manualTriggerNode, {}, payload);
		expect(output).toEqual({});
	});

	it("prefers the run payload over defaultPayload", async () => {
		const { output } = await runOk(manualTriggerNode, { defaultPayload: { source: "default" } }, { source: "run" });
		expect(output).toEqual({ source: "run" });
	});

	it("keeps a falsy payload instead of replacing it with the default", async () => {
		const { output } = await runOk(manualTriggerNode, { defaultPayload: { source: "default" } }, 0);
		expect(output).toBe(0);
	});

	it("treats {{ }} in the payload as data, not as an expression", async () => {
		const payload = { note: "{{ nodes.secret.output }}" };
		const { output } = await runOk(manualTriggerNode, {}, payload, { nodes: { secret: { output: "leak" } } });
		expect(output).toEqual(payload);
	});

	it.each([
		["a Date", { at: new Date(0) }],
		["NaN", { n: NaN }],
		["a nested undefined", { a: { b: undefined } }],
		["a function", { fn: () => 1 }],
		["a NUL character", { s: "a\u0000b" }],
	])("rejects a payload that is not JSON-safe: %s", async (_label, payload) => {
		const error = await runError(manualTriggerNode, {}, payload);
		expect(error).toBeInstanceOf(NodeInputError);
		expect((error as NodeInputError).category).toBe("validation");
	});

	it("rejects a payload larger than the limit", async () => {
		const error = await runError(manualTriggerNode, {}, { blob: "x".repeat(300 * 1024) });
		expect(error).toBeInstanceOf(NodeInputError);
		expect((error as Error).message).toMatch(/bytes/);
	});

	it("rejects unknown config keys", async () => {
		expect(await runError(manualTriggerNode, { defaultPaylod: {} }, {})).toBeInstanceOf(NodeConfigError);
	});

	it.each([
		["NaN", { defaultPayload: { n: NaN } }],
		["a Date", { defaultPayload: new Date(0) }],
		["an oversized value", { defaultPayload: "x".repeat(300 * 1024) }],
	])("rejects a defaultPayload that is not storable JSON: %s", (_label, config) => {
		expect(manualTriggerNode.configSchema.safeParse(config).success).toBe(false);
	});

	it("accepts any JSON as defaultPayload, including null", () => {
		expect(manualTriggerNode.configSchema.safeParse({ defaultPayload: null }).success).toBe(true);
		expect(manualTriggerNode.configSchema.safeParse({ defaultPayload: [1, "two", { three: 3 }] }).success).toBe(true);
	});
});
