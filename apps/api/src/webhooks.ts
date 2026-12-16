import { randomBytes, createHash } from "node:crypto";
import { Router, type Request } from "express";
import type { DatabaseClient } from "@tinyflow/database";
import { EmptyRequestSchema, SetWebhookSecretRequestSchema, type WebhookSecretResponse, type WebhookTokenResponse } from "@tinyflow/schemas";
import type { AuthenticatedRequest } from "./auth.js";
import { ApiError } from "./errors.js";
import { asyncHandler, parseBody, uuidParam } from "./http.js";

// The token and the secret of a workflow's webhook (decisions F31, F32). The
// receiver of the requests themselves is in hooks.ts.

/** A token as the API makes one: 32 random bytes in base64url, 43 characters. The receiver takes nothing else for one. */
export const WEBHOOK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const userOf = (req: Request): string => (req as AuthenticatedRequest).userId;

const workflowNotFound = (): ApiError => new ApiError(404, "NOT_FOUND", "Workflow not found");

/** 32 random bytes, base64url: a token, or a signing secret the API makes. */
export const makeWebhookToken = (): string => randomBytes(32).toString("base64url");

/** What the database stores of a token: its SHA-256, in hex. */
export const hashWebhookToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export interface WebhooksRouterOptions {
	store: DatabaseClient;
}

/** The webhook routes of a workflow (system-design §11.7). */
export function createWebhooksRouter({ store }: WebhooksRouterOptions): Router {
	const router = Router();

	router.param("id", uuidParam);

	// Makes the token, or makes it anew: the old one stops working at once. The
	// token is in this answer and nowhere else; the database holds its hash.
	router.post(
		"/workflows/:id/webhook-token",
		asyncHandler(async (req, res) => {
			parseBody(EmptyRequestSchema, req.body);
			const token = makeWebhookToken();

			const made = await store.setWebhookToken(userOf(req), req.params.id, hashWebhookToken(token));
			if (!made) throw workflowNotFound();

			const body: WebhookTokenResponse = { token, createdAt: made.createdAt.toISOString(), rotatedAt: made.rotatedAt.toISOString() };
			res.status(201).json(body);
		}),
	);

	// The signing secret: the caller's, or one the API makes and shows once. A
	// secret goes with a token, so a workflow without one is refused.
	router.put(
		"/workflows/:id/webhook-secret",
		asyncHandler(async (req, res) => {
			const { secret } = parseBody(SetWebhookSecretRequestSchema, req.body);
			const made = secret === undefined ? makeWebhookToken() : null;

			const result = await store.setWebhookSecret(userOf(req), req.params.id, made ?? (secret as string));
			switch (result.status) {
				case "set": {
					const body: WebhookSecretResponse = { secretSetAt: result.secretSetAt.toISOString(), ...(made === null ? {} : { secret: made }) };
					res.json(body);
					return;
				}
				case "not_found":
					throw workflowNotFound();
				case "no_webhook":
					throw new ApiError(409, "WEBHOOK_NOT_CREATED", "Workflow has no webhook yet. Make its token first");
			}
		}),
	);

	// Removes the secret. A workflow without one answers the same: there is none afterwards either way.
	router.delete(
		"/workflows/:id/webhook-secret",
		asyncHandler(async (req, res) => {
			const result = await store.clearWebhookSecret(userOf(req), req.params.id);
			if (result.status === "not_found") throw workflowNotFound();

			res.status(204).end();
		}),
	);

	return router;
}
