import { ExpressionError } from "./errors.js";
import { formatPath, type ComparisonOperator, type Expression, type PathExpression, type PathSegment } from "./parser.js";
import { hasOwn } from "./util.js";

/** The data an expression can read. */
export interface ExpressionScope {
	/** Input of the step being executed. */
	input: unknown;
	/** Payload the run was started with. */
	trigger: unknown;
	/** Outputs of upstream steps that already succeeded, keyed by node name. */
	nodes: Record<string, { output: unknown }>;
}

export type PathLookup = { found: true; value: unknown } | { found: false; reason: string };

/**
 * What `{{ credentials.<name> }}` evaluates to (decision F28): the name of a
 * credential, and nothing of it. This package never holds a secret. Whoever
 * accepts a reference asks for the secret where it is sent, and whoever does
 * not accept one must not pass it on as a value: `renderTemplate` refuses it.
 *
 * Turned into text or JSON by mistake, it reads as the reference that was written.
 */
export class CredentialReference {
	constructor(readonly name: string) {}

	toString(): string {
		return `{{ credentials.${this.name} }}`;
	}

	toJSON(): string {
		return this.toString();
	}
}

export function isCredentialReference(value: unknown): value is CredentialReference {
	return value instanceof CredentialReference;
}

/**
 * Evaluates a parsed expression against a scope.
 *
 * Deliberately strict (decision D4): a missing reference is an error rather
 * than undefined, null is an ordinary value, and nothing is coerced —
 * `1 == "1"` is false, `1 < "2"` is an error, and `&&` / `||` / `!` accept
 * booleans only.
 *
 * The one way out is explicit: `reference ?? default` yields the default when
 * the reference is missing or null. It applies to that reference alone, so a
 * typo anywhere else in the expression still fails.
 *
 * A credential is not data: `credentials.<name>` answers a CredentialReference
 * and reads nothing from the scope.
 */
export function evaluate(expression: Expression, scope: ExpressionScope): unknown {
	switch (expression.type) {
		case "literal":
			return expression.value;

		case "path": {
			// The parser guarantees the shape credentials.<name>, alone in its expression
			if (expression.root === "credentials") return new CredentialReference(expression.segments[0] as string);

			const lookup = lookupPath(expression, scope);
			if (!lookup.found) throw missingReference(expression, lookup.reason);
			return lookup.value;
		}

		case "coalesce": {
			const lookup = lookupPath(expression.left, scope);
			return lookup.found && lookup.value !== null ? lookup.value : evaluate(expression.right, scope);
		}

		case "not":
			return !asBoolean(evaluate(expression.operand, scope), "!");

		case "binary": {
			if (expression.op === "&&") {
				return asBoolean(evaluate(expression.left, scope), "&&") && asBoolean(evaluate(expression.right, scope), "&&");
			}
			if (expression.op === "||") {
				return asBoolean(evaluate(expression.left, scope), "||") || asBoolean(evaluate(expression.right, scope), "||");
			}

			const left = evaluate(expression.left, scope);
			const right = evaluate(expression.right, scope);

			if (expression.op === "==") return deepEqual(left, right);
			if (expression.op === "!=") return !deepEqual(left, right);
			return compare(expression.op, left, right);
		}
	}
}

/**
 * Walks `segments` into `value`, reading own properties only.
 * Never throws: a missing step is reported so callers can choose how to fail.
 * `label` names `value` in the reported reason (e.g. "input").
 */
export function getPath(value: unknown, segments: readonly PathSegment[], label = ""): PathLookup {
	let current = value;

	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i];
		const parent = formatPath(label, segments.slice(0, i)) || "the value";

		if (Array.isArray(current)) {
			if (typeof segment !== "number") {
				return { found: false, reason: `${parent} is an array and has no property "${segment}"` };
			}
			if (segment >= current.length) {
				return { found: false, reason: `${parent} has no index ${segment} (length ${current.length})` };
			}
			current = current[segment];
		} else if (typeof current === "object" && current !== null) {
			const key = String(segment);
			if (!hasOwn(current, key)) {
				return { found: false, reason: `${parent} has no property "${key}"` };
			}
			current = (current as Record<string, unknown>)[key];
		} else {
			return { found: false, reason: `${parent} is ${typeName(current)}, so "${segment}" cannot be read from it` };
		}
	}

	return { found: true, value: current };
}

/**
 * Looks a reference up in the scope. Data that is not there is reported, so
 * that `??` can supply a default. A node that has no output is thrown: that
 * is a mistake in the workflow, not optional data, and no default covers it.
 */
function lookupPath({ root, segments }: PathExpression, scope: ExpressionScope): PathLookup {
	// Not reached for an expression the parser made: a credential has no default and is not looked up
	if (root === "credentials") return { found: false, reason: "a credential is not data" };
	if (root !== "nodes") return getPath(scope[root], segments, root);

	// The parser guarantees the shape nodes.<name>.output…
	const name = segments[0] as string;
	if (!hasOwn(scope.nodes, name)) {
		throw missingReference(
			{ root, segments },
			`nodes.${name} has no output in this run (the node must be named, upstream of this one, and have succeeded)`,
		);
	}
	return getPath(scope.nodes[name].output, segments.slice(2), `nodes.${name}.output`);
}

function missingReference({ root, segments }: Pick<PathExpression, "root" | "segments">, reason: string): ExpressionError {
	return new ExpressionError("EXPR_MISSING_REFERENCE", `Reference ${formatPath(root, segments)} cannot be resolved: ${reason}`);
}

function asBoolean(value: unknown, operator: string): boolean {
	if (typeof value !== "boolean") {
		throw new ExpressionError("EXPR_TYPE_MISMATCH", `Operator ${operator} needs boolean operands but got ${typeName(value)}`);
	}
	return value;
}

function compare(operator: Exclude<ComparisonOperator, "==" | "!=">, left: unknown, right: unknown): boolean {
	const comparable = (typeof left === "number" && typeof right === "number") || (typeof left === "string" && typeof right === "string");
	if (!comparable) {
		throw new ExpressionError(
			"EXPR_TYPE_MISMATCH",
			`Operator ${operator} needs two numbers or two strings but got ${typeName(left)} and ${typeName(right)}`,
		);
	}

	const a = left as number | string;
	const b = right as number | string;
	switch (operator) {
		case ">":
			return a > b;
		case ">=":
			return a >= b;
		case "<":
			return a < b;
		case "<=":
			return a <= b;
	}
}

/** Structural equality over JSON values; values of different types are never equal. */
function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;

	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((item, i) => deepEqual(item, b[i]));
	}

	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	return aKeys.every(
		(key) => hasOwn(b, key) && deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
	);
}

function typeName(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "an array";
	if (typeof value === "object") return "an object";
	if (typeof value === "string") return "a string";
	if (typeof value === "number") return "a number";
	if (typeof value === "boolean") return "a boolean";
	return typeof value;
}
