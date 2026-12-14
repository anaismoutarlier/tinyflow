import { describe, it, expect } from "vitest";
import { z } from "zod";
import { ApiError } from "../errors.js";
import { parseQuery } from "../http.js";
import {
	DEFAULT_PAGE_SIZE,
	MAX_PAGE_SIZE,
	decodeCursor,
	decodeLogCursor,
	decodeVersionCursor,
	encodeCursor,
	encodeLogCursor,
	encodeVersionCursor,
	logPageQuery,
	pageQuery,
	versionPageQuery,
} from "../pagination.js";
import { id } from "./test-helpers.js";

const cursor = { createdAt: "2026-12-03T03:25:28.463401Z", id: id(1) };

/** A cursor string that decodes to this JSON value, as a client could forge it. */
const forged = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** The `details` of the 400 a query string is refused with. */
function refusalOf(schema: z.ZodTypeAny, query: unknown): unknown {
	try {
		parseQuery(schema, query);
	} catch (error) {
		expect(error).toBeInstanceOf(ApiError);
		expect(error).toMatchObject({ status: 400, code: "VALIDATION_FAILED", message: "Query string is not valid" });
		return (error as ApiError).details;
	}
	throw new Error("Expected the query string to be refused");
}

describe("cursor", () => {
	it("survives the round trip with all six digits of the fraction", () => {
		expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
	});

	it("is opaque text that needs no escaping in a URL", () => {
		const text = encodeCursor(cursor);

		expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(text).not.toContain("2026");
	});

	it.each([
		["an empty string", ""],
		["text that is not base64", "!!!"],
		["base64 of something that is not JSON", Buffer.from("not json").toString("base64url")],
		["an object", forged({ createdAt: cursor.createdAt, id: cursor.id })],
		["an array with one part", forged([cursor.createdAt])],
		["an array with three parts", forged([cursor.createdAt, cursor.id, "more"])],
		["parts that are not strings", forged([1764732328463, 7])],
		["null", forged(null)],
		["an id that is not a UUID", forged([cursor.createdAt, "wf-1"])],
		["an id with SQL in it", forged([cursor.createdAt, `${cursor.id}' OR '1'='1`])],
		["a time without microseconds", forged(["2026-12-03T03:25:28.463Z", cursor.id])],
		["a time in another format", forged(["2026-12-03 03:25:28.463401+00", cursor.id])],
		["a time with an offset", forged(["2026-12-03T03:25:28.463401+02:00", cursor.id])],
		["a time followed by more text", forged([`${cursor.createdAt}; DROP TABLE workflows`, cursor.id])],
		["month 13", forged(["2026-13-03T03:25:28.463401Z", cursor.id])],
		["February 30th", forged(["2026-02-30T03:25:28.463401Z", cursor.id])],
		["hour 24", forged(["2026-12-03T24:00:00.000000Z", cursor.id])],
		["second 60", forged(["2026-12-03T03:25:60.463401Z", cursor.id])],
		["the year 0000, which PostgreSQL does not have", forged(["0000-01-01T00:00:00.000000Z", cursor.id])],
		["infinity", forged(["infinity", cursor.id])],
	])("refuses %s", (_label, text) => {
		expect(decodeCursor(text)).toBeNull();
	});

	it.each(["1000-01-01T00:00:00.000000Z", "2024-02-29T23:59:59.999999Z", "9999-12-31T23:59:59.999999Z"])("accepts the time %s", (createdAt) => {
		expect(decodeCursor(forged([createdAt, cursor.id]))).toEqual({ createdAt, id: cursor.id });
	});

	it("refuses a cursor of the version list", () => {
		expect(decodeCursor(encodeVersionCursor(7))).toBeNull();
	});
});

describe("version cursor", () => {
	it.each([1, 7, 2_147_483_647])("survives the round trip with version %d", (version) => {
		expect(decodeVersionCursor(encodeVersionCursor(version))).toBe(version);
	});

	it("is opaque text that needs no escaping in a URL", () => {
		expect(encodeVersionCursor(1234567)).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(encodeVersionCursor(1234567)).not.toContain("1234567");
	});

	it.each([
		["an empty string", ""],
		["text that is not base64", "!!!"],
		["a number that is not encoded", "7"],
		["base64 of something that is not JSON", Buffer.from("not json").toString("base64url")],
		["a number outside an array", forged(7)],
		["an object", forged({ version: 7 })],
		["an empty array", forged([])],
		["an array with two parts", forged([7, 8])],
		["a number as text", forged(["7"])],
		["a number with SQL after it", forged(["7 OR 1=1"])],
		["null", forged([null])],
		["zero", forged([0])],
		["a negative number", forged([-1])],
		["a fraction", forged([1.5])],
		["a number above the INTEGER range", forged([2_147_483_648])],
		["a cursor of the workflow list", encodeCursor(cursor)],
	])("refuses %s", (_label, text) => {
		expect(decodeVersionCursor(text)).toBeNull();
	});
});

