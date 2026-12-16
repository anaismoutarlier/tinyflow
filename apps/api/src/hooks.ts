import { createHmac, timingSafeEqual } from "node:crypto";
import express, { Router, type Request } from "express";
import type { DatabaseClient, WebhookLimits, WebhookStartPlan } from "@tinyflow/database";
import { jsonByteLength } from "@tinyflow/engine";
import type { NodeRegistry } from "@tinyflow/engine";
import { IdempotencyKeySchema, WorkflowDefinitionSchema } from "@tinyflow/schemas";
import { ApiError, sendError } from "./errors.js";
import { assertStorable, asyncHandler, requireJsonBody } from "./http.js";
import { MAX_PAYLOAD_BYTES, notPublished, sendRunStart, triggerOf, workflowArchived } from "./runStarts.js";
import { WEBHOOK_TOKEN_PATTERN, hashWebhookToken } from "./webhooks.js";

/**
 * The receiver of webhook requests (decision F33): `POST /api/hooks/:token`,
 * mounted before `requireAuth`, since a request arrives with a token and no
 * user. The token names the workflow, whose owner the run is started as.
 *
 * What the request becomes is the trigger's payload: `{ body, headers, query }`,
 * without the headers that authenticate the request. The body is JSON of at
 * most 256 KB, read as it was sent, because a signature is over its bytes.
 */

/** Largest body the receiver reads (decision F33). */
export const MAX_HOOK_BODY_BYTES = 256 * 1024;

/** Headers that are not handed to the run: they authenticate the request, or the sender, to this receiver. */
const DROPPED_HEADERS: ReadonlySet<string> = new Set(["authorization", "proxy-authorization", "cookie"]);

/** The defaults of decision F33, when the API is given no others. */
export const DEFAULT_WEBHOOK_LIMITS: WebhookLimits = { runsPerMinute: 60, maxUnfinishedRuns: 100 };

export interface HooksRouterOptions {
	store: DatabaseClient;
	/** For the config of the webhook trigger, which says how a signature and a delivery ID are read. */
	registry: NodeRegistry;
	limits?: WebhookLimits;
}

interface RawBodyRequest extends Request {
	/** The body as it arrived, for the signature. Undefined for a request without a body. */
	rawBody?: Buffer;
}

const keepRawBody = (req: Request, _res: unknown, buffer: Buffer): void => {
	(req as RawBodyRequest).rawBody = buffer;
};

