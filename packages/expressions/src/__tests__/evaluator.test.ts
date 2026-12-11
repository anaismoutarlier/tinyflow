import { describe, it, expect } from "vitest";
import { ExpressionError } from "../errors.js";
import { evaluate, getPath, type ExpressionScope } from "../evaluator.js";
import { parseExpression } from "../parser.js";

const scope: ExpressionScope = {
	input: {
		count: 12,
		name: "Ada",
		active: true,
		nothing: null,
		tags: ["a", "b"],
		user: { email: "ada@example.com", "first name": "Ada" },
		empty: "",
		zero: 0,
	},
	trigger: { orderId: "o-1", total: 99.5 },
	nodes: {
		fetchCustomer: { output: { email: "c@example.com", vip: false } },
	},
};

const run = (source: string, s: ExpressionScope = scope) => evaluate(parseExpression(source), s);

function errorOf(fn: () => unknown): ExpressionError {
	try {
		fn();
	} catch (error) {
		if (error instanceof ExpressionError) return error;
		throw error;
	}
	throw new Error("expected an ExpressionError");
}

describe("evaluate — paths", () => {
	it("resolves input, trigger, and node output references", () => {
		expect(run("input.count")).toBe(12);
		expect(run("input.tags[1]")).toBe("b");
		expect(run('input.user["first name"]')).toBe("Ada");
		expect(run("trigger.total")).toBe(99.5);
		expect(run("nodes.fetchCustomer.output.email")).toBe("c@example.com");
		expect(run("nodes.fetchCustomer.output")).toEqual({ email: "c@example.com", vip: false });
		expect(run("input")).toBe(scope.input);
	});

	it("treats null as a real value", () => {
		expect(run("input.nothing")).toBeNull();
		expect(run("input.nothing == null")).toBe(true);
	});

	it("fails on a missing property and names the path", () => {
		const error = errorOf(() => run("input.user.phone"));
		expect(error.code).toBe("EXPR_MISSING_REFERENCE");
		expect(error.message).toContain("input.user.phone");
		expect(error.category).toBe("validation");
		expect(error).not.toHaveProperty("retryable");
	});

	it("fails when reading through null or a primitive", () => {
		expect(errorOf(() => run("input.nothing.x")).code).toBe("EXPR_MISSING_REFERENCE");
		expect(errorOf(() => run("input.name.length")).code).toBe("EXPR_MISSING_REFERENCE");
	});

	it("fails on an out-of-range array index", () => {
		expect(errorOf(() => run("input.tags[2]")).code).toBe("EXPR_MISSING_REFERENCE");
	});

	it("does not treat array built-ins as data", () => {
		expect(errorOf(() => run("input.tags.length")).code).toBe("EXPR_MISSING_REFERENCE");
	});

	it("fails when a referenced node has no output in this run", () => {
		const error = errorOf(() => run("nodes.other.output.x"));
		expect(error.code).toBe("EXPR_MISSING_REFERENCE");
		expect(error.message).toContain("nodes.other");
	});

	it("only reads own properties", () => {
		const inherited = Object.create({ secret: "inherited" });
		inherited.own = 1;
		const s: ExpressionScope = { input: inherited, trigger: null, nodes: {} };
		expect(run("input.own", s)).toBe(1);
		expect(errorOf(() => run("input.secret", s)).code).toBe("EXPR_MISSING_REFERENCE");
		expect(errorOf(() => run("input.toString", s)).code).toBe("EXPR_MISSING_REFERENCE");
		expect(errorOf(() => run("nodes.toString.output", s)).code).toBe("EXPR_MISSING_REFERENCE");
	});
});

describe("evaluate — equality", () => {
	it.each([
		["input.count == 12", true],
		["input.count != 12", false],
		['input.name == "Ada"', true],
		["input.active == true", true],
		['input.count == "12"', false],
		['input.count != "12"', true],
		["input.zero == false", false],
		['input.empty == ""', true],
		["input.empty == null", false],
		["null == null", true],
		["input.tags == input.tags", true],
		["nodes.fetchCustomer.output == nodes.fetchCustomer.output", true],
		["input.user == nodes.fetchCustomer.output", false],
	])("%s → %s", (source, expected) => {
		expect(run(source)).toBe(expected);
	});

	it("compares objects and arrays structurally", () => {
		const s: ExpressionScope = {
			input: { a: { x: [1, { y: 2 }] }, b: { x: [1, { y: 2 }] }, c: { x: [1, { y: 3 }] } },
			trigger: null,
			nodes: {},
		};
		expect(run("input.a == input.b", s)).toBe(true);
		expect(run("input.a == input.c", s)).toBe(false);
	});
});

describe("evaluate — ordering", () => {
	it.each([
		["input.count > 10", true],
		["input.count >= 12", true],
		["input.count < 12", false],
		["input.count <= 12", true],
		["trigger.total > input.count", true],
		['"apple" < "banana"', true],
		['input.name >= "Ada"', true],
	])("%s → %s", (source, expected) => {
		expect(run(source)).toBe(expected);
	});

	it.each(['input.count > "10"', "input.active > 0", "input.nothing < 1", "input.tags > 1", 'input.name < 5'])(
		"rejects the mixed-type comparison %s",
		(source) => {
			expect(errorOf(() => run(source)).code).toBe("EXPR_TYPE_MISMATCH");
		},
	);
});

