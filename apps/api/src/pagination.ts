import { z } from "zod";
import type { PageCursor } from "@tinyflow/database";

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
	return Buffer.from(JSON.stringify([cursor.createdAt, cursor.id])).toString("base64url");
}

/**
 * Reads a cursor back. Returns null for anything `encodeCursor` could not
 * have produced, so that what reaches a query is a real timestamp and a UUID.
 */
export function decodeCursor(text: string): PageCursor | null {
	if (text.length > MAX_CURSOR_LENGTH || !BASE64URL.test(text)) return null;

	let parts: unknown;
	try {
		parts = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
	} catch {
		return null;
	}

	if (!Array.isArray(parts) || parts.length !== 2) return null;
	const [createdAt, id] = parts;
	if (typeof createdAt !== "string" || typeof id !== "string") return null;
	if (!isCursorTime(createdAt) || !UuidSchema.safeParse(id).success) return null;

	return { createdAt, id };
}

function isCursorTime(text: string): boolean {
	if (!CURSOR_TIME.test(text)) return false;

	// The pattern lets February 30th and 24:00 through. A date that does not come back as it went in is not one.
	const seconds = text.slice(0, 19);
	const date = new Date(`${seconds}Z`);
	return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === seconds;
}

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
				ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Cursor is not valid" });
				return z.NEVER;
			}
			return cursor;
		})
		.optional(),
};
