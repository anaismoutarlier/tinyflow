import { ExpressionError } from "./errors.js";
import { CredentialReference, evaluate, isCredentialReference, type ExpressionScope } from "./evaluator.js";
import { parseTokens, type Expression, type PathRoot, type PathSegment } from "./parser.js";
import { tokenize } from "./tokenizer.js";

export type TemplatePart = { type: "text"; value: string } | { type: "expr"; expression: Expression; source: string };

export interface Template {
	source: string;
	parts: TemplatePart[];
}

export interface PathReference {
	root: PathRoot;
	segments: PathSegment[];
}

export const MAX_RESOLVE_DEPTH = 32;

const OPEN = "{{";
const CLOSE = "}}";

/**
 * Splits a string into literal text and `{{ expression }}` parts.
 *
 * `\{{` produces a literal "{{". A "}}" outside an expression is ordinary text.
 */
export function parseTemplate(source: string): Template {
	const parts: TemplatePart[] = [];
	let text = "";
	let i = 0;

	while (i < source.length) {
		const open = source.indexOf(OPEN, i);
		if (open === -1) {
			text += source.slice(i);
			break;
		}

		if (open > 0 && source[open - 1] === "\\") {
			text += source.slice(i, open - 1) + OPEN;
			i = open + OPEN.length;
			continue;
		}

		text += source.slice(i, open);
		if (text !== "") {
			parts.push({ type: "text", value: text });
			text = "";
		}

		const start = open + OPEN.length;
		const { tokens, end } = tokenize(source, start, true);
		if (tokens.length === 1) {
			throw new ExpressionError("EXPR_SYNTAX", 'Empty expression: "{{ }}" needs a value or a reference', open);
		}
		parts.push({ type: "expr", expression: parseTokens(tokens, end - start, start), source: source.slice(start, end).trim() });
		i = end + CLOSE.length;
	}

	if (text !== "") {
		parts.push({ type: "text", value: text });
	}

	return { source, parts };
}

export function hasExpressions(template: Template): boolean {
	return template.parts.some((part) => part.type === "expr");
}

/** True when the whole string is exactly one `{{ expression }}` — the case that keeps its type when rendered. */
export function isSingleExpression(template: Template): boolean {
	return template.parts.length === 1 && template.parts[0].type === "expr";
}

/**
 * Renders a template against a scope.
 *
 * A template that is exactly one expression returns the expression's value
 * with its type intact (number, object, null, …). Anything else is text
 * interpolation and returns a string.
 *
 * A credential is not a value (decision F28): a template that names one is
 * refused here, and rendered by `renderSecretTemplate` where a node accepts a secret.
 */
export function renderTemplate(template: string | Template, scope: ExpressionScope): unknown {
	const parsed = typeof template === "string" ? parseTemplate(template) : template;

	if (isSingleExpression(parsed)) {
		const [part] = parsed.parts;
		return part.type === "expr" ? evaluateValue(part.expression, scope) : part.value;
	}

	let result = "";
	for (const part of parsed.parts) {
		result += part.type === "text" ? part.value : stringify(evaluateValue(part.expression, scope));
	}
	return result;
}

/**
 * Renders a template of a field that accepts a secret (decision F28): the
 * text, with every `{{ credentials.<name> }}` left in its place as a
 * reference for the caller to resolve. Text on either side of a reference is
 * one string; an expression that is no credential is written as an
 * interpolation writes it. A template without a reference is one string, and
 * an empty one no part at all.
 */
export function renderSecretTemplate(template: string | Template, scope: ExpressionScope): Array<string | CredentialReference> {
	const parsed = typeof template === "string" ? parseTemplate(template) : template;
	const rendered: Array<string | CredentialReference> = [];

	for (const part of parsed.parts) {
		const value = part.type === "text" ? part.value : evaluate(part.expression, scope);
		const last = rendered[rendered.length - 1];

		if (isCredentialReference(value)) rendered.push(value);
		else if (typeof last === "string") rendered[rendered.length - 1] = last + stringify(value);
		else rendered.push(stringify(value));
	}
	return rendered;
}

