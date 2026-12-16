import { describe, it, expect } from "vitest";
import { ExpressionError } from "@tinyflow/expressions";
import { NodeConfigError } from "@tinyflow/schemas";
import { filterNode } from "../filter.js";
import { runError, runOk } from "./test-helpers.js";

// The Filter node (decisions F2, F36): the condition of If / Else, with one
// port. A pass hands the input on; a stop succeeds and selects no port, so
// everything below is skipped and the run can still succeed.

const run = (condition: unknown, input: unknown, options = {}) => runOk(filterNode, { condition }, input, options);

describe("filter — passing and stopping", () => {
	it("is a control node with one input and the one port pass", () => {
		expect(filterNode.kind).toBe("filter");
		expect(filterNode.category).toBe("control");
		expect(filterNode.ports).toEqual({ inputs: ["default"], outputs: ["pass"] });
		expect(filterNode.defaultRetry).toBeUndefined();
	});

	it("hands the input on through pass when the condition holds", async () => {
		const input = { orderId: 42, total: 250 };

		const { output, selectedPort } = await run("{{ input.total > 100 }}", input);

		expect(output).toEqual(input);
		expect(selectedPort).toBe("pass");
	});

	it("stops when the condition does not hold: the step succeeds, says so, and selects no port (decision F36)", async () => {
		const { output, selectedPort } = await run("{{ input.total > 100 }}", { total: 5 });

		expect(output).toEqual({ passed: false });
		expect(selectedPort).toBeNull();
	});

	it.each([
		[true, "pass"],
		[false, null],
		["true", "pass"],
		["false", null],
	])("takes the literal %j as the condition", async (condition, port) => {
		expect((await run(condition, { n: 1 })).selectedPort).toBe(port);
	});

	it("hands a falsy input on as it is", async () => {
		expect((await run(true, 0)).output).toBe(0);
		expect((await run(true, "")).output).toBe("");
		expect((await run(true, null)).output).toBeNull();
	});
});

describe("filter — the condition is the one of If / Else", () => {
	it("reads the input, the trigger, and upstream nodes", async () => {
		const { selectedPort } = await run('{{ trigger.source == "shop" && nodes.shape.output.total >= 100 }}', {}, { trigger: { source: "shop" }, nodes: { shape: { output: { total: 100 } } } });

		expect(selectedPort).toBe("pass");
	});

	it("gives a field that may be absent a default", async () => {
		expect((await run("{{ input.vip ?? false }}", {})).selectedPort).toBeNull();
		expect((await run("{{ input.vip ?? false }}", { vip: true })).selectedPort).toBe("pass");
	});

	it("does not coerce: a number never equals a numeric string", async () => {
		expect((await run('{{ input.n == "1" }}', { n: 1 })).selectedPort).toBeNull();
	});

	it("fails when a reference is missing instead of treating it as false", async () => {
		const error = await runError(filterNode, { condition: "{{ input.missing == 1 }}" }, {});

		expect(error).toBeInstanceOf(ExpressionError);
		expect((error as ExpressionError).code).toBe("EXPR_MISSING_REFERENCE");
	});

	it.each([
		["a number", "{{ input.n }}", { n: 1 }],
		["a string", "{{ input.s }}", { s: "yes" }],
		["null", "{{ input.nothing }}", { nothing: null }],
		["an object", "{{ input.o }}", { o: {} }],
	])("requires a boolean and fails on %s, naming the type and not the value", async (_what, condition, input) => {
		const error = await runError(filterNode, { condition }, input);

		expect(error).toBeInstanceOf(ExpressionError);
		expect((error as ExpressionError).code).toBe("EXPR_TYPE_MISMATCH");
		expect((error as Error).message).not.toContain("yes");
	});

	it("refuses a credential as the condition", async () => {
		const error = await runError(filterNode, { condition: "{{ credentials.stripe_live }}" }, {});

		expect((error as ExpressionError).code).toBe("EXPR_CREDENTIAL_NOT_ALLOWED");
	});
});

describe("filter — config validation", () => {
	const issues = (config: unknown): string[] => {
		const parsed = filterNode.configSchema.safeParse(config);
		return parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
	};

	it("accepts a boolean, the strings true and false, and a single expression", () => {
		for (const condition of [true, false, "true", "false", "{{ input.ok }}", "{{ input.total > 100 && input.vip }}"]) {
			expect(issues({ condition }), String(condition)).toEqual([]);
		}
	});

	it.each([
		["a missing condition", {}],
		["a number", { condition: 1 }],
		["text around the braces", { condition: "is {{ input.ok }}" }],
		["two expressions", { condition: "{{ input.a }}{{ input.b }}" }],
		["a constant that is no boolean", { condition: "{{ 1 }}" }],
		["an expression that does not parse", { condition: "{{ input. }}" }],
		["a key it does not know", { condition: true, port: "pass" }],
	])("refuses %s", (_what, config) => {
		expect(issues(config)).not.toEqual([]);
	});

	it("reports an invalid condition as a terminal config error before running", async () => {
		const error = await runError(filterNode, { condition: "{{ 1 }}" }, {});

		expect(error).toBeInstanceOf(NodeConfigError);
	});

	it("reports the references it reads, for static validation", () => {
		expect(filterNode.references?.(filterNode.configSchema.parse({ condition: "{{ nodes.shape.output.total > 100 }}" }))).toEqual([{ root: "nodes", segments: ["shape", "output", "total"] }]);
		expect(filterNode.references?.(filterNode.configSchema.parse({ condition: true }))).toEqual([]);
	});
});
