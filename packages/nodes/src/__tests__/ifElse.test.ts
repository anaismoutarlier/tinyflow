import { describe, it, expect } from "vitest";
import { ExpressionError } from "@tinyflow/expressions";
import { NodeConfigError } from "@tinyflow/schemas";
import { ifElseNode } from "../ifElse.js";
import { runError, runOk } from "./test-helpers.js";

const valid = (config: unknown): boolean => ifElseNode.configSchema.safeParse(config).success;

const portFor = async (condition: unknown, input: unknown = {}, options = {}): Promise<string | null> =>
	(await runOk(ifElseNode, { condition }, input, options)).selectedPort;

const errorCodeFor = async (condition: unknown, input: unknown = {}): Promise<string | undefined> => {
	const error = await runError(ifElseNode, { condition }, input);
	return error instanceof ExpressionError ? error.code : `not an ExpressionError: ${String(error)}`;
};

describe("ifElse — routing", () => {
	it("declares one input and the ports true and false", () => {
		expect(ifElseNode.kind).toBe("ifElse");
		expect(ifElseNode.ports).toEqual({ inputs: ["default"], outputs: ["true", "false"] });
	});

	it.each([
		[true, "true"],
		[false, "false"],
		["true", "true"],
		["false", "false"],
	])("routes the literal condition %j to port %s", async (condition, port) => {
		expect(await portFor(condition)).toBe(port);
	});

	it("passes the input through unchanged on either port", async () => {
		const input = { order: { total: 5 }, tags: ["a"] };
		expect((await runOk(ifElseNode, { condition: true }, input)).output).toEqual(input);
		expect((await runOk(ifElseNode, { condition: false }, input)).output).toEqual(input);
	});

	const input = { total: 150, limit: 150, status: "paid", vip: true, banned: false, note: null, tags: ["a", "b"], user: { age: 30 } };

	it.each([
		["{{ input.total == 150 }}", "true"],
		["{{ input.total == 151 }}", "false"],
		["{{ input.total != 151 }}", "true"],
		["{{ input.total != input.limit }}", "false"],
		["{{ input.total > 100 }}", "true"],
		["{{ input.total > 150 }}", "false"],
		["{{ input.total >= 150 }}", "true"],
		["{{ input.total < 150 }}", "false"],
		["{{ input.total <= 150 }}", "true"],
		['{{ input.status == "paid" }}', "true"],
		["{{ input.status == 'open' }}", "false"],
		['{{ input.status < "zzz" }}', "true"],
		["{{ input.vip }}", "true"],
		["{{ input.banned }}", "false"],
		["{{ !input.banned }}", "true"],
		["{{ !!input.vip }}", "true"],
		["{{ input.vip && input.banned }}", "false"],
		["{{ input.vip || input.banned }}", "true"],
		["{{ input.vip && !input.banned }}", "true"],
		["{{ input.user.age >= 18 }}", "true"],
		['{{ input.tags[0] == "a" }}', "true"],
		['{{ input["status"] == "paid" }}', "true"],
		["{{ true }}", "true"],
		["{{ false }}", "false"],
	])("evaluates %s to port %s", async (condition, port) => {
		expect(await portFor(condition, input)).toBe(port);
	});

	it("gives && a higher precedence than ||", async () => {
		// true || (false && false), not (true || false) && false
		expect(await portFor("{{ input.vip || input.banned && input.banned }}", input)).toBe("true");
	});

	it("gives comparisons a higher precedence than && and ||", async () => {
		expect(await portFor('{{ input.total > 100 && input.status == "paid" || input.banned }}', input)).toBe("true");
	});

	it("respects parentheses", async () => {
		expect(await portFor("{{ (input.vip || input.banned) && input.banned }}", input)).toBe("false");
		expect(await portFor("{{ !(input.vip && input.banned) }}", input)).toBe("true");
	});

	it("does not coerce types: a number never equals a numeric string", async () => {
		expect(await portFor('{{ input.total == "150" }}', input)).toBe("false");
		expect(await portFor('{{ input.total != "150" }}', input)).toBe("true");
	});

	it("treats null as a value that can be compared", async () => {
		expect(await portFor("{{ input.note == null }}", input)).toBe("true");
		expect(await portFor("{{ input.note != null }}", input)).toBe("false");
		expect(await portFor("{{ input.total == null }}", input)).toBe("false");
	});

	it("compares objects and arrays by structure", async () => {
		expect(await portFor("{{ input.a == input.b }}", { a: { x: [1, 2] }, b: { x: [1, 2] } })).toBe("true");
		expect(await portFor("{{ input.a == input.b }}", { a: { x: [1, 2] }, b: { x: [2, 1] } })).toBe("false");
	});

	it("reads the trigger payload and upstream node outputs", async () => {
		const options = { trigger: { force: false }, nodes: { check: { output: { ok: true } } } };
		expect(await portFor("{{ nodes.check.output.ok && !trigger.force }}", {}, options)).toBe("true");
	});

	it("does not evaluate the right side when the left side decides", async () => {
		// input.missing would be an error if it were read
		expect(await portFor("{{ input.banned && input.missing }}", input)).toBe("false");
		expect(await portFor("{{ input.vip || input.missing }}", input)).toBe("true");
	});
});

