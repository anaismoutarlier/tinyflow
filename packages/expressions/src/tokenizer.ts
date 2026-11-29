import { ExpressionError } from "./errors.js";
import { hasOwn } from "./util.js";

export type Token =
	| { type: "number"; value: number; raw: string; position: number }
	| { type: "string"; value: string; position: number }
	| { type: "ident"; value: string; position: number }
	| { type: "punct"; value: Punctuation; position: number }
	| { type: "end"; position: number };

export type Punctuation = "==" | "!=" | ">=" | "<=" | "&&" | "||" | "??" | ">" | "<" | "!" | "(" | ")" | "." | "[" | "]";

// Longest first, so ">=" wins over ">".
const PUNCTUATION: Punctuation[] = ["==", "!=", ">=", "<=", "&&", "||", "??", ">", "<", "!", "(", ")", ".", "[", "]"];

const NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/y;
const WHITESPACE = /\s/;

const SIMPLE_ESCAPES: Record<string, string> = {
	"\\": "\\",
	'"': '"',
	"'": "'",
	n: "\n",
	r: "\r",
	t: "\t",
};

export interface TokenizeResult {
	tokens: Token[];
	/** Index just past the consumed input: the closing "}}" when `untilClose`, else the end of the source. */
	end: number;
}

/**
 * Turns expression source into tokens.
 *
 * With `untilClose`, scanning starts at `start` (just after a "{{") and stops
 * at the first "}}" that is not inside a string literal — which is why the
 * template parser cannot simply search for "}}" itself.
 */
export function tokenize(source: string, start = 0, untilClose = false): TokenizeResult {
	const tokens: Token[] = [];
	let i = start;

	while (true) {
		if (i >= source.length) {
			if (untilClose) {
				throw new ExpressionError("EXPR_SYNTAX", 'Unclosed "{{": expected "}}"', start);
			}
			break;
		}

		const char = source[i];

		if (untilClose && char === "}" && source[i + 1] === "}") {
			break;
		}

		if (WHITESPACE.test(char)) {
			i++;
			continue;
		}

		if (char === '"' || char === "'") {
			const { value, end } = readString(source, i);
			tokens.push({ type: "string", value, position: i });
			i = end;
			continue;
		}

		if (isDigit(char) || (char === "-" && isDigit(source[i + 1]))) {
			NUMBER.lastIndex = i;
			const raw = NUMBER.exec(source)![0];
			const value = Number(raw);
			if (!Number.isFinite(value)) {
				throw new ExpressionError("EXPR_SYNTAX", `Number ${raw} is out of range`, i);
			}
			tokens.push({ type: "number", value, raw, position: i });
			i += raw.length;
			continue;
		}

		IDENTIFIER.lastIndex = i;
		const identifier = IDENTIFIER.exec(source);
		if (identifier) {
			tokens.push({ type: "ident", value: identifier[0], position: i });
			i += identifier[0].length;
			continue;
		}

		const punctuation = PUNCTUATION.find((p) => source.startsWith(p, i));
		if (punctuation) {
			tokens.push({ type: "punct", value: punctuation, position: i });
			i += punctuation.length;
			continue;
		}

		throw new ExpressionError("EXPR_SYNTAX", `Unexpected character ${JSON.stringify(char)}`, i);
	}

	tokens.push({ type: "end", position: i });
	return { tokens, end: i };
}

function isDigit(char: string | undefined): boolean {
	return char !== undefined && char >= "0" && char <= "9";
}

function readString(source: string, start: number): { value: string; end: number } {
	const quote = source[start];
	let value = "";
	let i = start + 1;

	while (i < source.length) {
		const char = source[i];

		if (char === quote) {
			return { value, end: i + 1 };
		}

		if (char === "\\") {
			const next = source[i + 1];
			if (next === "u") {
				const hex = source.slice(i + 2, i + 6);
				if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
					throw new ExpressionError("EXPR_SYNTAX", "Invalid \\u escape: expected four hex digits", i);
				}
				value += String.fromCharCode(parseInt(hex, 16));
				i += 6;
				continue;
			}
			if (next !== undefined && hasOwn(SIMPLE_ESCAPES, next)) {
				value += SIMPLE_ESCAPES[next];
				i += 2;
				continue;
			}
			throw new ExpressionError("EXPR_SYNTAX", `Unknown escape sequence \\${next ?? ""}`, i);
		}

		value += char;
		i++;
	}

	throw new ExpressionError("EXPR_SYNTAX", "Unterminated string literal", start);
}
