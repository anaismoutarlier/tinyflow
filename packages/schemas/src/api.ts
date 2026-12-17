import { z } from "zod";
import {
	ErrorCategorySchema,
	LogLevelSchema,
	NodeCategorySchema,
	NodeKindSchema,
	RetryPolicySchema,
	RunStatusSchema,
	StepStatusSchema,
	WorkflowDefinitionSchema,
	identifierNameSchema,
} from "./workflow.js";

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
	"INVALID_SIGNATURE", // 401: a webhook request whose signature is missing or wrong, or whose workflow requires one and has no secret (decision F32)
	"NOT_FOUND", // 404: unknown route or resource, or a resource of another user
	"DRAFT_CONFLICT", // 409: the draft was saved by someone else since the revision the request names
	"WORKFLOW_ARCHIVED", // 409: the workflow is archived and takes no saves, publishes, or runs
	"NOT_PUBLISHED", // 409: the workflow has no published version to run
	"TRIGGER_NOT_MANUAL", // 409: the version does not start with a manual trigger, so it cannot be started by hand
	"TRIGGER_NOT_WEBHOOK", // 409: the latest version does not start with a webhook trigger, so a webhook request cannot start it (decision F33)
	"WORKFLOW_INACTIVE", // 409: the workflow is switched off: it takes no webhook starts (decision F33)
	"WEBHOOK_NOT_CREATED", // 409: a signing secret needs a webhook, and the workflow has no token yet (decision F32)
	"RUN_NOT_FINISHED", // 409: the run is still in progress and cannot be rerun yet
	"RUN_FINISHED", // 409: the run has succeeded or failed and can no longer be canceled
	"RUN_NOT_FAILED", // 409: only a run that failed is reopened by a retry of a step (decision F34)
	"STEP_NOT_FAILED", // 409: only a step that failed for good is retried
	"CREDENTIAL_NAME_TAKEN", // 409: the user has a credential of that name already
	"CREDENTIAL_IN_USE", // 409: the latest published version of a workflow that is not archived refers to the credential (decision C11)
	"PAYLOAD_TOO_LARGE", // 413: the request body, or the trigger payload in it
	"UNSUPPORTED_MEDIA_TYPE", // 415: a body that is not application/json
	"WORKFLOW_INVALID", // 422: the draft has structural errors and cannot be published or run
	"RATE_LIMITED", // 429: too many failed logins from this address, or too many webhook starts of a workflow (decision F10); the Retry-After header says when to try again
	"INTERNAL_ERROR", // 500
	"CREDENTIALS_NOT_CONFIGURED", // 503: the installation has no key to seal a credential with (CREDENTIALS_PUBLIC_KEY)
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

// `active` (decision F33): false switches the workflow's webhook off; nothing else changes.
export const UpdateWorkflowRequestSchema = z
	.object({ name: WorkflowNameSchema.optional(), archived: z.boolean().optional(), active: z.boolean().optional() })
	.strict()
	.refine((body) => body.name !== undefined || body.archived !== undefined || body.active !== undefined, "Nothing to change: send name, archived, active, or some of them");

export type UpdateWorkflowRequest = z.infer<typeof UpdateWorkflowRequestSchema>;

// `revision` is the revision the client loaded and edited. The save is refused if the draft has moved on.
export const SaveDraftRequestSchema = z.object({ definition: WorkflowDefinitionSchema, revision: DraftRevisionSchema }).strict();

export type SaveDraftRequest = z.infer<typeof SaveDraftRequestSchema>;

// A test run executes a snapshot of the draft; every other run executes a published version.
export const RunModeSchema = z.enum(["published", "test"]);

// How a run began (decision F33): by hand, as a test run of the draft, as a rerun, or by a webhook request.
export const TriggerSourceSchema = z.enum(["manual", "test", "rerun", "webhook"]);

export type TriggerSource = z.infer<typeof TriggerSourceSchema>;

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
	// False switches the workflow's webhook off (decision F33). Nothing else is switched off with it.
	active: z.boolean(),
	// The webhook of the workflow, without its token and its secret (decisions F31, F32): null until a token was made.
	webhook: z
		.object({
			createdAt: TimestampSchema,
			// The last time the token was made anew; the time it was made for a token that never was.
			rotatedAt: TimestampSchema,
			hasSecret: z.boolean(),
		})
		.nullable(),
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
	active: z.boolean(),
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