describe("ifElse — optional data (??)", () => {
	it("branches on a field that may be absent by giving it a default", async () => {
		expect(await portFor("{{ input.discount ?? 0 > 0 }}", { discount: 10 })).toBe("true");
		expect(await portFor("{{ input.discount ?? 0 > 0 }}", {})).toBe("false");
		expect(await portFor("{{ input.discount ?? 0 > 0 }}", { discount: null })).toBe("false");
	});

	it("uses a boolean flag that may be absent", async () => {
		expect(await portFor("{{ input.vip ?? false }}", {})).toBe("false");
		expect(await portFor("{{ input.vip ?? false }}", { vip: true })).toBe("true");
		expect(await portFor("{{ !input.banned ?? false }}", {})).toBe("true");
	});

	it("keeps a value that is present but falsy", async () => {
		expect(await portFor("{{ input.enabled ?? true }}", { enabled: false })).toBe("false");
		expect(await portFor('{{ input.name ?? "anonymous" == "" }}', { name: "" })).toBe("true");
	});

	it("checks whether a field exists", async () => {
		expect(await portFor("{{ (input.coupon ?? null) == null }}", {})).toBe("true");
		expect(await portFor("{{ (input.coupon ?? null) == null }}", { coupon: null })).toBe("true");
		expect(await portFor("{{ (input.coupon ?? null) != null }}", { coupon: "SPRING" })).toBe("true");
	});

	it("reads through an object that may be absent or null", async () => {
		expect(await portFor("{{ input.user.age ?? 0 >= 18 }}", { user: null })).toBe("false");
		expect(await portFor("{{ input.user.age ?? 0 >= 18 }}", {})).toBe("false");
		expect(await portFor("{{ input.user.age ?? 0 >= 18 }}", { user: { age: 30 } })).toBe("true");
	});

	it("falls back from one source to the next", async () => {
		const condition = '{{ input.plan ?? trigger.plan ?? "free" == "pro" }}';
		expect(await portFor(condition, {}, { trigger: { plan: "pro" } })).toBe("true");
		expect(await portFor(condition, { plan: "free" }, { trigger: { plan: "pro" } })).toBe("false");
		expect(await portFor(condition, {}, { trigger: {} })).toBe("false");
	});

	it("still fails on a missing reference that has no default", async () => {
		expect(await errorCodeFor("{{ input.discount ?? 0 > input.threshold }}", {})).toBe("EXPR_MISSING_REFERENCE");
		expect(await errorCodeFor("{{ input.a ?? input.b }}", {})).toBe("EXPR_MISSING_REFERENCE");
	});

	it("still fails when the node behind a reference has no output", async () => {
		expect(await errorCodeFor("{{ nodes.other.output.ok ?? false }}", {})).toBe("EXPR_MISSING_REFERENCE");
	});

	it("still requires the result to be a boolean", async () => {
		expect(await errorCodeFor("{{ input.discount ?? 0 }}", {})).toBe("EXPR_TYPE_MISMATCH");
		expect(await errorCodeFor('{{ input.vip ?? "no" }}', {})).toBe("EXPR_TYPE_MISMATCH");
	});
});

describe("ifElse — strict failures", () => {
	it("fails when a reference is missing instead of treating it as false", async () => {
		expect(await errorCodeFor("{{ input.missing }}", { other: 1 })).toBe("EXPR_MISSING_REFERENCE");
		expect(await errorCodeFor("{{ input.missing == null }}", { other: 1 })).toBe("EXPR_MISSING_REFERENCE");
		expect(await errorCodeFor("{{ input.user.age > 18 }}", { user: null })).toBe("EXPR_MISSING_REFERENCE");
		expect(await errorCodeFor("{{ nodes.other.output.ok }}", {})).toBe("EXPR_MISSING_REFERENCE");
	});

	it.each([
		["a number", { value: 1 }],
		["zero", { value: 0 }],
		["a string", { value: "true" }],
		["an empty string", { value: "" }],
		["null", { value: null }],
		["an object", { value: {} }],
		["an array", { value: [] }],
	])("fails when the condition evaluates to %s instead of a boolean", async (_label, input) => {
		expect(await errorCodeFor("{{ input.value }}", input)).toBe("EXPR_TYPE_MISMATCH");
	});

	it("fails on an ordering comparison between different types", async () => {
		expect(await errorCodeFor('{{ input.total > "100" }}', { total: 150 })).toBe("EXPR_TYPE_MISMATCH");
		expect(await errorCodeFor("{{ input.note < 1 }}", { note: null })).toBe("EXPR_TYPE_MISMATCH");
	});

	it("fails when a logical operator gets a non-boolean operand", async () => {
		expect(await errorCodeFor("{{ input.total && input.vip }}", { total: 150, vip: true })).toBe("EXPR_TYPE_MISMATCH");
		expect(await errorCodeFor("{{ !input.total }}", { total: 150 })).toBe("EXPR_TYPE_MISMATCH");
	});

	it("marks these failures as terminal", async () => {
		const error = await runError(ifElseNode, { condition: "{{ input.value }}" }, { value: 1 });
		expect((error as ExpressionError).category).toBe("validation");
	});

	it("does not put the offending value in the error message", async () => {
		const error = await runError(ifElseNode, { condition: "{{ input.apiToken }}" }, { apiToken: "s3cr3t-value" });
		expect((error as Error).message).not.toContain("s3cr3t-value");
		expect((error as Error).message).toContain("a string");
	});
});

