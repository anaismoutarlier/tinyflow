import { z } from "zod";
import { NodeCategorySchema, NodeKindSchema, RunStatusSchema, WorkflowDefinitionSchema } from "./workflow.js";

// Request and response bodies of the HTTP API (system-design §11). They live
// here rather than in apps/api so that the web app can parse the same shapes.
// Request schemas are strict: a key the route does not know is refused, not ignored.

// --- Errors ---

// What a client branches on. The list grows with the routes.
export const ApiErrorCodeSchema = z.enum([
	"MALFORMED_JSON", // 400: the body is not JSON
	"VALIDATION_FAILED", // 400: the request does not have the expected shape
	"UNAUTHENTICATED", // 401: no session
	"INVALID_CREDENTIALS", // 401: login refused
	"NOT_FOUND", // 404: unknown route or resource, or a resource of another user
	"DRAFT_CONFLICT", // 409: the draft was saved by someone else since the revision the request names
	"WORKFLOW_ARCHIVED", // 409: the workflow is archived and takes no saves, publishes, or runs
	"NOT_PUBLISHED", // 409: the workflow has no published version to run
	"TRIGGER_NOT_MANUAL", // 409: the version does not start with a manual trigger, so it cannot be started by hand
	"RUN_NOT_FINISHED", // 409: the run is still in progress and cannot be rerun yet
	"PAYLOAD_TOO_LARGE", // 413: the request body, or the trigger payload in it
	"UNSUPPORTED_MEDIA_TYPE", // 415: a body that is not application/json
	"WORKFLOW_INVALID", // 422: the draft has structural errors and cannot be published or run
	"INTERNAL_ERROR", // 500
]);

export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const ApiErrorResponseSchema = z.object({
	// For people. The wording may change; `code` does not.
	error: z.string(),
	code: ApiErrorCodeSchema,
	details: z.array(z.unknown()).optional(),
});

export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

// One entry of `details` in a 400 VALIDATION_FAILED: where in the body, and what is wrong there.
export const ValidationIssueSchema = z.object({
	path: z.array(z.union([z.string(), z.number()])),
	message: z.string(),
});

export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;

// --- Workflows and drafts ---

// Trimmed, then 1 to 255 characters (the column is VARCHAR(255)). Names need not be unique.
export const WorkflowNameSchema = z.string().trim().min(1, "Name must not be empty").max(255, "Name must be at most 255 characters");

// `workflow_drafts.revision` and `workflow_versions.version` are INTEGER columns; a larger number would be an error in the query.
const MAX_INTEGER = 2_147_483_647;

export const DraftRevisionSchema = z.number().int().min(1).max(MAX_INTEGER);

// Without a definition the workflow starts with an empty draft. With one, the
// server stores a copy under the new workflow's ID: `definition.id` must be a
// UUID, and its value is not used.
export const CreateWorkflowRequestSchema = z.object({ name: WorkflowNameSchema, definition: WorkflowDefinitionSchema.optional() }).strict();

export type CreateWorkflowRequest = z.infer<typeof CreateWorkflowRequestSchema>;

export const UpdateWorkflowRequestSchema = z
	.object({ name: WorkflowNameSchema.optional(), archived: z.boolean().optional() })
	.strict()
	.refine((body) => body.name !== undefined || body.archived !== undefined, "Nothing to change: send name, archived, or both");

export type UpdateWorkflowRequest = z.infer<typeof UpdateWorkflowRequestSchema>;

// `revision` is the revision the client loaded and edited. The save is refused if the draft has moved on.
export const SaveDraftRequestSchema = z.object({ definition: WorkflowDefinitionSchema, revision: DraftRevisionSchema }).strict();

export type SaveDraftRequest = z.infer<typeof SaveDraftRequestSchema>;

// A test run executes a snapshot of the draft; every other run executes a published version.
export const RunModeSchema = z.enum(["published", "test"]);

export type RunMode = z.infer<typeof RunModeSchema>;

const TimestampSchema = z.string().datetime();

// What `GET /api/workflows/:id` answers, and what create and update return.
// The definition is not part of it: it can be large and is read through the draft.
export const WorkflowMetadataSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	createdAt: TimestampSchema,
	// Last change of the name or the archive state. A draft save does not count; see `updatedAt` of the draft.
	updatedAt: TimestampSchema,
	archivedAt: TimestampSchema.nullable(),
	// Number of the latest published version; null for a workflow that was never published.
	latestVersion: z.number().int().positive().nullable(),
	draftRevision: DraftRevisionSchema,
});

export type WorkflowMetadata = z.infer<typeof WorkflowMetadataSchema>;

// One entry of the workflow list.
export const WorkflowSummarySchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	createdAt: TimestampSchema,
	archivedAt: TimestampSchema.nullable(),
	latestVersion: z.number().int().positive().nullable(),
	draftUpdatedAt: TimestampSchema,
	// The run created last, test runs included; null for a workflow that never ran.
	lastRun: z
		.object({
			id: z.string().uuid(),
			status: RunStatusSchema,
			mode: RunModeSchema,
			createdAt: TimestampSchema,
		})
		.nullable(),
});

export type WorkflowSummary = z.infer<typeof WorkflowSummarySchema>;

// Newest first. `nextCursor` goes into `?cursor=` to read the following page; null on the last one.
export const WorkflowListResponseSchema = z.object({
	workflows: z.array(WorkflowSummarySchema),
	nextCursor: z.string().nullable(),
});

export type WorkflowListResponse = z.infer<typeof WorkflowListResponseSchema>;