describe("evaluate — logic", () => {
	it.each([
		["true && false", false],
		["true || false", true],
		["!input.active", false],
		["input.count > 10 && input.name == \"Ada\"", true],
		["input.count > 100 || (input.active && !nodes.fetchCustomer.output.vip)", true],
		["!(input.count > 10)", false],
	])("%s → %s", (source, expected) => {
		expect(run(source)).toBe(expected);
	});

	it("requires boolean operands — no truthiness", () => {
		expect(errorOf(() => run("input.count && true")).code).toBe("EXPR_TYPE_MISMATCH");
		expect(errorOf(() => run("true && input.name")).code).toBe("EXPR_TYPE_MISMATCH");
		expect(errorOf(() => run("input.nothing || true")).code).toBe("EXPR_TYPE_MISMATCH");
		expect(errorOf(() => run("!input.count")).code).toBe("EXPR_TYPE_MISMATCH");
	});

	it("short-circuits, so the right side is not evaluated when the left decides", () => {
		expect(run("false && input.missing")).toBe(false);
		expect(run("true || input.missing")).toBe(true);
		expect(errorOf(() => run("true && input.missing")).code).toBe("EXPR_MISSING_REFERENCE");
	});
});

describe("evaluate — defaults (??)", () => {
	it.each([
		["input.count ?? 0", 12],
		["input.zero ?? 5", 0],
		['input.empty ?? "fallback"', ""],
		["trigger.total ?? 0", 99.5],
		["nodes.fetchCustomer.output.vip ?? true", false],
	])("keeps the value when it is there, however falsy: %s → %j", (source, expected) => {
		expect(run(source)).toBe(expected);
	});

	it.each([
		["input.missing ?? 0", 0],
		['input.user.phone ?? "n/a"', "n/a"],
		['input.user.address.city ?? "unknown"', "unknown"],
		["input.nothing.x ?? 1", 1],
		['input.name.first ?? "?"', "?"],
		['input.tags[5] ?? "none"', "none"],
		['nodes.fetchCustomer.output.phone ?? "n/a"', "n/a"],
		["input.missing ?? null", null],
	])("uses the default when the reference is missing: %s → %j", (source, expected) => {
		expect(run(source)).toBe(expected);
	});

	it("uses the default when the value is null", () => {
		expect(run('input.nothing ?? "default"')).toBe("default");
	});

	it("returns objects and arrays as they are", () => {
		expect(run("input.user ?? null")).toEqual({ email: "ada@example.com", "first name": "Ada" });
		expect(run("input.missing ?? input.tags")).toEqual(["a", "b"]);
	});

	it("falls through a chain to the first value that is there", () => {
		expect(run('input.missing ?? trigger.orderId ?? "last"')).toBe("o-1");
		expect(run('input.missing ?? trigger.missing ?? "last"')).toBe("last");
	});

	it("can test whether a value is there", () => {
		expect(run("(input.missing ?? null) == null")).toBe(true);
		expect(run("(input.nothing ?? null) == null")).toBe(true);
		expect(run("(input.count ?? null) != null")).toBe(true);
	});

	it("works as an operand of a comparison", () => {
		expect(run("input.missing ?? 0 > 5")).toBe(false);
		expect(run("input.count ?? 0 > 5")).toBe(true);
		expect(run("!input.missing ?? false")).toBe(true);
	});

	it("does not evaluate the default unless it is needed", () => {
		expect(run("input.count ?? input.missing")).toBe(12);
	});

	it("forgives only the reference it is attached to", () => {
		const fromDefault = errorOf(() => run("input.missing ?? input.alsoMissing"));
		expect(fromDefault.code).toBe("EXPR_MISSING_REFERENCE");
		expect(fromDefault.message).toContain("input.alsoMissing");

		expect(errorOf(() => run("input.missing ?? 0 > input.alsoMissing")).code).toBe("EXPR_MISSING_REFERENCE");
	});

	it("still fails when the referenced node has no output in this run", () => {
		// Missing data can be optional; a node that is not upstream is a mistake in the workflow.
		const error = errorOf(() => run("nodes.other.output.x ?? 0"));
		expect(error.code).toBe("EXPR_MISSING_REFERENCE");
		expect(error.message).toContain("nodes.other");
	});

	it("does not coerce the result", () => {
		expect(errorOf(() => run('input.missing ?? "5" > 1')).code).toBe("EXPR_TYPE_MISMATCH");
		expect(errorOf(() => run("input.missing ?? 0 && true")).code).toBe("EXPR_TYPE_MISMATCH");
	});
});

describe("getPath", () => {
	it("returns found values, including null", () => {
		expect(getPath({ a: { b: [10, null] } }, ["a", "b", 0])).toEqual({ found: true, value: 10 });
		expect(getPath({ a: { b: [10, null] } }, ["a", "b", 1])).toEqual({ found: true, value: null });
		expect(getPath(5, [])).toEqual({ found: true, value: 5 });
	});

	it("reports missing paths without throwing", () => {
		expect(getPath({ a: 1 }, ["b"]).found).toBe(false);
		expect(getPath({ a: 1 }, ["a", "b"]).found).toBe(false);
		expect(getPath(null, ["a"]).found).toBe(false);
		expect(getPath([1], ["length"]).found).toBe(false);
		expect(getPath({}, ["toString"]).found).toBe(false);
	});
});
