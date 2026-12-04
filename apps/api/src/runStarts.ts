import type { Request, Response } from "express";
import type { StartedRun } from "@tinyflow/database";
import { LIMITS, findTriggerNodes, jsonByteLength } from "@tinyflow/engine";
import { IdempotencyKeySchema, WorkflowDefinitionSchema, type RunStartResponse, type ValidationIssue, type WorkflowNode } from "@tinyflow/schemas";
import { ApiError } from "./errors.js";
import { assertStorable } from "./http.js";

// What the three routes that start a run share (system-design §11.4): a manual
// start and a test run in workflows.ts, a rerun in runs.ts.

/**
 * Largest trigger payload a start accepts, as UTF-8 JSON. The payload becomes
 * the output of the trigger node, and that is the limit of a node's output: a
 * larger one would be accepted here and fail in the worker.
 */
export const MAX_PAYLOAD_BYTES = LIMITS.nodeOutputBytes;

/**
 * The `payload` of a start's body, or undefined for none: a missing one and
 * `null` both mean that the run has no payload.
 *
 * Call it after the body was parsed. The payload is read as it was sent, like
 * a definition on a save: one that PostgreSQL cannot store is a 400, one that
 * can be stored and is too large a 413.
 */
export function payloadOf(req: Request): unknown {
	const payload: unknown = req.body.payload;
	if (payload === undefined || payload === null) return undefined;

	assertStorable(payload, ["payload"]);
	if (jsonByteLength(payload) > MAX_PAYLOAD_BYTES) {
		throw new ApiError(413, "PAYLOAD_TOO_LARGE", `Payload is larger than ${MAX_PAYLOAD_BYTES} bytes`);
	}
	return payload;
}

/** The `Idempotency-Key` header of a start, or undefined when the request has none. A key has 1 to 255 characters. */
export function idempotencyKeyOf(req: Request): string | undefined {
	const header = req.get("Idempotency-Key");
	if (header === undefined) return undefined;

	const parsed = IdempotencyKeySchema.safeParse(header);
	if (!parsed.success) {
		const issue: ValidationIssue = { path: ["Idempotency-Key"], message: parsed.error.issues[0].message };
		throw new ApiError(400, "VALIDATION_FAILED", "Idempotency-Key header is not valid", [issue]);
	}
	return parsed.data;
}

/**
 * The node a run of this stored definition starts at.
 *
 * Every version was validated when it was published, and a draft is validated
 * before this is called. A definition that does not parse, or that does not
 * have exactly one trigger node, is therefore not the caller's mistake: the
 * error is not an ApiError and becomes a 500.
 */
export function triggerOf(stored: unknown): WorkflowNode {
	const triggers = findTriggerNodes(WorkflowDefinitionSchema.parse(stored));
	if (triggers.length !== 1) {
		throw new Error(`A stored definition has ${triggers.length} trigger nodes: a run needs exactly one`);
	}
	return triggers[0];
}

/**
 * Answers a start: 202 for a run that was created, 200 for the run an
 * idempotency key started before. Both have the same body. There is no
 * `Location` header: the id of the run is in the body.
 */
export function sendRunStart(res: Response, result: { status: "started" | "repeated"; run: StartedRun }): void {
	const body: RunStartResponse = { runId: result.run.id, status: result.run.status, mode: result.run.mode };
	res.status(result.status === "started" ? 202 : 200).json(body);
}

/** A workflow that is archived starts no run, whichever way the start was asked for. */
export const workflowArchived = (): ApiError => new ApiError(409, "WORKFLOW_ARCHIVED", "Workflow is archived. Restore it to start a run");

export const notPublished = (): ApiError => new ApiError(409, "NOT_PUBLISHED", "Workflow has no published version. Publish its draft to run it");
