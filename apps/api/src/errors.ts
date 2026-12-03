import type { NextFunction, Request, Response } from "express";
import type { ApiErrorCode, ApiErrorResponse } from "@tinyflow/schemas";

/**
 * An error a route raises on purpose: the client gets this status, code and
 * message. Anything else that reaches the error handler is a bug or an outage
 * and is answered with a generic 500.
 */
export class ApiError extends Error {
	readonly status: number;
	readonly code: ApiErrorCode;
	readonly details?: unknown[];

	constructor(status: number, code: ApiErrorCode, message: string, details?: unknown[]) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
		if (details !== undefined) {
			this.details = details;
		}
	}
}

/** Every error response of the API has this shape (system-design §11.2). */
export function sendError(res: Response, status: number, code: ApiErrorCode, message: string, details?: unknown[]): void {
	const body: ApiErrorResponse = { error: message, code };
	if (details !== undefined) {
		body.details = details;
	}
	res.status(status).json(body);
}

/**
 * The errors `express.json()` raises carry a `type`. They are the client's
 * doing, so they get a 4xx of their own instead of the generic 500. The
 * message never repeats what the client sent.
 */
function fromBodyParser(err: unknown): ApiError | null {
	if (typeof err !== "object" || err === null) return null;

	const { type, status, expose, limit } = err as { type?: unknown; status?: unknown; expose?: unknown; limit?: unknown };
	if (typeof type !== "string" || typeof status !== "number" || status < 400 || status > 499 || expose !== true) return null;

	switch (type) {
		case "entity.too.large":
			return new ApiError(413, "PAYLOAD_TOO_LARGE", typeof limit === "number" ? `Request body is larger than ${limit} bytes` : "Request body is too large");
		case "entity.parse.failed":
			return new ApiError(400, "MALFORMED_JSON", "Request body is not valid JSON");
		case "charset.unsupported":
		case "encoding.unsupported":
			return new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Request body must be UTF-8 encoded JSON without content encoding");
		default:
			// The request ended early, or its length did not match Content-Length
			return new ApiError(400, "MALFORMED_JSON", "Request body could not be read");
	}
}

/** Central error handler: log details server-side, never leak them to clients. */
export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
	if (res.headersSent) {
		// Too late for a JSON answer; Express closes the connection.
		next(err);
		return;
	}

	const known = err instanceof ApiError ? err : fromBodyParser(err);
	if (known) {
		sendError(res, known.status, known.code, known.message, known.details);
		return;
	}

	console.error("Unhandled error:", err);
	sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
}
