import { describe, it, expect } from "vitest";
import { ExpressionError } from "../errors.js";
import { CredentialReference, evaluate, isCredentialReference, type ExpressionScope } from "../evaluator.js";
import { parseExpression } from "../parser.js";
import { collectReferences, credentialNames, evaluateValue, parseTemplate, renderSecretTemplate, renderTemplate, resolveDeep } from "../template.js";

// The credentials root (decisions C3, C9, F28): {{ credentials.<name> }} names a
// credential and evaluates to a reference, never to a secret. Nothing in this
// package holds one.

const scope: ExpressionScope = {
	input: { name: "Ada", count: 3, token: "from-the-input", credentials: { stripe_live: "a value of the input" } },
	trigger: { orderId: "o-1" },
	nodes: { lookup: { output: { email: "ada@example.com" } } },
};

function errorOf(fn: () => unknown): ExpressionError | undefined {
	try {
		fn();
	} catch (error) {
		if (error instanceof ExpressionError) return error;
		throw error;
	}
	return undefined;
}

const codeOf = (fn: () => unknown): string | undefined => errorOf(fn)?.code;

describe("parseExpression — the credentials root", () => {
	it("parses credentials.<name> as a path with the name as its one segment", () => {
		expect(parseExpression("credentials.stripe_live")).toEqual({ type: "path", root: "credentials", segments: ["stripe_live"] });
	});

	it.each(["credentials.a", "credentials._private", "credentials.Stripe2", "  credentials.stripe_live  ", "(credentials.stripe_live)"])("accepts %s", (source) => {
		expect(parseExpression(source)).toMatchObject({ type: "path", root: "credentials" });
	});

	it("accepts a name of 64 characters, and no longer one", () => {
		expect(parseExpression(`credentials.${"a".repeat(64)}`)).toMatchObject({ root: "credentials", segments: ["a".repeat(64)] });
		expect(codeOf(() => parseExpression(`credentials.${"a".repeat(65)}`))).toBe("EXPR_SYNTAX");
	});

	// The name is written out (decision C3): there is nothing between the braces that could compute it.
	it.each([
		["no name", "credentials"],
		["a dot and no name", "credentials."],
		["a name in brackets", 'credentials["stripe_live"]'],
		["an index", "credentials[0]"],
		["a reference in brackets", "credentials[input.name]"],
		["a path below the name", "credentials.stripe_live.apiKey"],
		["an index below the name", "credentials.stripe_live[0]"],
		["a key below the name", 'credentials.stripe_live["apiKey"]'],
	])("refuses %s", (_what, source) => {
		const error = errorOf(() => parseExpression(source));

		expect(error?.code).toBe("EXPR_SYNTAX");
		expect(error?.message).toMatch(/credentials\.<name>/);
	});

	it.each(["credentials.__proto__", "credentials.constructor", "credentials.prototype"])("refuses the reserved name in %s", (source) => {
		expect(codeOf(() => parseExpression(source))).toBe("EXPR_FORBIDDEN_SEGMENT");
	});

	// A credential that could be compared would answer questions about a secret, and one with a default would hide that it is missing.
	it.each([
		["compared with a text", 'credentials.stripe_live == "sk_live_1"'],
		["compared on the right", '"sk_live_1" != credentials.stripe_live'],
		["compared with a reference", "credentials.stripe_live == input.token"],
		["ordered", 'credentials.stripe_live > "a"'],
		["negated", "!credentials.stripe_live"],
		["given a default", 'credentials.stripe_live ?? "none"'],
		["a default", "input.token ?? credentials.stripe_live"],
		["one of two", "credentials.a || credentials.b"],
		["both of two", "credentials.a && credentials.b"],
		["compared inside parentheses", '(credentials.stripe_live == "x")'],
		["a default inside parentheses", "input.token ?? (credentials.stripe_live)"],
	])("refuses a credential that is %s", (_what, source) => {
		const error = errorOf(() => parseExpression(source));

		expect(error?.code).toBe("EXPR_SYNTAX");
		expect(error?.message).toMatch(/on its own/);
	});

	it("still reads a property called credentials from the data", () => {
		expect(parseExpression("input.credentials.stripe_live")).toEqual({ type: "path", root: "input", segments: ["credentials", "stripe_live"] });
	});

	it("does not take a root that merely begins like it", () => {
		expect(codeOf(() => parseExpression("credential.stripe_live"))).toBe("EXPR_UNKNOWN_ROOT");
		expect(codeOf(() => parseExpression("Credentials.stripe_live"))).toBe("EXPR_UNKNOWN_ROOT");
	});
});

