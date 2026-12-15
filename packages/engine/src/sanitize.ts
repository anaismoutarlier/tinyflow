/**
 * Helpers that keep untrusted data from damaging what TinyFlow persists or logs.
 *
 * Two different jobs live here and must not be confused:
 *
 * - `findJsonProblem` is a gate. Step outputs are stored as JSONB and become
 *   the input of later steps, so a value that would be silently altered by
 *   serialization (undefined, NaN, Date, …) is rejected, never "fixed".
 * - `redact` / `bound` / `stripControlChars` are lossy on purpose. They are
 *   for log entries and persisted error messages only. Applying them to step
 *   outputs would corrupt the data downstream nodes read.
 */

export const LIMITS = {
	/** A step's output (and therefore the next step's input) as UTF-8 JSON. */
	nodeOutputBytes: 256 * 1024,
	/** One log entry's data as UTF-8 JSON. */
	logEntryBytes: 16 * 1024,
	/** Any single string inside a log entry, and the log message. */
	logStringLength: 1000,
	/** Nesting depth kept in a log entry. */
	logDepth: 8,
	/** Error text stored with a step attempt (the column is VARCHAR(1000)). */
	errorMessageLength: 1000,
} as const;

export const REDACTED = "[REDACTED]";

/** Hard recursion cap for every walker in this file. */
const MAX_WALK_DEPTH = 64;

const SECRET_KEY = /password|passwd|secret|token|authorization|cookie|api[-_]?key|credential|private[-_]?key/i;
// C0 and C1 control characters, DEL, and the Unicode line/paragraph separators.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

const encoder = new TextEncoder();

export function jsonByteLength(value: unknown): number {
	return encoder.encode(JSON.stringify(value)).length;
}

/**
 * Checks that a value survives a JSON round trip unchanged and fits in
 * `maxBytes`. Returns null when it does, otherwise a description of the first
 * problem prefixed with its location (`$.items[2].price: …`).
 */
export function findJsonProblem(value: unknown, options: { maxBytes: number }): string | null {
	const problem = findProblem(value, "$", 0, new Set());
	if (problem) return problem;

	const bytes = jsonByteLength(value);
	if (bytes > options.maxBytes) {
		return `$: value is ${bytes} bytes as JSON; the limit is ${options.maxBytes} bytes`;
	}
	return null;
}

function findProblem(value: unknown, path: string, depth: number, ancestors: Set<object>): string | null {
	if (value === null || typeof value === "boolean") return null;

	if (typeof value === "string") return stringProblem(value, path);

	if (typeof value === "number") {
		return Number.isFinite(value) ? null : `${path}: ${value} cannot be represented in JSON`;
	}

	if (typeof value !== "object") {
		return `${path}: ${typeof value} cannot be represented in JSON`;
	}

	if (depth >= MAX_WALK_DEPTH) return `${path}: value is nested deeper than ${MAX_WALK_DEPTH} levels`;
	if (ancestors.has(value)) return `${path}: circular reference`;

	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			for (let i = 0; i < value.length; i++) {
				const problem = findProblem(value[i], `${path}[${i}]`, depth + 1, ancestors);
				if (problem) return problem;
			}
			return null;
		}

		if (!isPlainObject(value)) {
			return `${path}: ${describeObject(value)} is not a plain object and would not survive serialization`;
		}

		for (const key of Object.keys(value)) {
			if (key === "__proto__") return `${path}: key "__proto__" is not allowed`;
			const keyProblem = stringProblem(key, path);
			if (keyProblem) return keyProblem.replace(": string", `: key ${JSON.stringify(key)}`);

			const problem = findProblem(value[key], childPath(path, key), depth + 1, ancestors);
			if (problem) return problem;
		}
		return null;
	} finally {
		// Only ancestors count: the same object may legitimately appear twice as a sibling.
		ancestors.delete(value);
	}
}

function stringProblem(value: string, path: string): string | null {
	if (value.includes("\u0000")) return `${path}: string contains a NUL character, which PostgreSQL JSONB cannot store`;
	if (LONE_SURROGATE.test(value)) return `${path}: string contains an unpaired surrogate and is not valid Unicode`;
	return null;
}

export function isSecretKey(key: string): boolean {
	return SECRET_KEY.test(key);
}

/** Returns a copy in which the value of every secret-looking key is replaced, at any depth. */
export function redact(value: unknown): unknown {
	return mapJson(value, 0, (key, child, recurse) => (isSecretKey(key) ? REDACTED : recurse(child)));
}