export const DraftResponseSchema = z.object({
	definition: WorkflowDefinitionSchema,
	revision: DraftRevisionSchema,
	updatedAt: TimestampSchema,
});

export type DraftResponse = z.infer<typeof DraftResponseSchema>;

// The revision the draft has now: the one to send with the next save.
export const SaveDraftResponseSchema = z.object({
	revision: DraftRevisionSchema,
	updatedAt: TimestampSchema,
});

export type SaveDraftResponse = z.infer<typeof SaveDraftResponseSchema>;

// The only entry of `details` in a 409 DRAFT_CONFLICT: the revision the draft has now.
export const DraftConflictDetailSchema = z.object({ revision: DraftRevisionSchema });

export type DraftConflictDetail = z.infer<typeof DraftConflictDetailSchema>;

// --- Publishing and versions ---

// Versions are numbered from 1 per workflow. 0 is the draft.
export const VersionNumberSchema = z.number().int().min(1).max(MAX_INTEGER);

// The body of a POST that needs nothing from the caller. No body at all arrives as this too.
export const EmptyRequestSchema = z.object({}).strict();

// What is published is the saved draft. With a `revision`, only if the draft is
// still at it: the caller publishes what it has seen. Without one, the draft as it is.
export const PublishRequestSchema = z.object({ revision: DraftRevisionSchema.optional() }).strict();

export type PublishRequest = z.infer<typeof PublishRequestSchema>;

// A published version without its definition: one entry of the version list, and what a publish answers.
export const VersionSummarySchema = z.object({
	version: VersionNumberSchema,
	publishedAt: TimestampSchema,
});

export type VersionSummary = z.infer<typeof VersionSummarySchema>;

// Newest first. `nextCursor` goes into `?cursor=` to read the following page; null on the last one.
export const VersionListResponseSchema = z.object({
	versions: z.array(VersionSummarySchema),
	nextCursor: z.string().nullable(),
});

export type VersionListResponse = z.infer<typeof VersionListResponseSchema>;

// The definition is the draft as it was when it was published, with `version` set to the version's number.
export const VersionResponseSchema = VersionSummarySchema.extend({ definition: WorkflowDefinitionSchema });

export type VersionResponse = z.infer<typeof VersionResponseSchema>;

// --- Starting runs ---

// `payload` is what the trigger node receives: any JSON value, and `null` or
// no payload at all for none. It is typed as unknown on purpose. Parsed as a
// record it would lose a `__proto__` key without a word; the route checks it
// as it was sent and refuses such a key.

// Runs a published version: the latest one, or the one named.
export const StartRunRequestSchema = z.object({ payload: z.unknown(), version: VersionNumberSchema.optional() }).strict();

export type StartRunRequest = z.infer<typeof StartRunRequestSchema>;

// Runs the saved draft. With a `revision`, only if the draft is still at it, as for a publish.
export const StartTestRunRequestSchema = z.object({ payload: z.unknown(), revision: DraftRevisionSchema.optional() }).strict();

export type StartTestRunRequest = z.infer<typeof StartTestRunRequestSchema>;

// `same` repeats the run on what it executed: its version, or for a test run
// its snapshot of the draft. `latest` runs the latest published version.
export const RerunRequestSchema = z.object({ version: z.enum(["same", "latest"]).default("same") }).strict();

export type RerunRequest = z.infer<typeof RerunRequestSchema>;

// The `Idempotency-Key` header of a start. The column that holds it is VARCHAR(255).
export const IdempotencyKeySchema = z.string().min(1, "Key must not be empty").max(255, "Key must be at most 255 characters");

// What a start answers. A new run is `queued`. A start that repeats an
// `Idempotency-Key` gets the run the key started, in the status it has by now.
export const RunStartResponseSchema = z.object({
	runId: z.string().uuid(),
	status: RunStatusSchema,
	mode: RunModeSchema,
});

export type RunStartResponse = z.infer<typeof RunStartResponseSchema>;

// --- Workflow validation ---

export const ValidateWorkflowRequestSchema = z.object({ definition: WorkflowDefinitionSchema }).strict();

export type ValidateWorkflowRequest = z.infer<typeof ValidateWorkflowRequestSchema>;

// A structural problem found by the graph validator. `code` is one of the
// validator's codes (NO_TRIGGER, CYCLE_DETECTED, ...), not an ApiErrorCode.
export const WorkflowValidationErrorSchema = z.object({
	code: z.string(),
	message: z.string(),
	nodeId: z.string().optional(),
	edgeId: z.string().optional(),
});

export type WorkflowValidationError = z.infer<typeof WorkflowValidationErrorSchema>;

export const ValidateWorkflowResponseSchema = z.object({
	valid: z.boolean(),
	errors: z.array(WorkflowValidationErrorSchema),
});

export type ValidateWorkflowResponse = z.infer<typeof ValidateWorkflowResponseSchema>;

// --- Node catalog ---

export const NodeTypeSchema = z.object({
	kind: NodeKindSchema,
	category: NodeCategorySchema,
	ports: z.object({
		inputs: z.array(z.string()),
		outputs: z.array(z.string()),
	}),
	// JSON Schema generated from the node's config schema. A hint for building
	// forms: rules it cannot express are only enforced by the validator.
	configSchema: z.record(z.unknown()),
});

export type NodeType = z.infer<typeof NodeTypeSchema>;

export const NodeTypesResponseSchema = z.object({ nodeTypes: z.array(NodeTypeSchema) });

export type NodeTypesResponse = z.infer<typeof NodeTypesResponseSchema>;
