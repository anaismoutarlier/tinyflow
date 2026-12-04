import { describe, it, expect } from "vitest";
import { ExpressionError } from "../errors.js";
import type { ExpressionScope } from "../evaluator.js";
import { collectReferences, hasExpressions, isSingleExpression, parseTemplate, renderTemplate, resolveDeep } from "../template.js";

const scope: ExpressionScope = {
	input: { name: "Ada", count: 3, user: { id: 7 }, tags: ["x", "y"], nothing: null, flag: false },
	trigger: { orderId: "o-1" },
	nodes: { lookup: { output: { email: "ada@example.com" } } },
};

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		if (error instanceof ExpressionError) return error.code;
		throw error;
	}
	return undefined;
}

describe("parseTemplate", () => {
	it("splits text and expressions", () => {
		const template = parseTemplate("Hello {{ input.name }}, order {{trigger.orderId}}!");
		expect(template.parts.map((p) => p.type)).toEqual(["text", "expr", "text", "expr", "text"]);
	});

	it("treats a string without {{ as plain text", () => {
		const template = parseTemplate("no expressions here }} really");
		expect(template.parts).toEqual([{ type: "text", value: "no expressions here }} really" }]);
		expect(hasExpressions(template)).toBe(false);
	});

	it("lets \\{{ escape a literal {{", () => {
		expect(renderTemplate("literal \\{{ not an expression }}", scope)).toBe("literal {{ not an expression }}");
	});

	it("does not end an expression at }} inside a string literal", () => {
		expect(renderTemplate('{{ input.name == "}}" }}', scope)).toBe(false);
	});

	it("rejects an unclosed {{", () => {
		expect(codeOf(() => parseTemplate("Hello {{ input.name"))).toBe("EXPR_SYNTAX");
	});

	it("rejects an empty expression", () => {
		expect(codeOf(() => parseTemplate("Hello {{ }}"))).toBe("EXPR_SYNTAX");
	});

	it("rejects a syntax error inside an expression", () => {
		expect(codeOf(() => parseTemplate("{{ input.a >< 2 }}"))).toBe("EXPR_SYNTAX");
	});

	it("recognizes a single-expression template", () => {
		expect(isSingleExpression(parseTemplate("{{ input.count }}"))).toBe(true);
		expect(isSingleExpression(parseTemplate(" {{ input.count }}"))).toBe(false);
		expect(isSingleExpression(parseTemplate("{{ input.a }}{{ input.b }}"))).toBe(false);
		expect(isSingleExpression(parseTemplate("plain"))).toBe(false);
	});
});

describe("renderTemplate", () => {
	it("returns the raw typed value for a single expression", () => {
		expect(renderTemplate("{{ input.count }}", scope)).toBe(3);
		expect(renderTemplate("{{ input.user }}", scope)).toEqual({ id: 7 });
		expect(renderTemplate("{{ input.nothing }}", scope)).toBeNull();
		expect(renderTemplate("{{ input.count > 2 }}", scope)).toBe(true);
	});

	it("interpolates mixed text to a string", () => {
		expect(renderTemplate("Hi {{ input.name }} ({{ input.count }})", scope)).toBe("Hi Ada (3)");
	});

	it("formats non-string values inside mixed text", () => {
		expect(renderTemplate("u={{ input.user }} t={{ input.tags }} n={{ input.nothing }} f={{ input.flag }}", scope)).toBe(
			'u={"id":7} t=["x","y"] n=null f=false',
		);
	});

	it("propagates evaluation errors", () => {
		expect(codeOf(() => renderTemplate("Hi {{ input.missing }}", scope))).toBe("EXPR_MISSING_REFERENCE");
	});

	it("accepts a pre-parsed template", () => {
		expect(renderTemplate(parseTemplate("{{ nodes.lookup.output.email }}"), scope)).toBe("ada@example.com");
	});

	it("renders a default for a reference that is missing", () => {
		expect(renderTemplate('Hi {{ input.nickname ?? input.name }}, {{ input.title ?? "no title" }}', scope)).toBe("Hi Ada, no title");
		expect(renderTemplate("{{ input.missing ?? 0 }}", scope)).toBe(0);
	});
});

describe("resolveDeep", () => {
	it("resolves every string in a JSON tree and keeps other values", () => {
		const resolved = resolveDeep(
			{
				id: "{{ input.user.id }}",
				label: "Customer {{ input.name }}",
				nested: { list: ["{{ input.tags[0] }}", 2, true, null], email: "{{ nodes.lookup.output.email }}" },
				plain: "text",
			},
			scope,
		);
		expect(resolved).toEqual({
			id: 7,
			label: "Customer Ada",
			nested: { list: ["x", 2, true, null], email: "ada@example.com" },
			plain: "text",
		});
	});

	it("does not mutate its argument and does not share structure with the scope", () => {
		const config = { user: "{{ input.user }}" };
		const resolved = resolveDeep(config, scope) as { user: { id: number } };
		expect(config).toEqual({ user: "{{ input.user }}" });
		resolved.user.id = 99;
		expect((scope.input as { user: { id: number } }).user.id).toBe(7);
	});

	it("does not treat object keys as templates", () => {
		expect(resolveDeep({ "{{ input.name }}": 1 }, scope)).toEqual({ "{{ input.name }}": 1 });
	});

	it("keeps a __proto__ key as plain data instead of changing the prototype", () => {
		const config = JSON.parse('{"__proto__": {"polluted": true}, "a": 1}');
		const resolved = resolveDeep(config, scope) as Record<string, unknown>;
		expect(Object.getPrototypeOf(resolved)).toBe(Object.prototype);
		expect((resolved as { polluted?: boolean }).polluted).toBeUndefined();
		expect(Object.keys(resolved).sort()).toEqual(["__proto__", "a"]);
	});

	it("rejects trees nested deeper than the limit", () => {
		let deep: unknown = "leaf";
		for (let i = 0; i < 40; i++) deep = { child: deep };
		expect(codeOf(() => resolveDeep(deep, scope))).toBe("EXPR_TOO_DEEP");
	});
});

describe("collectReferences", () => {
	it("lists every path referenced anywhere in a JSON value", () => {
		const references = collectReferences({
			a: "{{ input.x > 1 && nodes.lookup.output.email == trigger.email }}",
			b: ["text {{ nodes.other.output }}", 5],
		});
		expect(references).toEqual([
			{ root: "input", segments: ["x"] },
			{ root: "nodes", segments: ["lookup", "output", "email"] },
			{ root: "trigger", segments: ["email"] },
			{ root: "nodes", segments: ["other", "output"] },
		]);
	});

	it("lists both sides of a default", () => {
		expect(collectReferences("{{ input.email ?? nodes.lookup.output.email ?? trigger.email }}")).toEqual([
			{ root: "input", segments: ["email"] },
			{ root: "nodes", segments: ["lookup", "output", "email"] },
			{ root: "trigger", segments: ["email"] },
		]);
	});

	it("throws on an unparseable template so config validation can reject it", () => {
		expect(codeOf(() => collectReferences({ a: "{{ input. }}" }))).toBe("EXPR_SYNTAX");
	});

	it("returns nothing for values without templates", () => {
		expect(collectReferences({ a: 1, b: "plain", c: [null, true] })).toEqual([]);
	});
});