export interface BoundOptions {
	maxDepth?: number;
	maxStringLength?: number;
	maxBytes?: number;
}

/**
 * Returns a copy that is guaranteed small: long strings are cut, structures
 * below `maxDepth` are replaced by a marker, and if the result is still larger
 * than `maxBytes` it is replaced by `{ truncated, originalBytes, preview }`.
 * Every cut leaves a visible marker so a reader knows data is missing.
 * Expects a JSON-safe value (see `toJsonSafe`).
 */
export function bound(value: unknown, options: BoundOptions = {}): unknown {
	const maxDepth = options.maxDepth ?? LIMITS.logDepth;
	const maxStringLength = options.maxStringLength ?? LIMITS.logStringLength;
	const maxBytes = options.maxBytes ?? LIMITS.logEntryBytes;

	const walk = (current: unknown, depth: number): unknown => {
		if (typeof current === "string") return truncate(current, maxStringLength);
		if (typeof current !== "object" || current === null) return current;
		if (depth >= maxDepth) return `[TRUNCATED: nested deeper than ${maxDepth} levels]`;
		if (Array.isArray(current)) return current.map((item) => walk(item, depth + 1));

		const result: Record<string, unknown> = {};
		for (const key of Object.keys(current)) {
			setOwn(result, key, walk((current as Record<string, unknown>)[key], depth + 1));
		}
		return result;
	};

	const bounded = walk(value, 0);
	const json = JSON.stringify(bounded);
	const bytes = encoder.encode(json).length;
	if (bytes <= maxBytes) return bounded;

	// One UTF-16 unit is at most 3 bytes in UTF-8 and at most 6 once JSON-escaped
	// inside the preview string, so an eighth of the budget always fits.
	return { truncated: true, originalBytes: bytes, preview: json.slice(0, Math.floor(maxBytes / 8)) };
}

/**
 * Replaces control characters with their visible escape (`\n` becomes the two
 * characters `\` `n`). A logged value can then never start a new line or
 * drive a terminal, which is how forged log entries are injected.
 */
export function stripControlChars(text: string): string {
	return text.replace(CONTROL_CHARS, (char) => {
		if (char === "\n") return "\\n";
		if (char === "\r") return "\\r";
		if (char === "\t") return "\\t";
		return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
	});
}

/**
 * Makes any value representable as JSON without throwing, for logging only:
 * cycles, BigInt, functions, undefined, and non-plain objects become
 * descriptive strings.
 */
export function toJsonSafe(value: unknown): unknown {
	const walk = (current: unknown, depth: number, ancestors: Set<object>): unknown => {
		if (current === null || typeof current === "string" || typeof current === "boolean") return current;
		if (typeof current === "number") return Number.isFinite(current) ? current : String(current);
		if (typeof current === "bigint") return `${current}n`;
		if (typeof current !== "object") return `[${typeof current}]`;

		if (ancestors.has(current)) return "[Circular]";
		if (depth >= MAX_WALK_DEPTH) return "[TRUNCATED]";

		if (current instanceof Date) return Number.isNaN(current.getTime()) ? "[Invalid Date]" : current.toISOString();
		if (!Array.isArray(current) && !isPlainObject(current)) return `[${describeObject(current)}]`;

		ancestors.add(current);
		try {
			if (Array.isArray(current)) {
				return Array.from(current, (item) => walk(item, depth + 1, ancestors));
			}
			const result: Record<string, unknown> = {};
			for (const key of Object.keys(current)) {
				setOwn(result, key, walk(current[key], depth + 1, ancestors));
			}
			return result;
		} finally {
			ancestors.delete(current);
		}
	};

	return walk(value, 0, new Set());
}

/** Everything a value goes through before it may appear in a log entry. */
export function sanitizeForLog(value: unknown, options: BoundOptions = {}): unknown {
	const redacted = redact(toJsonSafe(value));
	const neutralized = mapJson(
		redacted,
		0,
		(_key, child, recurse) => recurse(child),
		(text) => stripControlChars(text),
	);
	return bound(neutralized, options);
}

/** The longest text `sanitizeLogMessage` runs the patterns of `redactText` on: four times what it keeps. */
const LOG_MESSAGE_INPUT_LENGTH = LIMITS.logStringLength * 4;

