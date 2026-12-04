import { describe, it, expect } from "vitest";
import {
	LIMITS,
	bound,
	findJsonProblem,
	isSecretKey,
	redact,
	redactText,
	sanitizeErrorMessage,
	sanitizeForLog,
	sanitizeLogMessage,
	stripControlChars,
} from "../sanitize.js";

const MAX = { maxBytes: LIMITS.nodeOutputBytes };

describe("findJsonProblem", () => {
	it.each([
		[{ a: 1, b: "x", c: [true, null, { d: 2.5 }] }],
		[null],
		["text"],
		[0],
		[[]],
		[{}],
		[Object.assign(Object.create(null), { a: 1 })],
		[{ constructor: "Ferrari", prototype: 1 }],
	])("accepts JSON-safe value %j", (value) => {
		expect(findJsonProblem(value, MAX)).toBeNull();
	});

	it.each([
		["undefined at the top level", undefined, "$"],
		["undefined property", { a: { b: undefined } }, "$.a.b"],
		["undefined array item", { list: [1, undefined] }, "$.list[1]"],
		["NaN", { n: NaN }, "$.n"],
		["Infinity", [Infinity], "$[0]"],
		["BigInt", { big: 10n }, "$.big"],
		["function", { fn: () => 1 }, "$.fn"],
		["symbol", { s: Symbol("x") }, "$.s"],
		["Date", { at: new Date(0) }, "$.at"],
		["Map", { m: new Map() }, "$.m"],
		["class instance", { e: new Error("x") }, "$.e"],
		["NUL character", { s: "a\u0000b" }, "$.s"],
		["NUL in a key", { "k\u0000": 1 }, "$"],
		["lone surrogate", { s: "bad \ud800 pair" }, "$.s"],
	])("rejects %s and names the location", (_label, value, location) => {
		const problem = findJsonProblem(value, MAX);
		expect(problem).not.toBeNull();
		expect(problem).toContain(`${location}:`);
	});

	it("rejects an own __proto__ key", () => {
		const value = JSON.parse('{"nested": {"__proto__": {"x": 1}}}');
		expect(findJsonProblem(value, MAX)).toContain("__proto__");
	});

	it("rejects cycles", () => {
		const value: Record<string, unknown> = { a: {} };
		(value.a as Record<string, unknown>).self = value;
		expect(findJsonProblem(value, MAX)).toMatch(/circular/i);
	});

	it("accepts the same object referenced twice without a cycle", () => {
		const shared = { x: 1 };
		expect(findJsonProblem({ a: shared, b: shared }, MAX)).toBeNull();
	});

	it("rejects values nested deeper than the limit", () => {
		let deep: unknown = 1;
		for (let i = 0; i < 100; i++) deep = [deep];
		expect(findJsonProblem(deep, MAX)).toMatch(/nested/i);
	});

	it("rejects values larger than maxBytes, measured in UTF-8 bytes", () => {
		expect(findJsonProblem("x".repeat(100), { maxBytes: 50 })).toMatch(/bytes/);
		// 20 characters, 60 bytes
		expect(findJsonProblem("€".repeat(20), { maxBytes: 50 })).toMatch(/bytes/);
		expect(findJsonProblem("€".repeat(10), { maxBytes: 50 })).toBeNull();
	});
});

describe("redact", () => {
	it.each(["password", "Password", "db_password", "passwd", "clientSecret", "access_token", "refreshToken", "Authorization", "Cookie", "set-cookie", "api_key", "apiKey", "x-api-key", "credentials", "private_key", "privateKey"])(
		"treats %s as a secret key",
		(key) => {
			expect(isSecretKey(key)).toBe(true);
		},
	);

	it.each(["name", "email", "passenger", "compass", "author", "keyboard", "id"])("does not treat %s as a secret key", (key) => {
		expect(isSecretKey(key)).toBe(false);
	});

	it("replaces secret values at any depth and leaves the rest alone", () => {
		const input = {
			user: "ada",
			password: "hunter2",
			headers: { Authorization: "Bearer abc", accept: "json" },
			items: [{ token: { nested: "x" } }, { ok: 1 }],
		};
		expect(redact(input)).toEqual({
			user: "ada",
			password: "[REDACTED]",
			headers: { Authorization: "[REDACTED]", accept: "json" },
			items: [{ token: "[REDACTED]" }, { ok: 1 }],
		});
	});

	it("does not mutate its argument", () => {
		const input = { password: "hunter2", nested: { token: "t" } };
		redact(input);
		expect(input).toEqual({ password: "hunter2", nested: { token: "t" } });
	});
});

describe("bound", () => {
	it("truncates long strings with a marker", () => {
		const result = bound({ s: "x".repeat(1500) }, { maxStringLength: 1000 }) as { s: string };
		expect(result.s.startsWith("x".repeat(1000))).toBe(true);
		expect(result.s).toContain("[truncated 500 chars]");
	});

	it("replaces structures nested deeper than maxDepth", () => {
		const result = bound({ a: { b: { c: { d: 1 } } } }, { maxDepth: 2 });
		expect(result).toEqual({ a: { b: "[TRUNCATED: nested deeper than 2 levels]" } });
	});

	it("replaces an oversized value with a bounded preview", () => {
		const big = { items: Array.from({ length: 5000 }, (_, i) => ({ i, text: "lorem ipsum" })) };
		const result = bound(big, { maxBytes: 16 * 1024 }) as { truncated: boolean; originalBytes: number; preview: string };
		expect(result.truncated).toBe(true);
		expect(result.originalBytes).toBeGreaterThan(16 * 1024);
		expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(16 * 1024);
	});

	it("leaves small values untouched", () => {
		const value = { a: [1, "two", { three: null }] };
		expect(bound(value)).toEqual(value);
	});
});