// --- Reading runs ---

// A run without what it was given and what it produced: one entry of the run list.
export const RunSummarySchema = z.object({
	id: z.string().uuid(),
	workflowId: z.string().uuid(),
	// The name the workflow has now.
	workflowName: z.string(),
	// Number of the published version the run executes; null for a test run, which executes a copy of the draft.
	version: VersionNumberSchema.nullable(),
	mode: RunModeSchema,
	status: RunStatusSchema,
	// The run this one repeats; null for a run that is not a rerun.
	rerunOfRunId: z.string().uuid().nullable(),
	createdAt: TimestampSchema,
	// When a worker began the first step; null for a run that is still queued.
	startedAt: TimestampSchema.nullable(),
	// When the run succeeded, failed, or was canceled; null until then.
	finishedAt: TimestampSchema.nullable(),
	// When a cancel was first asked for; null for a run nobody asked to cancel. A run that has this
	// time and is not `canceled` yet is waiting for the step that was executing to end.
	cancellationRequestedAt: TimestampSchema.nullable(),
});

export type RunSummary = z.infer<typeof RunSummarySchema>;

// Newest first. `nextCursor` goes into `?cursor=` to read the following page; null on the last one.
export const RunListResponseSchema = z.object({
	runs: z.array(RunSummarySchema),
	nextCursor: z.string().nullable(),
});

export type RunListResponse = z.infer<typeof RunListResponseSchema>;

// What one End node ended its branch with.
export const RunOutputSchema = z.object({
	nodeId: z.string(),
	// Null for a node without a name.
	nodeName: z.string().nullable(),
	output: z.unknown(),
});

export type RunOutput = z.infer<typeof RunOutputSchema>;

// The step whose failure ended the run, with the error of its last attempt.
// `nodeName` is null for a node without a name. `nodeKind` is text and not one
// of the known kinds, and both are null for a node that cannot be found in the
// stored definition: a run can always be read, whatever was stored for it.
export const FailedStepSchema = z.object({
	id: z.string().uuid(),
	nodeId: z.string(),
	nodeName: z.string().nullable(),
	nodeKind: z.string().nullable(),
	errorCode: z.string().nullable(),
	error: z.string().nullable(),
});

export type FailedStep = z.infer<typeof FailedStepSchema>;

export const RunResponseSchema = RunSummarySchema.extend({
	// What the run was started with; null for a run without a payload.
	payload: z.unknown(),
	// One entry per End step that succeeded, in the order the steps were created. A run
	// that is still running has the ones so far, and a failed run keeps the ones it has.
	outputs: z.array(RunOutputSchema),
	// Null unless the run is `failed`.
	failedStep: FailedStepSchema.nullable(),
});

export type RunResponse = z.infer<typeof RunResponseSchema>;

// One execution of a step, as a run's steps show it. A step that is retried has several.
export const StepAttemptSummarySchema = z.object({
	attemptNo: z.number().int().min(1),
	status: z.enum(["pending", "running", "succeeded", "failed_retryable", "failed_terminal"]),
	startedAt: TimestampSchema,
	// Null while the attempt is running.
	finishedAt: TimestampSchema.nullable(),
	// All three null unless the attempt failed.
	errorCode: z.string().nullable(),
	error: z.string().nullable(),
	errorCategory: ErrorCategorySchema.nullable(),
	// When the step is tried again, on the database's clock. Null for an attempt that was not followed by a wait.
	retryAt: TimestampSchema.nullable(),
});

export type StepAttemptSummary = z.infer<typeof StepAttemptSummarySchema>;

// A step without its input and output: one entry of a run's steps.
export const StepSummarySchema = z.object({
	id: z.string().uuid(),
	nodeId: z.string(),
	// As for the failed step of a run: null for a node without a name, or one that cannot be found.
	nodeName: z.string().nullable(),
	nodeKind: z.string().nullable(),
	status: StepStatusSchema,
	createdAt: TimestampSchema,
	// Start of the first attempt; null for a step that never ran (still pending, or skipped).
	startedAt: TimestampSchema.nullable(),
	// When the step succeeded, was skipped, or failed for good; null until then.
	finishedAt: TimestampSchema.nullable(),
	// When the step continues, or was to continue, after its wait, on the database's clock. Null for a step that never waited.
	resumeAt: TimestampSchema.nullable(),
	// In the order they were made. Empty for a step that never ran.
	attempts: z.array(StepAttemptSummarySchema),
});

