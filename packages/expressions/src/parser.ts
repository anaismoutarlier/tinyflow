import { ExpressionError } from "./errors.js";
import { tokenize, type Punctuation, type Token } from "./tokenizer.js";

export type PathRoot = "input" | "trigger" | "nodes" | "credentials";
export type PathSegment = string | number;
export type ComparisonOperator = "==" | "!=" | ">" | ">=" | "<" | "<=";
export type BinaryOperator = ComparisonOperator | "&&" | "||";

export type PathExpression = { type: "path"; root: PathRoot; segments: PathSegment[] };

export type Expression =
	| { type: "literal"; value: string | number | boolean | null }
	| PathExpression
	| { type: "not"; operand: Expression }
	| { type: "binary"; op: BinaryOperator; left: Expression; right: Expression }
	// `left ?? right`: the reference if it resolves to something other than null, else the default.
	| { type: "coalesce"; left: PathExpression; right: Expression };

export const MAX_EXPRESSION_LENGTH = 1000;
export const MAX_PATH_DEPTH = 32;
export const MAX_NESTING_DEPTH = 32;

// Reading these would reach into the prototype chain instead of the data.
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const ROOTS = new Set<string>(["input", "trigger", "nodes", "credentials"]);
// The longest name a credential can have (CredentialNameSchema of @tinyflow/schemas).
const MAX_CREDENTIAL_NAME_LENGTH = 64;
const COMPARISON_OPERATORS = new Set<string>(["==", "!=", ">", ">=", "<", "<="]);
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parses one expression (the part between "{{" and "}}").
 *
 *   expr       := or
 *   or         := and ( "||" and )*
 *   and        := unary ( "&&" unary )*
 *   unary      := "!" unary | comparison
 *   comparison := value ( ( "==" | "!=" | ">" | ">=" | "<" | "<=" ) value )?
 *   value      := primary ( "??" value )?        left side: a path
 *   primary    := literal | path | "(" expr ")"
 *
 * "??" binds tightest, so a default always belongs to the reference written
 * next to it: `input.discount ?? 0 > 5` compares the discount (or 0) with 5.
 * This is not JavaScript's precedence, where it would read `?? (0 > 5)`.
 *
 * `credentials.<name>` names a credential (decisions C3, F28). It is a path
 * of the root `credentials` with the name as its one segment, and the only
 * thing its expression holds: the name is written out, and no operator can
 * ask a question about what it stands for.
 *
 * Recursive descent: one function per grammar rule, each consuming tokens and
 * returning an AST node. Nothing is ever handed to eval or new Function.
 */
export function parseExpression(source: string): Expression {
	assertLength(source, 0);
	return new Parser(tokenize(source).tokens).parseComplete();
}

/** Parses the tokens of an expression embedded in a template; `position` is where its source starts. */
export function parseTokens(tokens: Token[], sourceLength: number, position: number): Expression {
	if (sourceLength > MAX_EXPRESSION_LENGTH) {
		throw new ExpressionError("EXPR_TOO_LONG", `Expression is longer than ${MAX_EXPRESSION_LENGTH} characters`, position);
	}
	return new Parser(tokens).parseComplete();
}

/**
 * Parses a path with no root, e.g. `user.address["zip code"]` or `items[0].sku`.
 * Used where config names a location in a value rather than an expression
 * (`log.fields`, `set.fields[].name`).
 */
export function parsePath(source: string): PathSegment[] {
	assertLength(source, 0);
	const parser = new Parser(tokenize(source).tokens);
	return parser.parseRelativePath();
}

/** Renders a path the way a user would write it; used in error messages. */
export function formatPath(root: string, segments: readonly PathSegment[]): string {
	let text = root;
	for (const segment of segments) {
		if (typeof segment === "number") {
			text += `[${segment}]`;
		} else if (IDENTIFIER.test(segment)) {
			text += text === "" ? segment : `.${segment}`;
		} else {
			text += `[${JSON.stringify(segment)}]`;
		}
	}
	return text;
}