describe("evaluate — the credentials root", () => {
	it("answers a reference that holds the name", () => {
		const value = evaluate(parseExpression("credentials.stripe_live"), scope);

		expect(value).toBeInstanceOf(CredentialReference);
		expect(isCredentialReference(value)).toBe(true);
		expect((value as CredentialReference).name).toBe("stripe_live");
	});

	it("reads nothing from the scope: a value called credentials in the data does not answer for it", () => {
		const withCredentials = { ...scope, credentials: { stripe_live: "planted" } } as ExpressionScope;

		const value = evaluate(parseExpression("credentials.stripe_live"), withCredentials);

		expect(isCredentialReference(value)).toBe(true);
		expect(JSON.stringify(value)).not.toContain("planted");
	});

	it("answers a reference for a name nobody has: whether it exists is not this package's question", () => {
		expect(isCredentialReference(evaluate(parseExpression("credentials.no_such_one"), scope))).toBe(true);
	});

	it("is written out as the reference when something turns it into text or JSON", () => {
		const value = evaluate(parseExpression("credentials.stripe_live"), scope);

		expect(String(value)).toBe("{{ credentials.stripe_live }}");
		expect(JSON.stringify({ header: value })).toBe('{"header":"{{ credentials.stripe_live }}"}');
	});

	it.each([null, undefined, "credentials.stripe_live", { name: "stripe_live" }, ["stripe_live"], 7])("does not take %j for a reference", (value) => {
		expect(isCredentialReference(value)).toBe(false);
	});
});

describe("renderTemplate and resolveDeep — a credential is not a value", () => {
	it.each([
		["alone", "{{ credentials.stripe_live }}"],
		["with text around it", "Bearer {{ credentials.stripe_live }}"],
		["next to another expression", "{{ input.name }}:{{ credentials.stripe_live }}"],
	])("refuses to render one %s", (_what, source) => {
		const error = errorOf(() => renderTemplate(source, scope));

		expect(error?.code).toBe("EXPR_CREDENTIAL_NOT_ALLOWED");
		expect(error?.message).toContain("credentials.stripe_live");
		expect(error?.category).toBe("validation");
	});

	it("refuses one anywhere in a tree", () => {
		expect(codeOf(() => resolveDeep({ a: 1, list: ["x", { deep: "{{ credentials.stripe_live }}" }] }, scope))).toBe("EXPR_CREDENTIAL_NOT_ALLOWED");
	});

	it("evaluateValue answers what evaluate answers, and refuses a credential", () => {
		expect(evaluateValue(parseExpression("input.count"), scope)).toBe(3);
		expect(evaluateValue(parseExpression('input.absent ?? "none"'), scope)).toBe("none");
		expect(codeOf(() => evaluateValue(parseExpression("input.absent"), scope))).toBe("EXPR_MISSING_REFERENCE");

		const error = errorOf(() => evaluateValue(parseExpression("credentials.stripe_live"), scope));
		expect(error?.code).toBe("EXPR_CREDENTIAL_NOT_ALLOWED");
		expect(error?.message).toContain("credentials.stripe_live");
	});

	it("renders the escaped text, which is no reference", () => {
		expect(renderTemplate("\\{{ credentials.stripe_live }}", scope)).toBe("{{ credentials.stripe_live }}");
	});
});

