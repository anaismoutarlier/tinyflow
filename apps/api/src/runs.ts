import { Router, type Request, type RequestParamHandler } from "express";
import { z } from "zod";
import type { DatabaseClient, RunDetail, RunRecord, StepDetail, StepLogRecord, StepRecord } from "@tinyflow/database";
import {
	EmptyRequestSchema,
	LogLevelSchema,
	RerunRequestSchema,
	RunModeSchema,
	RunStatusSchema,
	type RunListResponse,
	type RunResponse,
	type RunSummary,
	type StepListResponse,
	type StepLog,
	type StepLogListResponse,
	type StepResponse,
	type StepSummary,
} from "@tinyflow/schemas";
import type { AuthenticatedRequest } from "./auth.js";
import { ApiError } from "./errors.js";
import { asyncHandler, parseBody, parseQuery } from "./http.js";
import { encodeCursor, encodeLogCursor, logPageQuery, pageQuery } from "./pagination.js";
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

const stepNotFound = (): ApiError => new ApiError(404, "NOT_FOUND", "Step not found");

const TimeSchema = z.string().datetime({ offset: true });

/**
 * A moment in a query string: ISO 8601 with `Z` or an offset. A date without
 * a time, or a time without a zone, is refused: which moment it names depends
 * on where it is read.
 */
const timeQuery = z
	.string()
	.transform((text, ctx) => {
		const time = new Date(TimeSchema.safeParse(text).success ? text : NaN);
		if (Number.isNaN(time.getTime())) {
			// A `+` in a query string is read as a space, which is the usual way to get here with a time that looks right.
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Must be a time with Z or an offset, such as 2026-03-01T10:00:00Z (in a URL, + is written %2B)" });
			return z.NEVER;
		}
		return time;
	})
	.optional();

// Every filter narrows the list. `createdAfter` includes the moment it names, `createdBefore` does not.
const ListRunsQuerySchema = z
	.object({
		...pageQuery,
		workflowId: UuidSchema.optional(),
		status: RunStatusSchema.optional(),
		mode: RunModeSchema.optional(),
		createdAfter: timeQuery,
		createdBefore: timeQuery,
	})
	.strict();

function toRunSummary(run: RunRecord): RunSummary {
	return {
		id: run.id,
		workflowId: run.workflowId,
		workflowName: run.workflowName,
		version: run.version,
		mode: run.mode,
		status: run.status,
		rerunOfRunId: run.rerunOfRunId,
		createdAt: run.createdAt.toISOString(),
		startedAt: run.startedAt?.toISOString() ?? null,
		finishedAt: run.finishedAt?.toISOString() ?? null,
		cancellationRequestedAt: run.cancellationRequestedAt?.toISOString() ?? null,
	};
}

function toRunResponse(run: RunDetail): RunResponse {
	return { ...toRunSummary(run), payload: run.payload, outputs: run.outputs, failedStep: run.failedStep };
}

function toStepSummary(step: StepRecord): StepSummary {
	return {
		id: step.id,
		nodeId: step.nodeId,
		nodeName: step.nodeName,
		nodeKind: step.nodeKind,
		status: step.status,
		createdAt: step.createdAt.toISOString(),
		startedAt: step.startedAt?.toISOString() ?? null,
		finishedAt: step.finishedAt?.toISOString() ?? null,
		resumeAt: step.resumeAt?.toISOString() ?? null,
		attempts: step.attempts.map((attempt) => ({
			attemptNo: attempt.attemptNo,
			status: attempt.status,
			startedAt: attempt.startedAt.toISOString(),
			finishedAt: attempt.finishedAt?.toISOString() ?? null,
			errorCode: attempt.errorCode,
			errorCategory: attempt.errorCategory,
			error: attempt.error,
			retryAt: attempt.retryAt?.toISOString() ?? null,
		})),
	};
}

function toStepResponse(step: StepDetail): StepResponse {
	return { ...toStepSummary(step), input: step.input, output: step.output };
}

const ListRunLogsQuerySchema = z
	.object({
		...logPageQuery,
		stepId: UuidSchema.optional(),
		level: LogLevelSchema.optional(),
	})
	.strict();

function toStepLog(log: StepLogRecord): StepLog {
	return {
		id: log.id,
		stepId: log.stepId,
		attemptNo: log.attemptNo,
		source: log.source,
		level: log.level,
		message: log.message,
		data: log.data,
		createdAt: log.createdAt.toISOString(),
	};
}