function assertLength(source: string, position: number): void {
	if (source.length > MAX_EXPRESSION_LENGTH) {
		throw new ExpressionError("EXPR_TOO_LONG", `Expression is longer than ${MAX_EXPRESSION_LENGTH} characters`, position);
	}
}

class Parser {
	private index = 0;
	private depth = 0;

	constructor(private readonly tokens: Token[]) {}

	parseComplete(): Expression {
		const expression = this.parseOr();
		this.expectEnd();
		if (!isCredentialPath(expression) && namesCredential(expression)) {
			throw new ExpressionError(
				"EXPR_SYNTAX",
				"A credential stands on its own between the braces, as {{ credentials.<name> }}: it cannot be compared, negated, combined, or given a default",
				0,
			);
		}
		return expression;
	}

	parseRelativePath(): PathSegment[] {
		const first = this.peek();
		if (first.type !== "ident") {
			throw this.unexpected(first, "a property name");
		}
		this.index++;
		const segments = [checkSegment(first.value, first.position), ...this.parseSegments()];
		this.expectEnd();
		return segments;
	}

	private parseOr(): Expression {
		let left = this.parseAnd();
		while (this.matchPunctuation("||")) {
			left = { type: "binary", op: "||", left, right: this.parseAnd() };
		}
		return left;
	}

	private parseAnd(): Expression {
		let left = this.parseUnary();
		while (this.matchPunctuation("&&")) {
			left = { type: "binary", op: "&&", left, right: this.parseUnary() };
		}
		return left;
	}

	private parseUnary(): Expression {
		const token = this.peek();
		if (token.type === "punct" && token.value === "!") {
			this.index++;
			return this.nested(token, () => ({ type: "not", operand: this.parseUnary() }));
		}
		return this.parseComparison();
	}

	private parseComparison(): Expression {
		const left = this.parseValue();
		const token = this.peek();
		if (token.type === "punct" && COMPARISON_OPERATORS.has(token.value)) {
			this.index++;
			return { type: "binary", op: token.value as ComparisonOperator, left, right: this.parseValue() };
		}
		return left;
	}

	private parseValue(): Expression {
		const left = this.parsePrimary();
		const token = this.peek();
		if (token.type !== "punct" || token.value !== "??") return left;

		// Only missing data is forgiven, so only something that reads data can have a default.
		// Anything else on the left would either be pointless (`0 ?? 1`) or forgive more than it shows.
		if (left.type !== "path") {
			throw new ExpressionError("EXPR_SYNTAX", 'The left side of "??" must be a reference such as input.discount', token.position);
		}
		this.index++;
		return this.nested(token, () => ({ type: "coalesce", left, right: this.parseValue() }));
	}

	private parsePrimary(): Expression {
		const token = this.peek();

		switch (token.type) {
			case "number":
			case "string":
				this.index++;
				return { type: "literal", value: token.value };

			case "ident":
				this.index++;
				if (token.value === "true") return { type: "literal", value: true };
				if (token.value === "false") return { type: "literal", value: false };
				if (token.value === "null") return { type: "literal", value: null };
				return this.parseRootedPath(token.value, token.position);

			case "punct":
				if (token.value === "(") {
					this.index++;
					return this.nested(token, () => {
						const inner = this.parseOr();
						const close = this.peek();
						if (close.type !== "punct" || close.value !== ")") {
							throw this.unexpected(close, '")"');
						}
						this.index++;
						return inner;
					});
				}
				throw this.unexpected(token, "a value");

			case "end":
				throw this.unexpected(token, "a value");
		}
	}

	private parseRootedPath(root: string, position: number): PathExpression {
		if (!ROOTS.has(root)) {
			const hint =
				root === "env"
					? "env references are not available in workflow expressions"
					: `Unknown reference "${root}": expressions can read input, trigger, and nodes.<name>.output`;
			throw new ExpressionError("EXPR_UNKNOWN_ROOT", hint, position);
		}

		if (root === "credentials") return this.parseCredential(position);

		const segments = this.parseSegments();

		if (root === "nodes") {
			const [name, output] = segments;
			if (typeof name !== "string" || !IDENTIFIER.test(name) || output !== "output") {
				throw new ExpressionError("EXPR_SYNTAX", "A node reference must look like nodes.<name>.output, optionally followed by a path", position);
			}
		}

		return { type: "path", root: root as PathRoot, segments };
	}