/**
 * Resolves every string in a JSON tree as a template and returns a new tree.
 * Object keys are never templates. Values taken from the scope are copied, so
 * the result shares no structure with the scope or with `value`.
 */
export function resolveDeep(value: unknown, scope: ExpressionScope): unknown {
	return resolve(value, scope, 0);
}

/**
 * Lists every path referenced by the templates in a JSON tree, in source
 * order. Throws ExpressionError if any string is not a valid template, which
 * makes it the config-time check for "does this even parse".
 */
export function collectReferences(value: unknown): PathReference[] {
	const references: PathReference[] = [];
	collect(value, references, 0);
	return references;
}

/**
 * The names of the credentials that the templates in a JSON tree refer to, in
 * source order, a name as often as it is written. Throws as
 * `collectReferences` does.
 */
export function credentialNames(value: unknown): string[] {
	return collectReferences(value).flatMap((reference) => (reference.root === "credentials" ? [String(reference.segments[0])] : []));
}

function resolve(value: unknown, scope: ExpressionScope, depth: number): unknown {
	assertDepth(depth);

	if (typeof value === "string") {
		if (!value.includes(OPEN)) return value;
		const template = parseTemplate(value);
		const rendered = renderTemplate(template, scope);
		return isSingleExpression(template) ? clone(rendered, 0) : rendered;
	}

	if (Array.isArray(value)) {
		return value.map((item) => resolve(item, scope, depth + 1));
	}

	if (isPlainObject(value)) {
		const result: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			setOwn(result, key, resolve(value[key], scope, depth + 1));
		}
		return result;
	}

	return value;
}

function collect(value: unknown, references: PathReference[], depth: number): void {
	assertDepth(depth);

	if (typeof value === "string") {
		if (!value.includes(OPEN)) return;
		for (const part of parseTemplate(value).parts) {
			if (part.type === "expr") collectFromExpression(part.expression, references);
		}
	} else if (Array.isArray(value)) {
		for (const item of value) collect(item, references, depth + 1);
	} else if (isPlainObject(value)) {
		for (const key of Object.keys(value)) collect(value[key], references, depth + 1);
	}
}

function collectFromExpression(expression: Expression, references: PathReference[]): void {
	switch (expression.type) {
		case "literal":
			return;
		case "path":
			references.push({ root: expression.root, segments: [...expression.segments] });
			return;
		case "not":
			collectFromExpression(expression.operand, references);
			return;
		case "binary":
		case "coalesce":
			collectFromExpression(expression.left, references);
			collectFromExpression(expression.right, references);
			return;
	}
}

function clone(value: unknown, depth: number): unknown {
	assertDepth(depth);

	if (Array.isArray(value)) {
		return value.map((item) => clone(item, depth + 1));
	}
	if (isPlainObject(value)) {
		const result: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			setOwn(result, key, clone(value[key], depth + 1));
		}
		return result;
	}
	return value;
}

/**
 * The value of an expression where a credential cannot stand, which is
 * everywhere but a field that accepts a secret: `evaluate`, with a reference
 * to a credential refused.
 */
export function evaluateValue(expression: Expression, scope: ExpressionScope): unknown {
	const value = evaluate(expression, scope);
	if (isCredentialReference(value)) {
		throw new ExpressionError(
			"EXPR_CREDENTIAL_NOT_ALLOWED",
			`credentials.${value.name} cannot be used here: a credential is sent only from a field that accepts a secret, such as a header of an HTTP request`,
		);
	}
	return value;
}

function stringify(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "object" && value !== null) return JSON.stringify(value);
	return String(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

// `result[key] = value` would invoke the __proto__ setter for that key;
// defineProperty always creates an ordinary own property.
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function assertDepth(depth: number): void {
	if (depth > MAX_RESOLVE_DEPTH) {
		throw new ExpressionError("EXPR_TOO_DEEP", `Value is nested deeper than ${MAX_RESOLVE_DEPTH} levels`);
	}
}