/** Run routes (system-design §11.4). The two that start a run of a workflow are in workflows.ts. */
export function createRunsRouter({ store }: RunsRouterOptions): Router {
	const router = Router();

	router.param("runId", runIdParam);

	// The user's runs across all their workflows, archived ones included,
	// newest first. A `workflowId` the user has no workflow for matches no run:
	// it is a filter, and the answer is an empty page, not a 404.
	router.get(
		"/runs",
		asyncHandler(async (req, res) => {
			const { limit, cursor, ...filters } = parseQuery(ListRunsQuerySchema, req.query);

			const page = await store.listRuns(userOf(req), { ...filters, limit, after: cursor });

			const body: RunListResponse = { runs: page.runs.map(toRunSummary), nextCursor: page.next && encodeCursor(page.next) };
			res.json(body);
		}),
	);

	// The run with what it was started with, the outputs of its End nodes so
	// far, and, once it has failed, the step whose failure ended it.
	router.get(
		"/runs/:runId",
		asyncHandler(async (req, res) => {
			const run = await store.getRun(userOf(req), req.params.runId);
			if (!run) throw runNotFound();

			res.json(toRunResponse(run));
		}),
	);

	// All the steps of the run in the order they were created, each with its
	// attempts. Unlike the other collections this one is not paged, so it takes
	// no parameter: a run has at most one step per node of its definition.
	router.get(
		"/runs/:runId/steps",
		asyncHandler(async (req, res) => {
			parseQuery(EmptyRequestSchema, req.query);

			const steps = await store.listSteps(userOf(req), req.params.runId);
			if (!steps) throw runNotFound();

			const body: StepListResponse = { steps: steps.map(toStepSummary) };
			res.json(body);
		}),
	);

	// One step with its input and output.
	router.get(
		"/runs/:runId/steps/:stepId",
		asyncHandler(async (req, res) => {
			const { runId, stepId } = req.params;

			// An id that is not a UUID names no step, and does not reach a query.
			const step = UuidSchema.safeParse(stepId).success ? await store.getStep(userOf(req), runId, stepId) : null;
			if (!step) {
				// Only the owner of the run is told that it is the step that is missing.
				const run = await store.getRun(userOf(req), runId);
				throw run ? new ApiError(404, "NOT_FOUND", "Step not found") : runNotFound();
			}

			res.json(toStepResponse(step));
		}),
	);

	// The log of the run, oldest record first: what the nodes of its steps
	// logged, and what the worker decided about each attempt (decision F22).
	// `stepId` keeps the records of one step, `level` those of that level and
	// above. A `stepId` the run has no step for matches no record: it is a
	// filter, and the answer is an empty page, not a 404. A run that is still
	// executing adds records at the end; the last page has no cursor, and the
	// cursor of the page before it reads on from there.
	router.get(
		"/runs/:runId/logs",
		asyncHandler(async (req, res) => {
			const { limit, cursor, ...filters } = parseQuery(ListRunLogsQuerySchema, req.query);

			const page = await store.listRunLogs(userOf(req), req.params.runId, { ...filters, limit, after: cursor });
			if (!page) throw runNotFound();

			const body: StepLogListResponse = { logs: page.logs.map(toStepLog), nextCursor: page.next && encodeLogCursor(page.next) };
			res.json(body);
		}),
	);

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

	// Reopens a failed run at a step that failed for good (decisions F3, F34):
	// the step runs again in the same trace, with the same idempotency key, and
	// the steps the failure had closed run again too. Answers 202 with the run,
	// running again. After the request and the 404s: 409 RUN_NOT_FAILED (a
	// canceled run is not reopened), 409 STEP_NOT_FAILED.
	router.post(
		"/runs/:runId/steps/:stepId/retry",
		asyncHandler(async (req, res) => {
			parseBody(EmptyRequestSchema, req.body);
			if (!UuidSchema.safeParse(req.params.stepId).success) throw stepNotFound();

			const result = await store.retryStep(userOf(req), req.params.runId, req.params.stepId);

			switch (result.status) {
				case "retried":
					res.status(202).json(toRunSummary(result.run));
					return;
				case "not_found":
					throw runNotFound();
				case "step_not_found":
					throw stepNotFound();
				case "run_not_failed":
					throw new ApiError(409, "RUN_NOT_FAILED", `Run is ${result.runStatus}. Only a run that failed can be reopened at a step`);
				case "step_not_failed":
					throw new ApiError(409, "STEP_NOT_FAILED", `Step is ${result.stepStatus}. Only a step that failed for good can be retried`);
			}
		}),
	);

	// Asks for the run to be canceled, and answers with the run as the list
	// shows it. 200: it is canceled, by this request or already. 202: a step is
	// still executing; it is not interrupted, and the run is canceled once it
	// has ended. The request can be repeated as it is, so no `Idempotency-Key`
	// is read. A run of an archived workflow can be canceled. After the request
	// and the 404, the one refusal is a run that has succeeded or failed.
	router.post(
		"/runs/:runId/cancel",
		asyncHandler(async (req, res) => {
			parseBody(EmptyRequestSchema, req.body);

			const result = await store.cancelRun(userOf(req), req.params.runId);

			switch (result.status) {
				case "accepted":
					res.status(result.run.status === "canceled" ? 200 : 202).json(toRunSummary(result.run));
					return;
				case "not_found":
					throw runNotFound();
				case "finished":
					throw new ApiError(409, "RUN_FINISHED", `Run has already ${result.runStatus} and cannot be canceled`);
			}
		}),
	);

	return router;
}