describe("pageQuery", () => {
	const schema = z.object(pageQuery).strict();
	const parse = (query: unknown) => parseQuery(schema, query);
	const refusal = (query: unknown) => refusalOf(schema, query);

	it("uses a page size of 50 and no cursor when nothing is given", () => {
		expect(DEFAULT_PAGE_SIZE).toBe(50);
		expect(parse({})).toEqual({ limit: 50 });
	});

	it.each([
		["1", 1],
		["50", 50],
		["200", 200],
		["007", 7],
	])("reads limit=%s", (limit, expected) => {
		expect(parse({ limit })).toEqual({ limit: expected });
	});

	it("allows at most 200 per page", () => {
		expect(MAX_PAGE_SIZE).toBe(200);
	});

	it.each(["0", "201", "1000", "-1", "1.5", "1e2", "0x10", " 5", "5 ", "", "ten", "99999999999999999999999"])("refuses limit=%j instead of adjusting it", (limit) => {
		expect(refusal({ limit })).toEqual([{ path: ["limit"], message: expect.any(String) }]);
	});

	it("decodes the cursor", () => {
		expect(parse({ cursor: encodeCursor(cursor), limit: "10" })).toEqual({ limit: 10, cursor });
	});

	it.each(["", "abc", forged(["2026-02-30T03:25:28.463401Z", cursor.id]), "A".repeat(10_000)])("refuses the cursor %j", (text) => {
		expect(refusal({ cursor: text })).toEqual([{ path: ["cursor"], message: "Cursor is not valid" }]);
	});

	it("refuses a parameter given twice, a nested one, and one it does not know", () => {
		expect(refusal({ limit: ["1", "2"] })).toEqual([{ path: ["limit"], message: expect.any(String) }]);
		expect(refusal({ cursor: { a: "b" } })).toEqual([{ path: ["cursor"], message: expect.any(String) }]);
		expect(refusal({ limt: "5" })).toEqual([{ path: [], message: expect.stringContaining("limt") }]);
	});

	it("reports every problem of a query string", () => {
		expect(refusal({ limit: "0", cursor: "abc" })).toHaveLength(2);
	});
});

describe("versionPageQuery", () => {
	const schema = z.object(versionPageQuery).strict();
	const parse = (query: unknown) => parseQuery(schema, query);
	const refusal = (query: unknown) => refusalOf(schema, query);

	it("uses a page size of 50 and no cursor when nothing is given", () => {
		expect(parse({})).toEqual({ limit: 50 });
	});

	it("reads the limit like every collection", () => {
		expect(parse({ limit: "200" })).toEqual({ limit: 200 });
		expect(refusal({ limit: "201" })).toEqual([{ path: ["limit"], message: expect.any(String) }]);
	});

	it("decodes the cursor to the version the page before ended with", () => {
		expect(parse({ cursor: encodeVersionCursor(7), limit: "10" })).toEqual({ limit: 10, cursor: 7 });
	});

	it.each(["", "abc", "7", forged([0]), encodeCursor(cursor), "A".repeat(10_000)])("refuses the cursor %j", (text) => {
		expect(refusal({ cursor: text })).toEqual([{ path: ["cursor"], message: "Cursor is not valid" }]);
	});

	it("refuses a parameter it does not know", () => {
		expect(refusal({ archived: "true" })).toEqual([{ path: [], message: expect.stringContaining("archived") }]);
	});
});

describe("log cursor", () => {
	// The id of a record is a BIGINT: the last one does not fit a number here.
	it.each(["1", "42", "9007199254740993", "9223372036854775807"])("survives the round trip with the record %s", (record) => {
		expect(decodeLogCursor(encodeLogCursor(record))).toBe(record);
	});

	it("is opaque text that needs no escaping in a URL", () => {
		expect(encodeLogCursor("1234567")).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(encodeLogCursor("1234567")).not.toContain("1234567");
	});

	it.each([
		["an empty string", ""],
		["text that is not base64", "!!!"],
		["a number that is not encoded", "7"],
		["base64 of something that is not JSON", Buffer.from("not json").toString("base64url")],
		["text outside an array", forged("7")],
		["an object", forged({ id: "7" })],
		["an empty array", forged([])],
		["an array with two parts", forged(["7", "8"])],
		["a number that is not text", forged([7])],
		["a number with SQL after it", forged(["7 OR 1=1"])],
		["null", forged([null])],
		["zero", forged(["0"])],
		["a number that starts with zero", forged(["07"])],
		["a negative number", forged(["-1"])],
		["a fraction", forged(["1.5"])],
		["an empty text", forged([""])],
		["a number above the BIGINT range", forged(["9223372036854775808"])],
		["a number of a hundred digits", forged(["9".repeat(100)])],
		["a cursor of the workflow list", encodeCursor(cursor)],
		["a cursor of the version list", encodeVersionCursor(7)],
	])("refuses %s", (_label, text) => {
		expect(decodeLogCursor(text)).toBeNull();
	});

	it("is no cursor of another list", () => {
		expect(decodeCursor(encodeLogCursor("7"))).toBeNull();
		expect(decodeVersionCursor(encodeLogCursor("7"))).toBeNull();
	});
});

describe("logPageQuery", () => {
	const schema = z.object(logPageQuery).strict();
	const parse = (query: unknown) => parseQuery(schema, query);
	const refusal = (query: unknown) => refusalOf(schema, query);

	it("uses a page size of 50 and no cursor when nothing is given", () => {
		expect(parse({})).toEqual({ limit: 50 });
	});

	it("reads the limit like every collection", () => {
		expect(parse({ limit: "200" })).toEqual({ limit: 200 });
		expect(refusal({ limit: "201" })).toEqual([{ path: ["limit"], message: expect.any(String) }]);
	});

	it("decodes the cursor to the record the page before ended with", () => {
		expect(parse({ cursor: encodeLogCursor("9007199254740993"), limit: "10" })).toEqual({ limit: 10, cursor: "9007199254740993" });
	});

	it.each(["", "abc", "7", forged(["0"]), encodeCursor(cursor), encodeVersionCursor(7), "A".repeat(10_000)])("refuses the cursor %j", (text) => {
		expect(refusal({ cursor: text })).toEqual([{ path: ["cursor"], message: "Cursor is not valid" }]);
	});

	it("refuses a parameter it does not know", () => {
		expect(refusal({ status: "failed" })).toEqual([{ path: [], message: expect.stringContaining("status") }]);
	});
});
