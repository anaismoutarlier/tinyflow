import { Router, type Request, type RequestParamHandler } from "express";
import { z } from "zod";
import type { DatabaseClient } from "@tinyflow/database";
import { RerunRequestSchema } from "@tinyflow/schemas";
import type { AuthenticatedRequest } from "./auth.js";
import { ApiError } from "./errors.js";
import { asyncHandler, parseBody } from "./http.js";
import { idempotencyKeyOf, notPublished, sendRunStart, triggerOf, workflowArchived } from "./runStarts.js";

export interface RunsRouterOptions {
	store: DatabaseClient;
}

const UuidSchema = z.string().uuid();

const userOf = (req: Request): string => (req as AuthenticatedRequest).userId;

/** A run that does not exist and one of someone else's workflow get this same answer. */
const runNotFound = (): ApiError => new ApiError(404, "NOT_FOUND", "Run not found");

/** An id that is not a UUID is answered like a run that does not exist, before it reaches a query. */
const runIdParam: RequestParamHandler = (req, res, next, value) => {
	next(UuidSchema.safeParse(value).success ? undefined : runNotFound());
};

/** Run routes (system-design §11.4). The two that start a run of a workflow are in workflows.ts. */
export function createRunsRouter({ store }: RunsRouterOptions): Router {
	const router = Router();

	router.param("runId", runIdParam);

	// Starts a new run with the payload of a finished one: of what that run
	// executed (`version: "same"`, the default), or of the latest published
	// version (`"latest"`). The rerun of a test run is a test run of the same
	// copy of the draft, unless `latest` is asked for. After the request, the
	// 404 and a repeated idempotency key, refusals come in this order:
	// archived, not finished, never published.
	router.post(
		"/runs/:runId/rerun",
		asyncHandler(async (req, res) => {
			const { version } = parseBody(RerunRequestSchema, req.body);
			const idempotencyKey = idempotencyKeyOf(req);

			const result = await store.rerunRun(userOf(req), req.params.runId, {
				version,
				idempotencyKey,
				// Whatever kind of trigger started the run: a rerun starts at the same node by hand.
				findTrigger: (stored) => triggerOf(stored).id,
			});

			switch (result.status) {
				case "started":
				case "repeated":
					sendRunStart(res, result);
					return;
				case "not_found":
					throw runNotFound();
				case "archived":
					throw workflowArchived();
				case "not_finished":
					throw new ApiError(409, "RUN_NOT_FINISHED", "Run is not finished. Only a run that succeeded, failed, or was canceled can be rerun");
				case "not_published":
					throw notPublished();
			}
		}),
	);

	return router;
}