export type StepSummary = z.infer<typeof StepSummarySchema>;

// All the steps of the run in the order they were created. This list is not paged.
export const StepListResponseSchema = z.object({ steps: z.array(StepSummarySchema) });

export type StepListResponse = z.infer<typeof StepListResponseSchema>;

export const StepResponseSchema = StepSummarySchema.extend({
	// What the step was given and what it produced; null for none.
	input: z.unknown(),
	output: z.unknown(),
});

export type StepResponse = z.infer<typeof StepResponseSchema>;

// One record of a step's log: what its node logged, or what the worker decided about an attempt (decision F22).
export const StepLogSchema = z.object({
	// The place of the record in the log: a whole number, larger for a later record. Text, because it may not fit a number here.
	id: z.string().regex(/^\d+$/),
	stepId: z.string().uuid(),
	// The attempt the record was written in. For a step that waited: the attempt that asked to wait.
	attemptNo: z.number().int().min(1),
	source: z.enum(["node", "worker"]),
	level: LogLevelSchema,
	message: z.string(),
	// Sanitized as on the worker's output; null for a record without data.
	data: z.unknown(),
	// On the database's clock.
	createdAt: TimestampSchema,
});

export type StepLog = z.infer<typeof StepLogSchema>;

// One page of the log of a run, oldest record first. A run that is executing adds records at the end.
export const StepLogListResponseSchema = z.object({
	logs: z.array(StepLogSchema),
	// Null on the last page.
	nextCursor: z.string().nullable(),
});

export type StepLogListResponse = z.infer<typeof StepLogListResponseSchema>;

// --- Credentials ---

// What a credential holds. One kind so far: a single secret text, such as an API key or a token.
export const CredentialKindSchema = z.enum(["apiKey"]);

export type CredentialKind = z.infer<typeof CredentialKindSchema>;

// The limits of decision F27.
export const CREDENTIAL_MAX_HOSTS = 20;
export const CREDENTIAL_SECRET_MIN_LENGTH = 8;
export const CREDENTIAL_SECRET_MAX_LENGTH = 4096;

// A workflow refers to a credential by this name, as credentials.<name>, and the
// name never changes (decision C9). One user cannot have two of the same name.
export const CredentialNameSchema = identifierNameSchema("Credential name");

// The secret goes into the value of a header, as it is. A header carries
// printable ASCII, and loses a space at either end on its way: such a secret
// would be sent as another text than the one that is removed from what a step
// stores. The lower bound keeps that removal from cutting short, common texts
// out of outputs. No message repeats the secret.
const secretSchema = (required: string) =>
	z
		.string({ required_error: required })
		.min(CREDENTIAL_SECRET_MIN_LENGTH, `Secret must be at least ${CREDENTIAL_SECRET_MIN_LENGTH} characters`)
		.max(CREDENTIAL_SECRET_MAX_LENGTH, "Secret must be at most 4,096 characters")
		.regex(/^[ -~]*$/, "Secret must contain only printable ASCII characters: no line break, no tab, no accented letter")
		.refine((secret) => !secret.startsWith(" ") && !secret.endsWith(" "), "Secret must not begin or end with a space");

export const CredentialSecretSchema = secretSchema("Secret is required");

// The hosts the secret may be sent to (decisions C4, F13): 1 to 20 entries, each
// a name with or without a port. What an entry may look like is checked by the
// route, with the parser of @tinyflow/credentials. 261 characters hold the
// longest name with the longest port.
export const CredentialHostsSchema = z
	.array(z.string().min(1, "Host must not be empty").max(261, "Host must be at most 261 characters"))
	.min(1, "A credential needs at least one host")
	.max(CREDENTIAL_MAX_HOSTS, `A credential can have at most ${CREDENTIAL_MAX_HOSTS} hosts`);

export const CreateCredentialRequestSchema = z.object({ name: CredentialNameSchema, allowedHosts: CredentialHostsSchema, secret: CredentialSecretSchema }).strict();

