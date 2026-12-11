import { describe, it, expect } from "vitest";
import { ExpressionError } from "@tinyflow/expressions";
import { NodeConfigError, NodeOutputError } from "@tinyflow/schemas";
import { endNode } from "../end.js";
import { runError, runOk } from "./test-helpers.js";

const valid = (config: unknown): boolean => endNode.configSchema.safeParse(config).success;

describe("end", () => {
	it("declares one input and no outputs", () => {
		expect(endNode.kind).toBe("end");
		expect(endNode.ports).toEqual({ inputs: ["default"], outputs: [] });
	});

	it("passes its input through as the final output and selects no port", async () => {
		const input = { status: "completed", items: [1, 2] };
		const { output, selectedPort } = await runOk(endNode, {}, input);

		expect(output).toEqual(input);
		expect(selectedPort).toBeNull();
	});

	it("builds the final output from the output mapping", async () => {
		const config = {
			output: {
				orderId: "{{ input.id }}",
				summary: "Order {{ input.id }} for {{ trigger.user }}",
				customer: { email: "{{ nodes.fetchCustomer.output.email }}", lines: "{{ input.lines }}" },
				fixed: [1, "two", null],
			},
		};
		const { output, selectedPort } = await runOk(
			endNode,
			config,
			{ id: 7, lines: [{ sku: "A" }], internal: "not in the output" },
			{ trigger: { user: "ada" }, nodes: { fetchCustomer: { output: { email: "c@example.com" } } } },
		);

		expect(output).toEqual({
			orderId: 7,
			summary: "Order 7 for ada",
			customer: { email: "c@example.com", lines: [{ sku: "A" }] },
			fixed: [1, "two", null],
		});
		expect(selectedPort).toBeNull();
	});

	it.each([
		["a single reference", "{{ input.total }}", 12.5],
		["a literal string", "done", "done"],
		["a literal number", 0, 0],
		["a literal false", false, false],
		["null", null, null],
		["an empty object", {}, {}],
	])("accepts %s as the output mapping", async (_label, mapping, expected) => {
		const { output } = await runOk(endNode, { output: mapping }, { total: 12.5 });
		expect(output).toEqual(expected);
	});

	it("does not evaluate {{ }} that arrives in the data", async () => {
		const input = { comment: "{{ nodes.vault.output.key }}" };
		const { output } = await runOk(endNode, { output: { echo: "{{ input.comment }}" } }, input, { nodes: { vault: { output: { key: "leak" } } } });
		expect(output).toEqual({ echo: "{{ nodes.vault.output.key }}" });
	});

	it("fails with a terminal expression error when the mapping references something missing", async () => {
		const error = await runError(endNode, { output: { id: "{{ input.id }}" } }, {});
		expect(error).toBeInstanceOf(ExpressionError);
		expect((error as ExpressionError).code).toBe("EXPR_MISSING_REFERENCE");
		expect((error as ExpressionError).category).toBe("validation");
	});

	it("rejects a final output that is larger than the limit", async () => {
		const input = { blob: "x".repeat(100 * 1024) };
		const config = { output: { a: "{{ input.blob }}", b: "{{ input.blob }}", c: "{{ input.blob }}" } };
		expect(await runError(endNode, config, input)).toBeInstanceOf(NodeOutputError);
	});

	it("rejects a passed-through input that is not JSON-safe", async () => {
		expect(await runError(endNode, {}, { at: new Date(0) })).toBeInstanceOf(NodeOutputError);
		expect(await runError(endNode, {}, undefined)).toBeInstanceOf(NodeOutputError);
	});

	it.each([
		["an unknown key", { outptu: {} }],
		["a mapping that is not JSON", { output: { n: NaN } }],
		["a template that does not parse", { output: { id: "{{ input. }}" } }],
		["a nested template that does not parse", { output: { list: [{ id: "{{ input.id" }] } }],
		["a reference to env", { output: "{{ env.SECRET }}" }],
		["a forbidden path segment", { output: "{{ input.__proto__ }}" }],
	])("rejects %s in the config", (_label, config) => {
		expect(valid(config)).toBe(false);
	});

	it("reports an invalid config as a terminal config error", async () => {
		const error = await runError(endNode, { output: { id: "{{ input. }}" } }, {});
		expect(error).toBeInstanceOf(NodeConfigError);
		expect((error as Error).message).toContain("output");
	});

	it("reports the references in its mapping, for static validation", () => {
		const config = endNode.configSchema.parse({ output: { a: "{{ nodes.shape.output.id }}", b: ["{{ trigger.user }}"] } });
		expect(endNode.references?.(config)).toEqual([
			{ root: "nodes", segments: ["shape", "output", "id"] },
			{ root: "trigger", segments: ["user"] },
		]);
		expect(endNode.references?.(endNode.configSchema.parse({}))).toEqual([]);
	});
});
