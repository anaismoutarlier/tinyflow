import { Router, type Request } from "express";
import { z } from "zod";
import type { CredentialRecord, DatabaseClient, LockCredentials, VersionListEntry, WorkflowListEntry, WorkflowRecord } from "@tinyflow/database";
import { findCredentialNames, validateWorkflow, type NodeRegistry } from "@tinyflow/engine";
import {
	CreateWorkflowRequestSchema,
	EmptyRequestSchema,
	PublishRequestSchema,
	SaveDraftRequestSchema,
	StartRunRequestSchema,
	StartTestRunRequestSchema,
	UpdateWorkflowRequestSchema,
	ValidateWorkflowRequestSchema,
	VersionNumberSchema,
	WorkflowDefinitionSchema,
	type DraftConflictDetail,
	type KnownCredential,
	type SaveDraftResponse,
	type ValidateWorkflowResponse,
	type ValidationIssue,
	type VersionListResponse,
	type WorkflowDefinition,
	type VersionSummary,
	type WorkflowListResponse,
	type WorkflowMetadata,
	type WorkflowSummary,
	type WorkflowValidationError,
} from "@tinyflow/schemas";
import type { AuthenticatedRequest } from "./auth.js";
import { ApiError } from "./errors.js";
import { assertStorable, asyncHandler, parseBody, parseQuery, uuidParam } from "./http.js";
import { encodeCursor, encodeVersionCursor, pageQuery, versionPageQuery } from "./pagination.js";
import { idempotencyKeyOf, notPublished, payloadOf, sendRunStart, triggerOf, workflowArchived } from "./runStarts.js";

export interface WorkflowsRouterOptions {
	registry: NodeRegistry;
	store: DatabaseClient;
}

// `archived=true` lists the archived workflows, `archived=false` (the default) the others.
const ListWorkflowsQuerySchema = z
	.object({
		...pageQuery,
		archived: z
			.enum(["true", "false"])
			.default("false")
			.transform((text) => text === "true"),
	})
	.strict();

const ListVersionsQuerySchema = z.object({ ...versionPageQuery }).strict();

const userOf = (req: Request): string => (req as AuthenticatedRequest).userId;

/** A workflow that does not exist and one that belongs to someone else get this same answer. */
const workflowNotFound = (): ApiError => new ApiError(404, "NOT_FOUND", "Workflow not found");

/**
 * The number in `/versions/:version`, or null for text that is not one. Only
 * the spelling the API hands out counts: digits without a leading zero, within
 * the range of the column. `01` and `1.0` are not version 1.
 */
function versionNumber(text: string): number | null {
	if (!/^[1-9]\d*$/.test(text)) return null;

	const parsed = VersionNumberSchema.safeParse(Number(text));
	return parsed.success ? parsed.data : null;
}

function toMetadata(workflow: WorkflowRecord): WorkflowMetadata {
	return {
		id: workflow.id,
		name: workflow.name,
		createdAt: workflow.createdAt.toISOString(),
		updatedAt: workflow.updatedAt.toISOString(),
		archivedAt: workflow.archivedAt?.toISOString() ?? null,
		latestVersion: workflow.latestVersion,
		draftRevision: workflow.draftRevision,
		active: workflow.active,
		webhook: workflow.webhook && { createdAt: workflow.webhook.createdAt.toISOString(), rotatedAt: workflow.webhook.rotatedAt.toISOString(), hasSecret: workflow.webhook.hasSecret },
	};
}

function toSummary(workflow: WorkflowListEntry): WorkflowSummary {
	return {
		id: workflow.id,
		name: workflow.name,
		createdAt: workflow.createdAt.toISOString(),
		archivedAt: workflow.archivedAt?.toISOString() ?? null,
		latestVersion: workflow.latestVersion,
		draftUpdatedAt: workflow.draftUpdatedAt.toISOString(),
		active: workflow.active,
		lastRun: workflow.lastRun && { ...workflow.lastRun, createdAt: workflow.lastRun.createdAt.toISOString() },
	};
}