export type CreateCredentialRequest = z.infer<typeof CreateCredentialRequestSchema>;

// A new secret, or new hosts with the secret. The hosts are sealed in with the
// secret (decision C8), and the API cannot open what it has stored: to change
// the hosts it has to be given the secret again. The name does not change (C9).
export const UpdateCredentialRequestSchema = z
	.object({
		secret: secretSchema("Secret is required: the hosts are sealed together with it, so changing the hosts needs the secret again"),
		allowedHosts: CredentialHostsSchema.optional(),
		name: z.undefined({ invalid_type_error: "A credential's name cannot be changed: workflows refer to it" }).optional(),
	})
	.strict();

export type UpdateCredentialRequest = z.infer<typeof UpdateCredentialRequestSchema>;

// Everything the API ever says about a credential. The secret is in no response, sealed or not.
export const CredentialMetadataSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	kind: CredentialKindSchema,
	// As they are compared with a request: lower case, and a port only where it is not 443.
	allowedHosts: z.array(z.string()),
	createdAt: TimestampSchema,
	// Last change of the secret or the hosts.
	updatedAt: TimestampSchema,
});

export type CredentialMetadata = z.infer<typeof CredentialMetadataSchema>;

// All the credentials of the user, by name. This list is not paged.
export const CredentialListResponseSchema = z.object({ credentials: z.array(CredentialMetadataSchema) });

// One entry of `details` in a 409 CREDENTIAL_IN_USE: a workflow whose latest published version refers to the credential, and that version.
export const CredentialInUseDetailSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	version: VersionNumberSchema,
});

export type CredentialInUseDetail = z.infer<typeof CredentialInUseDetailSchema>;

export type CredentialListResponse = z.infer<typeof CredentialListResponseSchema>;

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

// --- Webhooks (decisions F31, F32) ---

// The token, shown once: 32 random bytes in base64url, 43 characters.
export const WebhookTokenResponseSchema = z.object({
	token: z.string(),
	createdAt: TimestampSchema,
	rotatedAt: TimestampSchema,
});

export type WebhookTokenResponse = z.infer<typeof WebhookTokenResponseSchema>;

export const WEBHOOK_SECRET_MIN_LENGTH = 16;
export const WEBHOOK_SECRET_MAX_LENGTH = 256;

// The signing secret: the sender's, or one the API makes when none is given.
// Printable ASCII without a space at either end, as a secret of a credential is.
export const WebhookSecretSchema = z
	.string()
	.min(WEBHOOK_SECRET_MIN_LENGTH, `Secret must be at least ${WEBHOOK_SECRET_MIN_LENGTH} characters`)
	.max(WEBHOOK_SECRET_MAX_LENGTH, `Secret must be at most ${WEBHOOK_SECRET_MAX_LENGTH} characters`)
	.regex(/^[ -~]*$/, "Secret must contain only printable ASCII characters: no line break, no tab, no accented letter")
	.refine((secret) => !secret.startsWith(" ") && !secret.endsWith(" "), "Secret must not begin or end with a space");

export const SetWebhookSecretRequestSchema = z.object({ secret: WebhookSecretSchema.optional() }).strict();

export type SetWebhookSecretRequest = z.infer<typeof SetWebhookSecretRequestSchema>;

// `secret` is there when the API made it, and then shown once.
export const WebhookSecretResponseSchema = z.object({
	secret: z.string().optional(),
	secretSetAt: TimestampSchema,
});

export type WebhookSecretResponse = z.infer<typeof WebhookSecretResponseSchema>;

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
	// The paths of the config whose text may name a credential, as {{ credentials.<name> }}
	// (decision F28): the keys from the config down, joined by dots, `*` for any key. Empty for a kind that sends none.
	secretFields: z.array(z.string()),
	// When a failed step of this kind is tried again, unless its node states a `retry` of its own.
	defaultRetry: RetryPolicySchema,
});

export type NodeType = z.infer<typeof NodeTypeSchema>;

export const NodeTypesResponseSchema = z.object({ nodeTypes: z.array(NodeTypeSchema) });

export type NodeTypesResponse = z.infer<typeof NodeTypesResponseSchema>;
