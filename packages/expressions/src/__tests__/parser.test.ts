import { describe, it, expect } from "vitest";
import { ExpressionError } from "../errors.js";
import { parseExpression, parsePath } from "../parser.js";

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		if (error instanceof ExpressionError) return error.code;
		throw error;
	}
	return undefined;
}

describe("parseExpression — literals", () => {
	it.each([
		["42", 42],
		["-3.5", -3.5],
		["1e3", 1000],
		["true", true],
		["false", false],
		["null", null],
		['"hi"', "hi"],
		["'it'", "it"],
		['"a\\"b"', 'a"b'],
		["'line\\nbreak'", "line\nbreak"],
		['"\\u0041"', "A"],
	])("parses %s", (source, value) => {
		expect(parseExpression(source)).toEqual({ type: "literal", value });
	});

	it("rejects an unterminated string", () => {
		expect(codeOf(() => parseExpression('"abc'))).toBe("EXPR_SYNTAX");
	});

	it("rejects an unknown escape sequence", () => {
		expect(codeOf(() => parseExpression('"a\\qb"'))).toBe("EXPR_SYNTAX");
	});
});

describe("parseExpression — paths", () => {
	it("parses dotted and bracketed segments", () => {
		expect(parseExpression('input.user.tags[0]["first name"]')).toEqual({
			type: "path",
			root: "input",
			segments: ["user", "tags", 0, "first name"],
		});
	});

	it("parses a bare root", () => {
		expect(parseExpression("trigger")).toEqual({ type: "path", root: "trigger", segments: [] });
	});

	it("parses nodes.<name>.output paths", () => {
		expect(parseExpression("nodes.fetchCustomer.output.email")).toEqual({
			type: "path",
			root: "nodes",
			segments: ["fetchCustomer", "output", "email"],
		});
	});

	it.each(["nodes", "nodes.fetch", "nodes.fetch.result", "nodes[0].output", 'nodes["not an identifier"].output'])(
		"rejects the malformed nodes reference %s",
		(source) => {
			expect(codeOf(() => parseExpression(source))).toBe("EXPR_SYNTAX");
		},
	);

	it.each(["input.__proto__", "input.constructor.name", 'input["prototype"]', "trigger.a.__proto__.b"])(
		"rejects the forbidden segment in %s",
		(source) => {
			expect(codeOf(() => parseExpression(source))).toBe("EXPR_FORBIDDEN_SEGMENT");
		},
	);

	it("rejects unknown roots", () => {
		expect(codeOf(() => parseExpression("foo.bar"))).toBe("EXPR_UNKNOWN_ROOT");
	});

	it("explains that env is not available", () => {
		expect(() => parseExpression("env.API_KEY")).toThrow(/env/);
		expect(codeOf(() => parseExpression("env.API_KEY"))).toBe("EXPR_UNKNOWN_ROOT");
	});

	it.each(["input.", "input[", "input[1.5]", "input[-1]", "input[]", "input.1abc", "input..a"])("rejects the malformed path %s", (source) => {
		expect(codeOf(() => parseExpression(source))).toBe("EXPR_SYNTAX");
	});

	it("rejects paths deeper than the limit", () => {
		const deep = "input" + ".a".repeat(33);
		expect(codeOf(() => parseExpression(deep))).toBe("EXPR_TOO_DEEP");
	});
});

describe("parseExpression — operators", () => {
	it("parses a comparison", () => {
		expect(parseExpression("input.count >= 10")).toEqual({
			type: "binary",
			op: ">=",
			left: { type: "path", root: "input", segments: ["count"] },
			right: { type: "literal", value: 10 },
		});
	});

	it("gives && higher precedence than ||", () => {
		const ast = parseExpression("true || false && false");
		expect(ast).toEqual({
			type: "binary",
			op: "||",
			left: { type: "literal", value: true },
			right: {
				type: "binary",
				op: "&&",
				left: { type: "literal", value: false },
				right: { type: "literal", value: false },
			},
		});
	});

	it("lets parentheses override precedence", () => {
		const ast = parseExpression("(true || false) && false");
		expect(ast).toMatchObject({ type: "binary", op: "&&", left: { type: "binary", op: "||" } });
	});

	it("binds ! tighter than comparison operands but looser than the comparison itself", () => {
		// unary := "!" unary | comparison  →  !(a == b)
		expect(parseExpression("!input.a == input.b")).toMatchObject({
			type: "not",
			operand: { type: "binary", op: "==" },
		});
	});

	it("parses nested negation", () => {
		expect(parseExpression("!!true")).toEqual({
			type: "not",
			operand: { type: "not", operand: { type: "literal", value: true } },
		});
	});

	it.each(["1 == 2 == 3", "1 <", "== 1", "1 2", "(1", "1)", "", "   ", "1 = 2", "1 & 2", "1 | 2", "1 + 2", "input.a()", "a ? b : c"])(
		"rejects the invalid expression %j",
		(source) => {
			expect(codeOf(() => parseExpression(source))).toBe("EXPR_SYNTAX");
		},
	);

	it("rejects expressions longer than the limit", () => {
		const long = '"' + "x".repeat(1000) + '"';
		expect(codeOf(() => parseExpression(long))).toBe("EXPR_TOO_LONG");
	});

	it("rejects nesting deeper than the limit instead of overflowing the stack", () => {
		const nested = "(".repeat(40) + "true" + ")".repeat(40);
		expect(codeOf(() => parseExpression(nested))).toBe("EXPR_TOO_DEEP");
		expect(codeOf(() => parseExpression("!".repeat(40) + "true"))).toBe("EXPR_TOO_DEEP");
	});

	it("reports the position of a syntax error", () => {
		try {
			parseExpression("input.a >< 3");
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(ExpressionError);
			expect((error as ExpressionError).position).toBe(9);
		}
	});
});