describe("stripControlChars", () => {
	it("makes newlines and other control characters visible instead of active", () => {
		expect(stripControlChars("line1\nline2\r\n\tend")).toBe("line1\\nline2\\r\\n\\tend");
		expect(stripControlChars("bell\u0007 esc\u001b[31m del\u007f")).toBe("bell\\u0007 esc\\u001b[31m del\\u007f");
		expect(stripControlChars("sep\u2028para\u2029")).toBe("sep\\u2028para\\u2029");
	});

	it("leaves ordinary text, including non-ASCII, unchanged", () => {
		expect(stripControlChars("héllo wörld — ✓")).toBe("héllo wörld — ✓");
	});
});

describe("sanitizeForLog", () => {
	it("redacts, neutralizes control characters in values and keys, and bounds the result", () => {
		const result = sanitizeForLog({
			note: "ok\n2026-01-01 ERROR forged entry",
			"key\nwith newline": 1,
			password: "hunter2",
			long: "y".repeat(5000),
		}) as Record<string, unknown>;

		expect(result.note).toBe("ok\\n2026-01-01 ERROR forged entry");
		expect(Object.keys(result)).toContain("key\\nwith newline");
		expect(result.password).toBe("[REDACTED]");
		expect((result.long as string).length).toBeLessThan(1100);
		expect(JSON.stringify(result)).not.toContain("hunter2");
	});

	it("never returns more than the log entry limit", () => {
		const result = sanitizeForLog({ rows: Array.from({ length: 2000 }, () => "\n".repeat(50)) });
		expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(LIMITS.logEntryBytes);
	});

	it("survives values that are not JSON-safe", () => {
		const cyclic: Record<string, unknown> = { name: "loop" };
		cyclic.self = cyclic;
		expect(() => sanitizeForLog(cyclic)).not.toThrow();
		expect(() => sanitizeForLog({ big: 1n, fn: () => 1, u: undefined })).not.toThrow();
	});
});

describe("sanitizeLogMessage", () => {
	it("neutralizes control characters, redacts credentials, and truncates", () => {
		expect(sanitizeLogMessage("a\nb")).toBe("a\\nb");
		expect(sanitizeLogMessage("calling with Bearer abc.def.ghi")).toBe("calling with Bearer [REDACTED]");
		expect(sanitizeLogMessage("z".repeat(3000)).length).toBeLessThanOrEqual(LIMITS.logStringLength + 40);
	});
});

describe("redactText", () => {
	it.each([
		["Authorization: Bearer abc.def-123", "abc.def-123"],
		["failed: password=hunter2 for user ada", "hunter2"],
		['config {"api_key": "sk-12345"}', "sk-12345"],
		["connect postgres://ada:s3cr3t@db.internal:5432/app failed", "s3cr3t"],
		["access_token: tok_live_999, next", "tok_live_999"],
		["client_secret='shh'", "shh"],
	])("removes the credential from %j", (text, secret) => {
		const result = redactText(text);
		expect(result).not.toContain(secret);
		expect(result).toContain("[REDACTED]");
	});

	it("keeps the non-secret parts readable", () => {
		expect(redactText("connect postgres://ada:s3cr3t@db.internal:5432/app failed")).toBe(
			"connect postgres://ada:[REDACTED]@db.internal:5432/app failed",
		);
		expect(redactText("nothing secret here")).toBe("nothing secret here");
	});
});

describe("sanitizeErrorMessage", () => {
	it("uses the message of an Error and the string form of anything else", () => {
		expect(sanitizeErrorMessage(new Error("boom"))).toBe("boom");
		expect(sanitizeErrorMessage("plain")).toBe("plain");
		expect(sanitizeErrorMessage({ weird: true })).toBe('{"weird":true}');
		expect(sanitizeErrorMessage(undefined)).toBe("undefined");
	});

	it("never exceeds the persisted length limit", () => {
		const message = sanitizeErrorMessage(new Error("e".repeat(5000)));
		expect(message.length).toBeLessThanOrEqual(LIMITS.errorMessageLength);
		expect(message.endsWith("[truncated]")).toBe(true);
	});

	it("redacts credentials and neutralizes control characters", () => {
		const message = sanitizeErrorMessage(new Error("request failed\nAuthorization: Bearer abc123"));
		expect(message).not.toContain("abc123");
		expect(message).not.toContain("\n");
	});

	it("does not throw for hostile error objects", () => {
		const hostile = {
			get message(): string {
				throw new Error("gotcha");
			},
			toString(): string {
				throw new Error("gotcha");
			},
		};
		expect(() => sanitizeErrorMessage(hostile)).not.toThrow();
	});
});
