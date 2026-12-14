import { z } from "zod";
import type { PageCursor } from "@tinyflow/database";
import { VersionNumberSchema } from "@tinyflow/schemas";

/** Collections return this many entries unless `?limit=` says otherwise (system-design §11.2). */
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

/** A cursor this API hands out is under 100 characters. */
const MAX_CURSOR_LENGTH = 200;

const BASE64URL = /^[A-Za-z0-9_-]+$/;
// The one format the database hands out: UTC with six digits of fraction. PostgreSQL has no year 0000.
const CURSOR_TIME = /^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UuidSchema = z.string().uuid();

/**
 * The text a client sends back as `?cursor=` to get the next page. It holds
 * the sort key of the last entry of the page; clients do not read it.
 */
export function encodeCursor(cursor: PageCursor): string {
	return encodeParts([cursor.createdAt, cursor.id]);
}

/**
 * Reads a cursor back. Returns null for anything `encodeCursor` could not
 * have produced, so that what reaches a query is a real timestamp and a UUID.
 */
export function decodeCursor(text: string): PageCursor | null {
	const parts = decodeParts(text);
	if (parts === null || parts.length !== 2) return null;

	const [createdAt, id] = parts;
	if (typeof createdAt !== "string" || typeof id !== "string") return null;
	if (!isCursorTime(createdAt) || !UuidSchema.safeParse(id).success) return null;

	return { createdAt, id };
}

/**
 * The cursor of a version list, which is sorted by version number: the number
 * of the last version of the page. A cursor of one list is not one of another.
 */
export function encodeVersionCursor(version: number): string {
	return encodeParts([version]);
}

/** Reads a version cursor back. Returns null for anything that is not a version number `encodeVersionCursor` wrapped. */
export function decodeVersionCursor(text: string): number | null {
	const parts = decodeParts(text);
	if (parts === null || parts.length !== 1) return null;

	const version = VersionNumberSchema.safeParse(parts[0]);
	return version.success ? version.data : null;
}

/** The largest id a record of a step's log can have: the end of PostgreSQL's BIGINT. */
const MAX_LOG_ID = 9223372036854775807n;

/**
 * The cursor of the log of a run, which is read in the order it was written:
 * the id of the last record of the page. The id is a whole number as text; it
 * may not fit a number here. A cursor of one list is not one of another.
 */
export function encodeLogCursor(id: string): string {
	return encodeParts([id]);
}

/** Reads a log cursor back. Returns null for anything that is not the id of a record `encodeLogCursor` wrapped. */
export function decodeLogCursor(text: string): string | null {
	const parts = decodeParts(text);
	if (parts === null || parts.length !== 1) return null;

	const [id] = parts;
	if (typeof id !== "string" || !/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > MAX_LOG_ID) return null;

	return id;
}

function encodeParts(parts: unknown[]): string {
	return Buffer.from(JSON.stringify(parts)).toString("base64url");
}

/** The sort key inside a cursor, or null for text that does not hold one. */
function decodeParts(text: string): unknown[] | null {
	if (text.length > MAX_CURSOR_LENGTH || !BASE64URL.test(text)) return null;

	let parts: unknown;
	try {
		parts = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
	} catch {
		return null;
	}

	return Array.isArray(parts) ? parts : null;
}

function isCursorTime(text: string): boolean {
	if (!CURSOR_TIME.test(text)) return false;

	// The pattern lets February 30th and 24:00 through. A date that does not come back as it went in is not one.
	const seconds = text.slice(0, 19);
	const date = new Date(`${seconds}Z`);
	return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === seconds;
}

const INVALID_CURSOR = "Cursor is not valid";

/**
 * The query parameters every collection takes, for `z.object({ ...pageQuery }).strict()`.
 * A limit out of range is refused, not adjusted.
 */
export const pageQuery = {
	limit: z
		.string()
		.default(String(DEFAULT_PAGE_SIZE))
		.transform((text, ctx) => {
			const limit = /^\d+$/.test(text) ? Number(text) : NaN;
			if (!(limit >= 1 && limit <= MAX_PAGE_SIZE)) {
				ctx.addIssue({ code: z.ZodIssueCode.custom, message: `limit must be a whole number from 1 to ${MAX_PAGE_SIZE}` });
				return z.NEVER;
			}
			return limit;
		}),
	cursor: z
		.string()
		.transform((text, ctx) => {
			const cursor = decodeCursor(text);
			if (!cursor) {
				ctx.addIssue({ code: z.ZodIssueCode.custom, message: INVALID_CURSOR });
				return z.NEVER;
			}
			return cursor;
		})
		.optional(),
};

/** The same two parameters for a version list, whose cursor is a version number. */
export const versionPageQuery = {
	limit: pageQuery.limit,
	cursor: z
		.string()
		.transform((text, ctx) => {
			const version = decodeVersionCursor(text);
			if (version === null) {
				ctx.addIssue({ code: z.ZodIssueCode.custom, message: INVALID_CURSOR });
				return z.NEVER;
			}
			return version;
		})
		.optional(),
};

/** The same two parameters for the log of a run, whose cursor is the id of a record. */
export const logPageQuery = {
	limit: pageQuery.limit,
	cursor: z
		.string()
		.transform((text, ctx) => {
			const id = decodeLogCursor(text);
			if (id === null) {
				ctx.addIssue({ code: z.ZodIssueCode.custom, message: INVALID_CURSOR });
				return z.NEVER;
			}
			return id;
		})
		.optional(),
};