// A secret that the cut of a long message left open at its end. `redactText`
// does not see these two: a value in quotes needs its closing quote there, and
// the password of a URL its `@`.
const OPEN_QUOTED_VALUE =
	/((?:password|passwd|secret|token|api[-_]?key|authorization|credential|private[-_]?key)[\w.-]*["']?\s*[=:]\s*)(?:"[^"]*|'[^']*)$/i;
const OPEN_URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]*$/i;

/**
 * A log message as it may be written: credentials removed, control characters
 * neutralized, at most `LIMITS.logStringLength` characters and a marker that
 * counts what was left out.
 *
 * The patterns take time that grows with the square of the length on a long
 * run of word characters, so they run on the first 4,000 characters only. A
 * message up to that length reads as if there were no such limit.
 */
export function sanitizeLogMessage(message: string): string {
	const head = message.slice(0, LOG_MESSAGE_INPUT_LENGTH);
	const cutOff = message.length - head.length;

	let redacted = redactText(head);
	if (cutOff > 0) {
		redacted = redacted.replace(OPEN_QUOTED_VALUE, `$1${REDACTED}`).replace(OPEN_URL_PASSWORD, `$1${REDACTED}`);
	}
	const cleaned = stripControlChars(redacted);

	const leftOut = Math.max(0, cleaned.length - LIMITS.logStringLength) + cutOff;
	if (leftOut === 0) return cleaned;
	return `${cleaned.slice(0, LIMITS.logStringLength)}…[truncated ${leftOut} chars]`;
}

/**
 * Removes credentials that tend to end up in free text such as error
 * messages: bearer/basic tokens, `key=value` pairs with a secret-looking key,
 * and the password in a URL.
 */
export function redactText(text: string): string {
	return text
		.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
		.replace(
			/([\w.-]*(?:password|passwd|secret|token|api[-_]?key|authorization|credential|private[-_]?key)[\w.-]*["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&"']+)/gi,
			`$1${REDACTED}`,
		)
		.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, `$1${REDACTED}@`);
}

/**
 * Turns anything that was thrown into text that is safe to persist:
 * credentials removed, control characters neutralized, at most `maxLength`
 * characters. Never throws, because it runs while handling another failure.
 */
export function sanitizeErrorMessage(error: unknown, maxLength: number = LIMITS.errorMessageLength): string {
	const marker = "…[truncated]";
	let text: string;
	try {
		text = describeError(error);
	} catch {
		text = "Unknown error (its message could not be read)";
	}

	// Cap the work the regexes below can be made to do.
	const wasCut = text.length > maxLength * 4;
	const cleaned = stripControlChars(redactText(text.slice(0, maxLength * 4)));

	if (!wasCut && cleaned.length <= maxLength) return cleaned;
	return cleaned.slice(0, maxLength - marker.length) + marker;
}

function describeError(error: unknown): string {
	if (typeof error === "string") return error;
	if (typeof error === "object" && error !== null) {
		const message = (error as { message?: unknown }).message;
		if (typeof message === "string") return message;
		const json = JSON.stringify(toJsonSafe(error));
		if (typeof json === "string") return json;
	}
	return String(error);
}

function truncate(text: string, maxLength: number): string {
	if (text.length <= maxLength) return text;
	return `${text.slice(0, maxLength)}…[truncated ${text.length - maxLength} chars]`;
}

/** Copies a JSON-safe tree; `mapEntry` decides what each object property becomes. */
function mapJson(
	value: unknown,
	depth: number,
	mapEntry: (key: string, child: unknown, recurse: (child: unknown) => unknown) => unknown,
	mapString: (text: string) => string = (text) => text,
): unknown {
	if (typeof value === "string") return mapString(value);
	if (typeof value !== "object" || value === null) return value;
	if (depth >= MAX_WALK_DEPTH) return "[TRUNCATED]";

	const recurse = (child: unknown) => mapJson(child, depth + 1, mapEntry, mapString);
	if (Array.isArray(value)) return value.map(recurse);

	const result: Record<string, unknown> = {};
	for (const key of Object.keys(value)) {
		setOwn(result, mapString(key), mapEntry(key, (value as Record<string, unknown>)[key], recurse));
	}
	return result;
}

function isPlainObject(value: object): value is Record<string, unknown> {
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function describeObject(value: object): string {
	const name = (Object.getPrototypeOf(value) as { constructor?: { name?: unknown } } | null)?.constructor?.name;
	return typeof name === "string" && name !== "" ? `a ${name} instance` : "an object with a custom prototype";
}

function childPath(path: string, key: string): string {
	return IDENTIFIER.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

// Plain assignment would trigger the __proto__ setter for that key.
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}