function toVersionSummary(version: VersionListEntry): VersionSummary {
	return { version: version.version, publishedAt: version.publishedAt.toISOString() };
}

/** Workflow routes (system-design §11.3). */
export function createWorkflowsRouter({ registry, store }: WorkflowsRouterOptions): Router {
	const router = Router();

	router.param("id", uuidParam);

	const known = (credentials: CredentialRecord[]): KnownCredential[] => credentials.map(({ name, allowedHosts }) => ({ name, allowedHosts }));

	/**
	 * Validates a definition against the user's credentials as well (decisions
	 * C4, F28): a credential it names must be the user's, and a URL written out
	 * must be one of that credential's hosts. The credentials are read only
	 * when the definition names one; most do not.
	 */
	const validateFor = async (userId: string, definition: WorkflowDefinition): Promise<ValidateWorkflowResponse> => {
		const credentials = findCredentialNames(definition).length > 0 ? known(await store.listCredentials(userId)) : [];
		return validateWorkflow(definition, registry, { credentials });
	};

	/**
	 * What keeps a stored draft from being published or run: the same checks,
	 * with the credentials it names locked in the transaction of the publish
	 * (decision F29), so that none of them is deleted before the version is
	 * written. Every draft was parsed when it was saved, so one that does not
	 * parse now is not the caller's mistake: the error is not caught here and
	 * becomes a 500.
	 */
	const validateStored = async (stored: unknown, lockCredentials: LockCredentials): Promise<WorkflowValidationError[]> => {
		const definition = WorkflowDefinitionSchema.parse(stored);
		const credentials = known(await lockCredentials(findCredentialNames(definition)));
		return validateWorkflow(definition, registry, { credentials }).errors;
	};

	// Validates a definition that is not saved anywhere. A body of the wrong
	// shape is a 400; structural errors are the answer, so they come with a 200.
	router.post(
		"/workflows/validate",
		asyncHandler(async (req, res) => {
			const { definition } = parseBody(ValidateWorkflowRequestSchema, req.body);
			res.json(await validateFor(userOf(req), definition));
		}),
	);

	router.get(
		"/workflows",
		asyncHandler(async (req, res) => {
			const { limit, cursor, archived } = parseQuery(ListWorkflowsQuerySchema, req.query);

			const page = await store.listWorkflows(userOf(req), { archived, limit, after: cursor });

			const body: WorkflowListResponse = { workflows: page.workflows.map(toSummary), nextCursor: page.next && encodeCursor(page.next) };
			res.json(body);
		}),
	);

	// The new workflow gets a draft at once: an empty one, or a copy of the
	// definition in the body (an import, a duplicate) under the new workflow's id.
	router.post(
		"/workflows",
		asyncHandler(async (req, res) => {
			const { name, definition } = parseBody(CreateWorkflowRequestSchema, req.body);
			assertStorable(name, ["name"]);
			// The definition is checked as it was sent: parsing drops a `__proto__` key
			// of a config without a word, and a caller should hear that it cannot be kept.
			if (definition !== undefined) assertStorable(req.body.definition, ["definition"]);

			const workflow = await store.createWorkflow(userOf(req), { name, definition });

			res.status(201).location(`/api/workflows/${workflow.id}`).json(toMetadata(workflow));
		}),
	);

	router.get(
		"/workflows/:id",
		asyncHandler(async (req, res) => {
			const workflow = await store.getWorkflow(userOf(req), req.params.id);
			if (!workflow) throw workflowNotFound();

			res.json(toMetadata(workflow));
		}),
	);

	// Renames, archives (`archived: true`) or restores (`archived: false`),
	// switches the webhook off (`active: false`) or on. An archived workflow can
	// still be renamed.
	router.patch(
		"/workflows/:id",
		asyncHandler(async (req, res) => {
			const changes = parseBody(UpdateWorkflowRequestSchema, req.body);
			if (changes.name !== undefined) assertStorable(changes.name, ["name"]);

			const workflow = await store.updateWorkflow(userOf(req), req.params.id, changes);
			if (!workflow) throw workflowNotFound();

			res.json(toMetadata(workflow));
		}),
	);

	router.get(
		"/workflows/:id/draft",
		asyncHandler(async (req, res) => {
			const draft = await store.getDraft(userOf(req), req.params.id);
			if (!draft) throw workflowNotFound();

			// The definition goes out as it is stored. It was parsed when it was saved.
			res.json({ definition: draft.definition, revision: draft.revision, updatedAt: draft.updatedAt.toISOString() });
		}),
	);

	// Saves the draft as it is: a graph that is not finished does not have to
	// pass validation. `revision` is the one the client loaded; if the draft
	// has moved on since, nothing is saved and the answer names the current one.
	router.put(
		"/workflows/:id/draft",
		asyncHandler(async (req, res) => {
			const { definition, revision } = parseBody(SaveDraftRequestSchema, req.body);
			if (definition.id.toLowerCase() !== req.params.id.toLowerCase()) {
				const issue: ValidationIssue = { path: ["definition", "id"], message: `Definition id must be the id of the workflow it is saved to (${req.params.id})` };
				throw new ApiError(400, "VALIDATION_FAILED", "Request body is not valid", [issue]);
			}
			// As sent, like on create.
			assertStorable(req.body.definition, ["definition"]);

			const result = await store.saveDraft(userOf(req), req.params.id, { definition, revision });

			switch (result.status) {
				case "saved": {
					const body: SaveDraftResponse = { revision: result.revision, updatedAt: result.updatedAt.toISOString() };
					res.json(body);
					return;
				}
				case "not_found":
					throw workflowNotFound();
				case "archived":
					throw new ApiError(409, "WORKFLOW_ARCHIVED", "Workflow is archived. Restore it to save its draft");
				case "conflict": {
					const current: DraftConflictDetail = { revision: result.currentRevision };
					throw new ApiError(409, "DRAFT_CONFLICT", "Draft has changed since the revision this save is based on", [current]);
				}
			}
		}),
	);

	// Validates the draft as it is saved, the way a publish would. It changes
	// nothing, so the draft of an archived workflow can be validated too.
	// Structural errors are the answer, as on `POST /workflows/validate`.
	router.post(
		"/workflows/:id/draft/validate",
		asyncHandler(async (req, res) => {
			parseBody(EmptyRequestSchema, req.body);

			const draft = await store.getDraft(userOf(req), req.params.id);
			if (!draft) throw workflowNotFound();

			res.json(await validateFor(userOf(req), WorkflowDefinitionSchema.parse(draft.definition)));
		}),
	);

	// Publishes the saved draft as the next version. With a `revision` in the
	// body, only if the draft is still at it. The draft stays as it is, and an
	// unchanged draft can be published again. Refusals come in this order:
	// 404, archived, stale revision, invalid draft.
	router.post(
		"/workflows/:id/publish",
		asyncHandler(async (req, res) => {
			const { revision } = parseBody(PublishRequestSchema, req.body);

			const result = await store.publishDraft<WorkflowValidationError>(userOf(req), req.params.id, {
				revision,
				validate: validateStored,
			});

			switch (result.status) {
				case "published": {
					const body: VersionSummary = toVersionSummary(result);
					res.status(201).location(`/api/workflows/${req.params.id}/versions/${result.version}`).json(body);
					return;
				}
				case "not_found":
					throw workflowNotFound();
				case "archived":
					throw new ApiError(409, "WORKFLOW_ARCHIVED", "Workflow is archived. Restore it to publish its draft");
				case "conflict": {
					const current: DraftConflictDetail = { revision: result.currentRevision };
					throw new ApiError(409, "DRAFT_CONFLICT", "Draft has changed since the revision this publish is based on", [current]);
				}
				case "invalid":
					// The same list `POST /workflows/:id/draft/validate` returns as `errors`.
					throw new ApiError(422, "WORKFLOW_INVALID", "Draft is not valid and cannot be published", result.errors);
			}
		}),
	);

	router.get(
		"/workflows/:id/versions",
		asyncHandler(async (req, res) => {
			const { limit, cursor } = parseQuery(ListVersionsQuerySchema, req.query);

			const page = await store.listVersions(userOf(req), req.params.id, { limit, after: cursor });
			if (!page) throw workflowNotFound();

			const body: VersionListResponse = {
				versions: page.versions.map(toVersionSummary),
				nextCursor: page.next === null ? null : encodeVersionCursor(page.next),
			};
			res.json(body);
		}),
	);

	router.get(
		"/workflows/:id/versions/:version",
		asyncHandler(async (req, res) => {
			const number = versionNumber(req.params.version);

			const version = number === null ? null : await store.getVersion(userOf(req), req.params.id, number);
			if (!version) {
				// Only the owner of the workflow is told that it is the version that is missing.
				const workflow = await store.getWorkflow(userOf(req), req.params.id);
				throw workflow ? new ApiError(404, "NOT_FOUND", "Version not found") : workflowNotFound();
			}

			// The definition goes out as it is stored, like a draft.
			res.json({ ...toVersionSummary(version), definition: version.definition });
		}),
	);

	// Starts a run of the latest published version, or of the one named in the
	// body (system-design §11.4). The request is checked before anything is
	// looked up. Then come, in this order: 404, a repeated idempotency key
	// (answered with the run it started), archived, never published, the named
	// version, a version that does not start with a manual trigger.
	router.post(
		"/workflows/:id/runs",
		asyncHandler(async (req, res) => {
			const { version } = parseBody(StartRunRequestSchema, req.body);
			const payload = payloadOf(req);
			const idempotencyKey = idempotencyKeyOf(req);

			const result = await store.startRun(userOf(req), req.params.id, {
				version,
				payload,
				idempotencyKey,
				findTrigger: (stored) => {
					const trigger = triggerOf(stored);
					return trigger.kind === "manualTrigger" ? trigger.id : null;
				},
			});

			switch (result.status) {
				case "started":
				case "repeated":
					sendRunStart(res, result);
					return;
				case "not_found":
					throw workflowNotFound();
				case "archived":
					throw workflowArchived();
				case "not_published":
					throw notPublished();
				case "version_not_found":
					throw new ApiError(404, "NOT_FOUND", "Version not found");
				case "trigger_refused":
					throw new ApiError(409, "TRIGGER_NOT_MANUAL", "This version does not start with a manual trigger and cannot be started by hand");
			}
		}),
	);

	// Starts a test run: a run of a copy of the saved draft, taken now, so that
	// a later save does not change what the run executes. Nothing is published.
	// With a `revision` in the body, only if the draft is still at it. After
	// the request, the 404 and a repeated idempotency key, refusals come in the
	// order of a publish: archived, stale revision, invalid draft.
	router.post(
		"/workflows/:id/draft/runs",
		asyncHandler(async (req, res) => {
			const { revision } = parseBody(StartTestRunRequestSchema, req.body);
			const payload = payloadOf(req);
			const idempotencyKey = idempotencyKeyOf(req);

			const result = await store.createTestRun<WorkflowValidationError>(userOf(req), req.params.id, {
				revision,
				payload,
				idempotencyKey,
				validate: validateStored,
				findTrigger: (stored) => triggerOf(stored).id,
			});

			switch (result.status) {
				case "started":
				case "repeated":
					sendRunStart(res, result);
					return;
				case "not_found":
					throw workflowNotFound();
				case "archived":
					throw workflowArchived();
				case "conflict": {
					const current: DraftConflictDetail = { revision: result.currentRevision };
					throw new ApiError(409, "DRAFT_CONFLICT", "Draft has changed since the revision this test run is based on", [current]);
				}
				case "invalid":
					// The same list `POST /workflows/:id/draft/validate` returns as `errors`.
					throw new ApiError(422, "WORKFLOW_INVALID", "Draft is not valid and cannot be run", result.errors);
			}
		}),
	);

	return router;
}