export function createHooksRouter({ store, registry, limits = DEFAULT_WEBHOOK_LIMITS }: HooksRouterOptions): Router {
	const router = Router();

	// A token that does not look like one is answered like one nobody has, before the body is read.
	router.param("token", (req, res, next, value) => {
		if (!WEBHOOK_TOKEN_PATTERN.test(value)) {
			next(new ApiError(404, "NOT_FOUND", "Not found"));
			return;
		}
		next();
	});

	router.post(
		"/:token",
		requireJsonBody,
		express.json({ limit: MAX_HOOK_BODY_BYTES, strict: false, verify: keepRawBody }),
		asyncHandler(async (req, res) => {
			const webhook = await store.lookupWebhook(hashWebhookToken(req.params.token));
			if (!webhook) throw new ApiError(404, "NOT_FOUND", "Not found");

			const rawBody = (req as RawBodyRequest).rawBody;
			// `express.json` leaves `{}` for a request without a body; the run gets null for it.
			const body: unknown = rawBody === undefined ? null : req.body;
			assertStorable(body, ["body"]);

			const result = await store.startWebhookRun(webhook.ownerId, webhook.workflowId, {
				limits,
				prepare: (stored) => prepare(stored, req, rawBody ?? Buffer.alloc(0), body, webhook.signingSecret),
			});

			switch (result.status) {
				case "started":
				case "repeated":
					sendRunStart(res, result);
					return;
				case "not_found":
					// The workflow of a token that was looked up a moment ago: gone in between.
					throw new ApiError(404, "NOT_FOUND", "Not found");
				case "archived":
					throw workflowArchived();
				case "inactive":
					throw new ApiError(409, "WORKFLOW_INACTIVE", "Workflow is switched off and takes no webhook requests");
				case "not_published":
					throw notPublished();
				case "trigger_not_webhook":
					throw new ApiError(409, "TRIGGER_NOT_WEBHOOK", "The latest version of this workflow does not start with a webhook trigger");
				case "invalid_signature":
					throw new ApiError(401, "INVALID_SIGNATURE", "The request is not signed as the workflow requires");
				case "rate_limited":
					res.set("Retry-After", String(result.retryAfterSeconds));
					sendError(res, 429, "RATE_LIMITED", `Too many runs of this workflow were started by webhook. Try again in ${result.retryAfterSeconds} seconds`);
					return;
			}
		}),
	);

	/**
	 * What the request means for the version it is to run: the trigger must be
	 * a webhook; its config says whether and how the request is signed, and
	 * which header carries the delivery ID. The payload is built last, and is
	 * held to the size of a node's output.
	 */
	function prepare(stored: unknown, req: Request, rawBody: Buffer, body: unknown, signingSecret: string | null): WebhookStartPlan {
		const trigger = triggerOf(stored);
		// A registry without the node cannot run such a version either.
		const webhookTrigger = registry.get("webhookTrigger");
		if (trigger.kind !== "webhookTrigger" || !webhookTrigger) return { refused: "trigger_not_webhook" };
		// The version was validated with this schema when it was published.
		const config = webhookTrigger.configSchema.parse(trigger.config) as { signature?: { header: string; prefix?: string; encoding: "hex" | "base64" }; deliveryIdHeader?: string };

		const dropped = new Set(DROPPED_HEADERS);
		if (config.signature) {
			dropped.add(config.signature.header.toLowerCase());
			if (!signatureHolds(req.get(config.signature.header), config.signature, rawBody, signingSecret)) return { refused: "invalid_signature" };
		}

		const headers: Record<string, unknown> = {};
		for (const [name, value] of Object.entries(req.headers)) {
			if (dropped.has(name) || value === undefined) continue;
			Object.defineProperty(headers, name, { value, enumerable: true, writable: true, configurable: true });
		}
		const payload = { body, headers, query: req.query };
		if (jsonByteLength(payload) > MAX_PAYLOAD_BYTES) {
			throw new ApiError(413, "PAYLOAD_TOO_LARGE", `The request is larger than ${MAX_PAYLOAD_BYTES} bytes with its headers and query`);
		}

		return { triggerNodeId: trigger.id, payload, deliveryId: deliveryIdOf(req, config.deliveryIdHeader) };
	}

	return router;
}

/**
 * Whether the signature header holds the HMAC-SHA256 of the raw body with the
 * secret (decision F32), compared in constant time. Without a stored secret
 * nothing holds: a trigger that requires a signature refuses every request
 * until a secret is set.
 */
function signatureHolds(header: string | undefined, signature: { prefix?: string; encoding: "hex" | "base64" }, rawBody: Buffer, secret: string | null): boolean {
	if (secret === null || header === undefined) return false;

	const prefix = signature.prefix ?? "";
	if (!header.startsWith(prefix)) return false;
	const given = decode(header.slice(prefix.length), signature.encoding);
	if (given === null) return false;

	const expected = createHmac("sha256", secret).update(rawBody).digest();
	return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The bytes a signature's text stands for, or null for text that is not in the encoding. */
function decode(text: string, encoding: "hex" | "base64"): Buffer | null {
	if (encoding === "hex") {
		return /^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0 ? Buffer.from(text, "hex") : null;
	}
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
	const bytes = Buffer.from(text, "base64");
	return bytes.toString("base64") === text ? bytes : null;
}

/**
 * The delivery ID of the request, when the trigger names a header for it and
 * the request carries one that can be stored as a key: 1 to 255 characters.
 * Anything else means no ID, and the request is a run of its own.
 */
function deliveryIdOf(req: Request, header: string | undefined): string | undefined {
	if (header === undefined) return undefined;
	const value = req.get(header);
	if (value === undefined) return undefined;
	const parsed = IdempotencyKeySchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

// Typed for the config parse above: the schema of the node is the authority.
void WorkflowDefinitionSchema;