describe("renderSecretTemplate", () => {
	const names = (parts: Array<string | CredentialReference>) => parts.map((part) => (typeof part === "string" ? part : { credential: part.name }));

	it("answers the reference alone for a template that is one", () => {
		expect(names(renderSecretTemplate("{{ credentials.stripe_live }}", scope))).toEqual([{ credential: "stripe_live" }]);
	});

	it("keeps the text around a reference", () => {
		expect(names(renderSecretTemplate("Bearer {{ credentials.stripe_live }}", scope))).toEqual(["Bearer ", { credential: "stripe_live" }]);
		expect(names(renderSecretTemplate("{{ credentials.stripe_live }}; v=1", scope))).toEqual([{ credential: "stripe_live" }, "; v=1"]);
	});

	it("renders the other expressions and joins them with the text", () => {
		expect(names(renderSecretTemplate("{{ input.name }}-{{ input.count }}:{{ credentials.basic }} end", scope))).toEqual(["Ada-3:", { credential: "basic" }, " end"]);
	});

	it("keeps two references apart", () => {
		expect(names(renderSecretTemplate("{{ credentials.user }}:{{ credentials.pass }}", scope))).toEqual([{ credential: "user" }, ":", { credential: "pass" }]);
		expect(names(renderSecretTemplate("{{ credentials.user }}{{ credentials.pass }}", scope))).toEqual([{ credential: "user" }, { credential: "pass" }]);
	});

	it("answers one text for a template without a reference, and none for an empty one", () => {
		expect(renderSecretTemplate("plain", scope)).toEqual(["plain"]);
		expect(renderSecretTemplate("{{ input.name }} has {{ input.count }}", scope)).toEqual(["Ada has 3"]);
		expect(renderSecretTemplate("", scope)).toEqual([]);
	});

	it("writes a value that is not text the way an interpolation does", () => {
		expect(renderSecretTemplate("{{ input.count }}", scope)).toEqual(["3"]);
		expect(renderSecretTemplate("{{ trigger }}|{{ credentials.a }}", scope).slice(0, 1)).toEqual(['{"orderId":"o-1"}|']);
	});

	it("takes a parsed template too", () => {
		expect(names(renderSecretTemplate(parseTemplate("Token {{ credentials.a }}"), scope))).toEqual(["Token ", { credential: "a" }]);
	});

	it("fails as any template does when a reference to data is missing", () => {
		expect(codeOf(() => renderSecretTemplate("{{ input.absent }} {{ credentials.a }}", scope))).toBe("EXPR_MISSING_REFERENCE");
	});

	it("does not take text of the data for a reference", () => {
		const planted: ExpressionScope = { ...scope, input: { header: "{{ credentials.stripe_live }}" } };

		expect(renderSecretTemplate("{{ input.header }}", planted)).toEqual(["{{ credentials.stripe_live }}"]);
	});
});

describe("credentialNames and collectReferences", () => {
	it("lists the credentials a text names, in the order they are written", () => {
		expect(credentialNames("Bearer {{ credentials.stripe_live }}")).toEqual(["stripe_live"]);
		expect(credentialNames("{{ credentials.user }}:{{ credentials.pass }} {{ credentials.user }}")).toEqual(["user", "pass", "user"]);
	});

	it("lists them through a tree, values only", () => {
		expect(credentialNames({ headers: { Authorization: "Bearer {{ credentials.a }}", "X-Key": "{{ credentials.b }}" }, list: [1, "{{ credentials.c }}"] })).toEqual(["a", "b", "c"]);
		expect(credentialNames({ "{{ credentials.in_a_key }}": "x" })).toEqual([]);
	});

	it("lists none for text without one", () => {
		expect(credentialNames("plain")).toEqual([]);
		expect(credentialNames("{{ input.credentials.stripe_live }}")).toEqual([]);
		expect(credentialNames("\\{{ credentials.stripe_live }}")).toEqual([]);
		expect(credentialNames(42)).toEqual([]);
		expect(credentialNames(null)).toEqual([]);
	});

	it("fails on text that is no template, as collectReferences does", () => {
		expect(codeOf(() => credentialNames("{{ credentials. }}"))).toBe("EXPR_SYNTAX");
	});

	it("reports a credential among the references of a tree, under its own root", () => {
		expect(collectReferences(["{{ input.a }}", "Bearer {{ credentials.stripe_live }}"])).toEqual([
			{ root: "input", segments: ["a"] },
			{ root: "credentials", segments: ["stripe_live"] },
		]);
	});
});