describe("ifElse — config validation", () => {
	it.each([
		[true],
		[false],
		["true"],
		["false"],
		["{{ input.ok }}"],
		["{{input.ok}}"],
		['{{ input.a > 1 && (input.b == "x" || !input.c) }}'],
		["{{ input.ok ?? false }}"],
		["{{ input.a ?? trigger.a ?? 0 > 1 }}"],
		["{{ (input.a ?? null) == null }}"],
	])("accepts the condition %j", (condition) => {
		expect(valid({ condition })).toBe(true);
	});

	it.each([
		["a missing condition", {}],
		["null", { condition: null }],
		["a number", { condition: 1 }],
		["an object", { condition: { left: 1 } }],
		["the string yes", { condition: "yes" }],
		["the string 1", { condition: "1" }],
		["the string TRUE", { condition: "TRUE" }],
		["true with surrounding spaces", { condition: " true " }],
		["an empty string", { condition: "" }],
		["a bare expression without braces", { condition: "input.total > 10" }],
		["text before the expression", { condition: "is {{ input.ok }}" }],
		["text after the expression", { condition: "{{ input.ok }} " }],
		["two expressions", { condition: "{{ input.a }}{{ input.b }}" }],
		["an empty expression", { condition: "{{ }}" }],
		["an unterminated expression", { condition: "{{ input.ok" }],
		["a syntax error", { condition: "{{ input.total > }}" }],
		["a chained comparison", { condition: "{{ 1 < input.total < 10 }}" }],
		["arithmetic", { condition: "{{ input.total + 1 > 10 }}" }],
		["a function call", { condition: "{{ contains(input.tags, 1) }}" }],
		["a default for something that is not a reference", { condition: "{{ (input.a > 1) ?? false }}" }],
		["a default with nothing after it", { condition: "{{ input.ok ?? }}" }],
		["a single question mark", { condition: "{{ input.ok ? true }}" }],
		["an unknown root", { condition: "{{ data.total > 10 }}" }],
		["a reference to env", { condition: "{{ env.FLAG }}" }],
		["a forbidden path segment", { condition: "{{ input.constructor.name == 'Object' }}" }],
		["a number literal", { condition: "{{ 1 }}" }],
		["a string literal", { condition: '{{ "true" }}' }],
		["a null literal", { condition: "{{ null }}" }],
		["an escaped template", { condition: "\\{{ input.ok }}" }],
		["an unknown key", { condition: true, otherwise: false }],
	])("rejects %s", (_label, config) => {
		expect(valid(config)).toBe(false);
	});

	it("reports an invalid condition as a terminal config error before running", async () => {
		const error = await runError(ifElseNode, { condition: "yes" }, {});
		expect(error).toBeInstanceOf(NodeConfigError);
		expect((error as Error).message).toContain("condition");
	});

	it("reports the references it reads, for static validation", () => {
		const config = ifElseNode.configSchema.parse({ condition: "{{ nodes.check.output.ok && trigger.force == false }}" });
		expect(ifElseNode.references?.(config)).toEqual([
			{ root: "nodes", segments: ["check", "output", "ok"] },
			{ root: "trigger", segments: ["force"] },
		]);
		expect(ifElseNode.references?.(ifElseNode.configSchema.parse({ condition: true }))).toEqual([]);
	});

	it("reports both sides of a default, so a default does not hide a reference from validation", () => {
		const config = ifElseNode.configSchema.parse({ condition: "{{ nodes.check.output.ok ?? trigger.force }}" });
		expect(ifElseNode.references?.(config)).toEqual([
			{ root: "nodes", segments: ["check", "output", "ok"] },
			{ root: "trigger", segments: ["force"] },
		]);
	});
});