	/** What follows `credentials`: a dot, a name, and nothing that reads further. */
	private parseCredential(position: number): PathExpression {
		const malformed = () =>
			new ExpressionError("EXPR_SYNTAX", "A credential reference must look like credentials.<name>: the name written out after a dot, and nothing after it", position);

		const dot = this.peek();
		if (dot.type !== "punct" || dot.value !== ".") throw malformed();
		this.index++;

		const name = this.peek();
		if (name.type !== "ident" || name.value.length > MAX_CREDENTIAL_NAME_LENGTH) throw malformed();
		this.index++;
		checkSegment(name.value, name.position);

		const next = this.peek();
		if (next.type === "punct" && (next.value === "." || next.value === "[")) throw malformed();

		return { type: "path", root: "credentials", segments: [name.value] };
	}

	private parseSegments(): PathSegment[] {
		const segments: PathSegment[] = [];

		while (true) {
			const token = this.peek();

			if (token.type === "punct" && token.value === ".") {
				this.index++;
				const name = this.peek();
				if (name.type !== "ident") {
					throw this.unexpected(name, 'a property name after "."');
				}
				this.index++;
				segments.push(checkSegment(name.value, name.position));
			} else if (token.type === "punct" && token.value === "[") {
				this.index++;
				const key = this.peek();
				if (key.type === "string") {
					segments.push(checkSegment(key.value, key.position));
				} else if (key.type === "number" && /^\d+$/.test(key.raw)) {
					segments.push(key.value);
				} else {
					throw this.unexpected(key, 'a non-negative integer or a quoted key inside "[ ]"');
				}
				this.index++;
				const close = this.peek();
				if (close.type !== "punct" || close.value !== "]") {
					throw this.unexpected(close, '"]"');
				}
				this.index++;
			} else {
				return segments;
			}

			if (segments.length > MAX_PATH_DEPTH) {
				throw new ExpressionError("EXPR_TOO_DEEP", `Path has more than ${MAX_PATH_DEPTH} segments`, token.position);
			}
		}
	}

	/** Bounds recursion so a hostile "((((…" cannot overflow the stack. */
	private nested<T>(token: Token, parse: () => T): T {
		if (++this.depth > MAX_NESTING_DEPTH) {
			throw new ExpressionError("EXPR_TOO_DEEP", `Expression is nested deeper than ${MAX_NESTING_DEPTH} levels`, token.position);
		}
		try {
			return parse();
		} finally {
			this.depth--;
		}
	}

	private peek(): Token {
		return this.tokens[this.index];
	}

	private matchPunctuation(value: Punctuation): boolean {
		const token = this.peek();
		if (token.type === "punct" && token.value === value) {
			this.index++;
			return true;
		}
		return false;
	}

	private expectEnd(): void {
		const token = this.peek();
		if (token.type !== "end") {
			throw this.unexpected(token, "the end of the expression");
		}
	}

	private unexpected(token: Token, expected: string): ExpressionError {
		const found = token.type === "end" ? "the end of the expression" : JSON.stringify(describe(token));
		return new ExpressionError("EXPR_SYNTAX", `Expected ${expected} but found ${found}`, token.position);
	}
}

function isCredentialPath(expression: Expression): boolean {
	return expression.type === "path" && expression.root === "credentials";
}

function namesCredential(expression: Expression): boolean {
	switch (expression.type) {
		case "literal":
			return false;
		case "path":
			return isCredentialPath(expression);
		case "not":
			return namesCredential(expression.operand);
		case "binary":
		case "coalesce":
			return namesCredential(expression.left) || namesCredential(expression.right);
	}
}

function checkSegment(segment: string, position: number): string {
	if (FORBIDDEN_SEGMENTS.has(segment)) {
		throw new ExpressionError("EXPR_FORBIDDEN_SEGMENT", `"${segment}" is not allowed in a path`, position);
	}
	return segment;
}

function describe(token: Exclude<Token, { type: "end" }>): string {
	return token.type === "number" ? token.raw : token.value;
}