describe("parseExpression — defaults (??)", () => {
	const path = (root: string, ...segments: Array<string | number>) => ({ type: "path", root, segments });

	it("parses a reference with a default", () => {
		expect(parseExpression("input.discount ?? 0")).toEqual({
			type: "coalesce",
			left: path("input", "discount"),
			right: { type: "literal", value: 0 },
		});
	});

	it("binds tighter than a comparison, so the default belongs to the reference next to it", () => {
		expect(parseExpression("input.discount ?? 0 > 5")).toEqual({
			type: "binary",
			op: ">",
			left: { type: "coalesce", left: path("input", "discount"), right: { type: "literal", value: 0 } },
			right: { type: "literal", value: 5 },
		});
		expect(parseExpression("input.a == input.b ?? 1")).toMatchObject({
			type: "binary",
			op: "==",
			left: { type: "path" },
			right: { type: "coalesce" },
		});
	});

	it("binds tighter than !", () => {
		expect(parseExpression("!input.flag ?? false")).toMatchObject({ type: "not", operand: { type: "coalesce" } });
	});

	it("chains from right to left, so each reference falls back to the next", () => {
		expect(parseExpression('input.a ?? trigger.a ?? "none"')).toEqual({
			type: "coalesce",
			left: path("input", "a"),
			right: { type: "coalesce", left: path("trigger", "a"), right: { type: "literal", value: "none" } },
		});
	});

	it("accepts any value as the default, including a parenthesized expression", () => {
		expect(parseExpression("input.a ?? (input.b > 1)")).toMatchObject({ type: "coalesce", right: { type: "binary", op: ">" } });
		expect(parseExpression("input.a ?? null")).toMatchObject({ type: "coalesce", right: { type: "literal", value: null } });
	});

	it.each(["0 ?? 1", '"a" ?? "b"', "null ?? 1", "true ?? false", "(input.a > 1) ?? false", "(input.a ?? 1) ?? 2"])(
		"rejects %j: only a reference can have a default",
		(source) => {
			expect(codeOf(() => parseExpression(source))).toBe("EXPR_SYNTAX");
			expect(() => parseExpression(source)).toThrow(/reference/);
		},
	);

	it.each(["input.a ??", "?? 1", "input.a ? 1", "input.a ?? ?? 1", "input.a ?. b"])("rejects the malformed default %j", (source) => {
		expect(codeOf(() => parseExpression(source))).toBe("EXPR_SYNTAX");
	});

	it("rejects a chain longer than the nesting limit", () => {
		expect(codeOf(() => parseExpression("input.a ?? ".repeat(40) + "0"))).toBe("EXPR_TOO_DEEP");
	});
});

describe("parsePath (relative paths for log.fields / set.name)", () => {
	it("parses dotted and bracketed segments without a root", () => {
		expect(parsePath('user.address["zip code"]')).toEqual(["user", "address", "zip code"]);
		expect(parsePath("items[0].sku")).toEqual(["items", 0, "sku"]);
		expect(parsePath("total")).toEqual(["total"]);
	});

	it.each(["", " ", ".a", "a.", "a..b", "a[", "[0]x", "a b", "{{ input.a }}", "a.b > 1"])("rejects the malformed path %j", (source) => {
		expect(codeOf(() => parsePath(source))).toBe("EXPR_SYNTAX");
	});

	it.each(["__proto__", "a.constructor", 'a["prototype"].b'])("rejects the forbidden segment in %s", (source) => {
		expect(codeOf(() => parsePath(source))).toBe("EXPR_FORBIDDEN_SEGMENT");
	});
});
