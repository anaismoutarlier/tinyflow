import express, { type NextFunction, type Request, type RequestHandler, type RequestParamHandler, type Response } from "express";
import { z } from "zod";
import { findJsonProblem } from "@tinyflow/engine";
import type { ValidationIssue } from "@tinyflow/schemas";
import { ApiError } from "./errors.js";

/** Largest request body the API reads: a workflow definition may be up to 1 MB (system-design §11.2). */
export const JSON_BODY_LIMIT_BYTES = 1024 * 1024;

/** A request with many problems is told about the first ones. */
const MAX_REPORTED_ISSUES = 100;

const BODYLESS_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const UuidSchema = z.string().uuid();

/** Parses JSON bodies up to `limitBytes`. Only objects and arrays are accepted at the top level. */
export function jsonBody(limitBytes: number = JSON_BODY_LIMIT_BYTES): RequestHandler {
	return express.json({ limit: limitBytes });
}

function hasBody(req: Request): boolean {
	if (req.headers["transfer-encoding"] !== undefined) return true;
	const length = Number(req.headers["content-length"]);
	return Number.isFinite(length) && length > 0;
}

/**
 * A mutating request that carries a body must declare it as JSON.
 *
 * `express.json()` on its own skips a body of another type and the handler
 * then sees an empty object. Refusing it also keeps HTML forms out: a form
 * cannot send `application/json`, so another site cannot make a browser post
 * one with the session cookie. A request without a body (publish, cancel,
 * logout) needs no content type.
 */
export const requireJsonBody: RequestHandler = (req, res, next) => {
	if (BODYLESS_METHODS.has(req.method) || !hasBody(req)) {
		next();
		return;
	}

	const mediaType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
	if (mediaType !== "application/json") {
		next(new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Request body must be sent as application/json"));
		return;
	}
	next();
};

/**
 * Parses a request body with its schema. A mismatch is the caller's mistake
 * and becomes a 400 with one `{ path, message }` per issue.
 *
 * Only this function turns a Zod error into a 400. One raised anywhere else
 * (for example by stored data that no longer matches its schema) is not the
 * caller's doing and stays a 500.
 */
export function parseBody<TSchema extends z.ZodTypeAny>(schema: TSchema, body: unknown): z.output<TSchema> {
	const parsed = schema.safeParse(body);
	if (parsed.success) {
		return parsed.data;
	}

	throw new ApiError(400, "VALIDATION_FAILED", "Request body is not valid", reportedIssues(parsed.error));
}

/**
 * Parses a query string (`req.query`) with its schema, like `parseBody` does
 * a body. Every value arrives as text; a parameter given twice or written as
 * `a[b]=c` arrives as an array or an object and fails a schema that expects text.
 */
export function parseQuery<TSchema extends z.ZodTypeAny>(schema: TSchema, query: unknown): z.output<TSchema> {
	const parsed = schema.safeParse(query);
	if (parsed.success) {
		return parsed.data;
	}

	throw new ApiError(400, "VALIDATION_FAILED", "Query string is not valid", reportedIssues(parsed.error));
}

function reportedIssues(error: z.ZodError): ValidationIssue[] {
	return error.issues.slice(0, MAX_REPORTED_ISSUES).map((issue) => ({ path: issue.path, message: issue.message }));
}

/**
 * Refuses a part of a request body that PostgreSQL cannot store: a NUL
 * character or an unpaired surrogate in a string or a key. Without this check
 * the database refuses the statement and the caller gets a 500.
 *
 * `path` is where the value sits in the body. The message says where inside
 * the value the problem is (`$.nodes[0].config.text: …`).
 */
export function assertStorable(value: unknown, path: (string | number)[]): void {
	// The size is not checked here: the body parser has already limited it.
	const problem = findJsonProblem(value, { maxBytes: Infinity });
	if (problem) {
		throw new ApiError(400, "VALIDATION_FAILED", "Request body is not valid", [{ path, message: problem } satisfies ValidationIssue]);
	}
}

/**
 * For `router.param(name, uuidParam)`: an id that is not a UUID is answered
 * like a resource that does not exist, before it reaches a query (PostgreSQL
 * would refuse it with an error of its own).
 */
export const uuidParam: RequestParamHandler = (req, res, next, value) => {
	if (!UuidSchema.safeParse(value).success) {
		next(new ApiError(404, "NOT_FOUND", "Not found"));
		return;
	}
	next();
};

/** Express 4 does not wait for a handler's promise. This hands a rejection (or a throw) to the error handler. */
export function asyncHandler(handler: (req: Request, res: Response, next: NextFunction) => unknown): RequestHandler {
	return (req, res, next) => {
		new Promise((resolve) => resolve(handler(req, res, next))).catch(next);
	};
}

/** Last route: whatever nothing else answered is a JSON 404. */
export const notFound: RequestHandler = (req, res, next) => {
	next(new ApiError(404, "NOT_FOUND", "Not found"));
};
