import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import type { CredentialKind, ErrorCategory, LogLevel, TriggerSource } from "@tinyflow/schemas";
import type { Job, Run, StepAttempt, StepExecution, StepLog } from "./schema.js";

export type { Job, Run, StepExecution, WorkflowVersion } from "./schema.js";

/** Longest error text the step_attempts.error column holds. */
const MAX_ERROR_LENGTH = 1000;

const ABANDONED_CODE = "ATTEMPT_ABANDONED";
const ABANDONED_MESSAGE = "The worker stopped before finishing this attempt (its lease expired)";

const LIFETIME_CODE = "RUN_LIFETIME_EXCEEDED";
const LIFETIME_MESSAGE = "The run would be over before the step could be tried again.";
const WAIT_LIFETIME_MESSAGE = "The step asked to wait until after the end of the run's lifetime.";

/**
 * Proof that a worker holds a job: the job, the worker, and the fencing token
 * the job had when the worker claimed it. Every write a worker makes on
 * behalf of a job presents this and is refused if the job has moved on.
 */
export interface Lease {
	jobId: string;
	workerId: string;
	leaseToken: number;
	stepExecutionId: string;
}

export interface CompleteStepParams extends Lease {
	attemptNo: number;
	/** `skipped` records a step whose node decided not to run. Default: `succeeded`. */
	status?: "succeeded" | "skipped";
	output: unknown;
	/** Nodes to run next, each with the input it will receive. */
	next: Array<{ nodeId: string; input: unknown }>;
	/** Nodes that can no longer run (the branches that were not taken). */
	skippedNodeIds: string[];
}

export interface BeginAttemptOptions {
	/** How long a run may live, in milliseconds from its creation (decision F19). Omit for a run without an end. */
	runLifetimeMs?: number;
}

/** What a worker is told when it begins an attempt. */
export interface BegunAttempt {
	/** The number of the attempt in the trace of the step. For a step that waited: the attempt that asked to wait. */
	attemptNo: number;
	/** How many attempts of the step were lost with their worker since the latest retry, the one this call closed included (decision F18). */
	abandonedAttempts: number;
	/** The attempt number the latest retry of the step started after (decision F55): the policy counts the attempts after it. 0 without a retry. */
	attemptsBeforeRetry: number;
	/** The run has outlived its life. The attempt is on record: the worker fails it without executing the step. */
	runExpired: boolean;
	/**
	 * The step waited and its time has come (decision F21): no attempt was
	 * recorded, and the worker finishes the step with this output, which the
	 * node produced when it asked to wait, without calling the node. Null for
	 * an attempt to execute.
	 */
	resume: { output: unknown } | null;
}

export interface FailStepParams extends Lease {
	attemptNo: number;
	error: string;
	errorCode: string;
	/** What kind of failure it was (decision F17). Stored with the attempt. */
	errorCategory: ErrorCategory;
	/**
	 * How long to wait before the step is run again, in milliseconds. Omit for
	 * a failure that must not be retried. A delay and not a time: the database
	 * adds it to its own clock (decision F19).
	 */
	retryDelayMs?: number;
	/** As for `BeginAttemptOptions`. A retry whose wait would end after the life of the run is not scheduled. */
	runLifetimeMs?: number;
}

/** What became of a failed attempt. */
export interface FailStepResult {
	/** When the step is run again, on the database's clock; null if it is not. */
	retryAt: Date | null;
}

/** A step whose node asked to wait (decision F21): for a delay, or until a time. Exactly one of the two is given. */
export interface ParkStepParams extends Lease {
	attemptNo: number;
	/** What the node produced. Stored now, and handed to the next steps when the wait is over. */
	output: unknown;
	/** How long to wait, in milliseconds. A delay and not a time: the database adds it to its own clock. */
	delayMs?: number;
	/** The time to wait until. One that has passed is now. */
	resumeAt?: Date;
	/** As for `BeginAttemptOptions`. A wait that would end after the life of the run fails the step. */
	runLifetimeMs?: number;
}

/** What became of a step that asked to wait. */
export type ParkStepResult =
	/** The step waits. Its job is due at this time, on the database's clock. */
	| { status: "waiting"; resumeAt: Date }
	/** The wait would end after the life of the run (decision F19): the step and the run failed with RUN_LIFETIME_EXCEEDED. */
	| { status: "expired" }
	/** The run is over, or is being canceled: the output is stored, and nothing waits. */
	| { status: "closed" };

/** What a worker is told when it renews the lease of a job it holds (decision F20). */
export interface RenewedLease {
	/** A cancel was requested for the run of the job: the worker stops the node and records what became of the step. */
	cancelRequested: boolean;
}

/** Everything a worker needs to execute one step. */
export interface StepContext {
	stepExecutionId: string;
	runId: string;
	nodeId: string;
	input: unknown;
	triggerPayload: unknown;
	/** The definition the run executes, as stored: its published version, or its draft snapshot for a test run. */
	definition: unknown;
	/** Outputs of the steps of this run that have succeeded so far. */
	outputs: Array<{ nodeId: string; output: unknown }>;
}

/** A workflow without its definition. */
export interface WorkflowRecord {
	id: string;
	name: string;
	createdAt: Date;
	/** Last change of the name or the archive state. Saving the draft does not count. */
	updatedAt: Date;
	archivedAt: Date | null;
	/** Number of the latest published version; null for a workflow that was never published. */
	latestVersion: number | null;
	draftRevision: number;
	/** False switches the workflow's webhook off and nothing else (decision F33). */
	active: boolean;
	/** The webhook of the workflow, without its token and its secret; null until a token was made. */
	webhook: WebhookState | null;
}

/** What a workflow's record says of its webhook (decisions F31, F32): that it has a token, and whether it has a secret. */
export interface WebhookState {
	createdAt: Date;
	/** The last time the token was made anew; the time it was made for one that never was. */
	rotatedAt: Date;
	hasSecret: boolean;
}

export interface CreateWorkflowParams {
	name: string;
	/** Stored as the first draft, under the new workflow's id. Default: a definition without nodes. */
	definition?: Record<string, unknown>;
}

export interface UpdateWorkflowParams {
	name?: string;
	/** true archives the workflow, false restores it. */
	archived?: boolean;
	/** false switches the workflow's webhook off, true on (decision F33). */
	active?: boolean;
}

/**
 * Where a page of a list ended: the sort key of its last row. `createdAt` is
 * text (`2026-12-03T03:25:28.463401Z`) because a Date holds milliseconds and
 * the column holds microseconds; a cursor that lost them would skip or repeat rows.
 */
export interface PageCursor {
	createdAt: string;
	id: string;
}

export interface ListWorkflowsParams {
	/** true lists the archived workflows, false the others. */
	archived: boolean;
	limit: number;
	/** The `next` of the page before. Omit for the first page. */
	after?: PageCursor;
}

export interface WorkflowListEntry {
	id: string;
	name: string;
	createdAt: Date;
	archivedAt: Date | null;
	latestVersion: number | null;
	draftUpdatedAt: Date;
	active: boolean;
	/** The run created last, test runs included. */
	lastRun: { id: string; status: Run["status"]; mode: "published" | "test"; createdAt: Date } | null;
}

export interface WorkflowPage {
	/** Newest first. */
	workflows: WorkflowListEntry[];
	/** null on the last page. */
	next: PageCursor | null;
}

export interface DraftRecord {
	/** As stored. Written through `createWorkflow` or `saveDraft` it carries the workflow's id and version 0. */
	definition: unknown;
	revision: number;
	updatedAt: Date;
}

export interface SaveDraftParams {
	definition: Record<string, unknown>;
	/** The revision the definition was edited from. */
	revision: number;
}

export type SaveDraftResult =
	| { status: "saved"; revision: number; updatedAt: Date }
	/** No such workflow, or it belongs to someone else. */
	| { status: "not_found" }
	| { status: "archived" }
	/** The draft is not at the revision the save was based on. */
	| { status: "conflict"; currentRevision: number };

/**
 * Takes the user's credentials of these names `FOR SHARE` until the end of
 * the transaction, and answers them, by name (decision F29). A name the user
 * has no credential of answers nothing; it is the validator's to report. A
 * credential that is held this way cannot be deleted before the transaction
 * ends, so what is published or run refers to credentials that exist.
 */
export type LockCredentials = (names: readonly string[]) => Promise<CredentialRecord[]>;

export interface PublishDraftParams<TProblem> {
	/** Publish only if the draft is at this revision. Omit to publish the draft as it is. */
	revision?: number;
	/**
	 * Decides whether the draft may be published. It is handed the stored
	 * definition and returns what is wrong with it; an empty list lets the
	 * publish go ahead. A throw publishes nothing and is passed on. Called
	 * inside the transaction, with the workflow locked: the one thing it may
	 * wait for is the lock on the credentials the draft names, which it takes
	 * with the function it is handed.
	 */
	validate: (definition: unknown, lockCredentials: LockCredentials) => TProblem[] | Promise<TProblem[]>;
}

export type PublishDraftResult<TProblem> =
	| { status: "published"; version: number; publishedAt: Date }
	/** No such workflow, or it belongs to someone else. */
	| { status: "not_found" }
	| { status: "archived" }
	/** A revision was given and the draft is not at it. */
	| { status: "conflict"; currentRevision: number }
	/** What the validator found. */
	| { status: "invalid"; errors: TProblem[] };

/** A published version without its definition. */
export interface VersionListEntry {
	version: number;
	publishedAt: Date;
}

export interface ListVersionsParams {
	limit: number;
	/** The `next` of the page before: the number of its last version. Omit for the first page. */
	after?: number;
}

export interface VersionPage {
	/** Newest first. */
	versions: VersionListEntry[];
	/** null on the last page. */
	next: number | null;
}

export interface VersionRecord extends VersionListEntry {
	/** As stored. Written through `publishDraft` it is the draft of that moment, with the version's number as its `version`. */
	definition: unknown;
}

/** A run as a start reports it. */
export interface StartedRun {
	id: string;
	/** `queued` for a run that was just created. A repeated key reports the status its run has by now. */
	status: Run["status"];
	/** `test` for a run of a draft snapshot. */
	mode: "published" | "test";
}

/** What each of the three starts can answer. */
type StartOutcome =
	| { status: "started"; run: StartedRun }
	/** The idempotency key was used before, by the start that created this run. Nothing was written. */
	| { status: "repeated"; run: StartedRun }
	/** No such workflow (for a rerun: no such run), or it belongs to someone else. */
	| { status: "not_found" }
	| { status: "archived" };

export interface StartRunParams {
	/** The number of the version to run. Omit for the latest. */
	version?: number;
	/** What the trigger node receives. Omit for none: stored as SQL NULL. */
	payload?: unknown;
	/** At most one run is started per key and workflow. */
	idempotencyKey?: string;
	/**
	 * Names the node the run starts at. It is handed the stored definition of
	 * the version. null refuses the start; a throw starts nothing and is passed
	 * on. Called inside the transaction, with the workflow locked: it must not
	 * wait for anything.
	 */
	findTrigger: (definition: unknown) => string | null;
}

export type StartRunResult =
	| StartOutcome
	/** The workflow has no version at all. */
	| { status: "not_published" }
	/** The workflow has versions, but not the one that was named. */
	| { status: "version_not_found" }
	/** `findTrigger` returned null. */
	| { status: "trigger_refused" };

export interface CreateTestRunParams<TProblem> {
	/** Run the draft only if it is at this revision. Omit to run the draft as it is. */
	revision?: number;
	/** What the trigger node receives. Omit for none: stored as SQL NULL. */
	payload?: unknown;
	/** At most one run is started per key and workflow. */
	idempotencyKey?: string;
	/** Decides whether the draft may be run, as for a publish: see `PublishDraftParams.validate`. */
	validate: (definition: unknown, lockCredentials: LockCredentials) => TProblem[] | Promise<TProblem[]>;
	/** Names the node the run starts at. Called after `validate` found nothing, with the same definition and under the same rules. */
	findTrigger: (definition: unknown) => string;
}

export type CreateTestRunResult<TProblem> =
	| StartOutcome
	/** A revision was given and the draft is not at it. */
	| { status: "conflict"; currentRevision: number }
	/** What the validator found. */
	| { status: "invalid"; errors: TProblem[] };

// --- Webhooks (decisions F31 to F33) ---

export type SetWebhookSecretResult =
	| { status: "set"; secretSetAt: Date }
	/** No such workflow, or it belongs to someone else. */
	| { status: "not_found" }
	/** The workflow has no webhook yet: a secret goes with a token. */
	| { status: "no_webhook" };

export type ClearWebhookSecretResult = { status: "cleared" } | { status: "not_found" };

/** What the function of migration 014 answers for the hash of a token. */
export interface WebhookLookup {
	workflowId: string;
	ownerId: string;
	signingSecret: string | null;
}

/** The limits on runs a webhook starts, per workflow (decision F10). */
export interface WebhookLimits {
	runsPerMinute: number;
	maxUnfinishedRuns: number;
}

/**
 * What the receiver decides from the stored definition of the version: the
 * node the run starts at, its payload, and the ID of the delivery when the
 * request carries one; or a refusal, when the trigger is no webhook or the
 * signature is missing or wrong.
 */
export type WebhookStartPlan = { refused: "trigger_not_webhook" | "invalid_signature" } | { triggerNodeId: string; payload: unknown; deliveryId?: string };

export interface StartWebhookRunParams {
	limits: WebhookLimits;
	/** Called inside the transaction, with the workflow locked, once: it must not wait for anything. A throw starts nothing and is passed on. */
	prepare: (definition: unknown) => WebhookStartPlan;
}

export type StartWebhookRunResult =
	| StartOutcome
	/** The workflow is switched off (decision F33). */
	| { status: "inactive" }
	| { status: "not_published" }
	| { status: "trigger_not_webhook" }
	| { status: "invalid_signature" }
	/** One of the limits is reached; the number of seconds to wait before the next request. */
	| { status: "rate_limited"; retryAfterSeconds: number };

export interface RerunRunParams {
	/** `same`: what the run executed, its version or its draft snapshot. `latest`: the latest published version. */
	version: "same" | "latest";
	/** At most one run is started per key and workflow. */
	idempotencyKey?: string;
	/** Names the node the run starts at. It is handed the stored definition the new run will execute. */
	findTrigger: (definition: unknown) => string;
}

export type RerunRunResult =
	| StartOutcome
	/** The run is queued, running, or waiting. */
	| { status: "not_finished" }
	/** `latest` was asked for and the workflow has no version. */
	| { status: "not_published" };

/** A run without what it was given and what it produced. */
export interface RunRecord {
	id: string;
	workflowId: string;
	/** The name the workflow has now. */
	workflowName: string;
	/** The number of the version the run executes. null for a test run. */
	version: number | null;
	/** `test` for a run of a draft snapshot. */
	mode: "published" | "test";
	status: Run["status"];
	/** The run this one repeats. */
	rerunOfRunId: string | null;
	createdAt: Date;
	startedAt: Date | null;
	finishedAt: Date | null;
	/** When a cancel was first asked for. It stays once the run is `canceled`. */
	cancellationRequestedAt: Date | null;
}

export interface ListRunsParams {
	/** Only the runs of this workflow. One the user does not have matches nothing. */
	workflowId?: string;
	status?: Run["status"];
	mode?: "published" | "test";
	/** Only runs created at this moment or later. */
	createdAfter?: Date;
	/** Only runs created before this moment. */
	createdBefore?: Date;
	limit: number;
	/** The `next` of the page before. Omit for the first page. */
	after?: PageCursor;
}

export interface RunPage {
	/** Newest first. */
	runs: RunRecord[];
	/** null on the last page. */
	next: PageCursor | null;
}

/** What one End step of a run ended its branch with. */
export interface RunOutput {
	nodeId: string;
	/** null for a node without a name. */
	nodeName: string | null;
	output: unknown;
}

/** The step whose failure ended a run, with the error of its last attempt. */
export interface FailedStep {
	id: string;
	nodeId: string;
	/** null for a node without a name, and for one that is not in the stored definition. */
	nodeName: string | null;
	/** As stored: not checked against the kinds that exist. null for a node that is not in the stored definition. */
	nodeKind: string | null;
	/** Both null for a step without an attempt, which a worker does not leave behind. */
	errorCode: string | null;
	error: string | null;
}

export interface RunDetail extends RunRecord {
	/** What the run was started with. null for none. */
	payload: unknown;
	/** One entry per End step that succeeded, in the order the steps were created. */
	outputs: RunOutput[];
	/** null unless the run is `failed`. */
	failedStep: FailedStep | null;
}

export type RetryStepResult =
	/** The run is running again, with the step and what the end of the run had closed. */
	| { status: "retried"; run: RunRecord }
	/** No such run, or it belongs to someone else. */
	| { status: "not_found" }
	/** The run has no such step. */
	| { status: "step_not_found" }
	/** Only a failed run is reopened; a canceled one is not (decision F34). */
	| { status: "run_not_failed"; runStatus: Run["status"] }
	/** Only a step that failed for good is retried. */
	| { status: "step_not_failed"; stepStatus: StepExecution["status"] };

export type CancelRunResult =
	/**
	 * The cancel is on record, from this call or an earlier one. The run is
	 * `canceled`, or it keeps the status it had because a worker still holds a
	 * job of it: it becomes `canceled` when the last such job is gone.
	 */
	| { status: "accepted"; run: RunRecord }
	/** No such run, or it belongs to someone else. */
	| { status: "not_found" }
	/** The run ended before anyone asked to cancel it. Nothing was written. */
	| { status: "finished"; runStatus: "succeeded" | "failed" };

/** One execution of a step. */
export interface StepAttemptRecord {
	attemptNo: number;
	status: StepAttempt["status"];
	startedAt: Date;
	/** null while the attempt is running. */
	finishedAt: Date | null;
	errorCode: string | null;
	/** What kind of failure ended the attempt; null for an attempt that did not fail. */
	errorCategory: ErrorCategory | null;
	error: string | null;
	/** When the step is, or was to be, tried again after this attempt; null if no retry followed it. */
	retryAt: Date | null;
}

/** A step without its input and output. */
export interface StepRecord {
	id: string;
	nodeId: string;
	/** As for `FailedStep`. */
	nodeName: string | null;
	nodeKind: string | null;
	status: StepExecution["status"];
	createdAt: Date;
	/** Start of the first attempt. null for a step that never ran. */
	startedAt: Date | null;
	/** When the step reached `succeeded`, `skipped`, or `failed_terminal`. null until then. */
	finishedAt: Date | null;
	/** When the step continues, or was to continue, after its wait; null for a step that never waited. */
	resumeAt: Date | null;
	/** In the order they were made. */
	attempts: StepAttemptRecord[];
}

export interface StepDetail extends StepRecord {
	/** What the step was given and what it produced. null for none. */
	input: unknown;
	output: unknown;
}

/** One record of a step's log, as the worker hands it over (decision F22). */
export interface StepLogInput {
	/** Who wrote it: the step's node, or the worker about the attempt. */
	source: StepLog["source"];
	level: LogLevel;
	message: string;
	/** Anything JSON can hold. Without it, and for null, the record has no data. */
	data?: unknown;
	/** How long ago the record was made, in milliseconds. The database takes it from its own clock; below zero counts as zero. */
	ageMs: number;
}

/** One record of a step's log, as the API reads it. */
export interface StepLogRecord {
	/** The place of the record in the log: a whole number as text, larger for a later record. */
	id: string;
	stepId: string;
	attemptNo: number;
	source: StepLog["source"];
	level: LogLevel;
	message: string;
	/** null for a record without data. */
	data: unknown;
	createdAt: Date;
}

export interface ListRunLogsParams {
	/** Only the records of this step. One the run does not have matches nothing. */
	stepId?: string;
	/** The lowest level to show: `warn` shows `warn` and `error`. */
	level?: LogLevel;
	limit: number;
	/** The `next` of the page before. Omit for the first page. */
	after?: string;
}

export interface StepLogPage {
	/** Oldest first. */
	logs: StepLogRecord[];
	/** null on the last page: no record after it was there when it was read. */
	next: string | null;
}

/**
 * A credential as the API reads it: everything but the secret. The API's role
 * has no privilege to read `encrypted_secret` (migration 012), so no method
 * below asks for it.
 */
export interface CredentialRecord {
	id: string;
	/** How a workflow refers to it. One per user, and it does not change. */
	name: string;
	kind: CredentialKind;
	/** The hosts the secret may be sent to, as they are stored: `api.example.com`, or with a port that is not 443. */
	allowedHosts: string[];
	/** Which public key the secret is sealed for. */
	keyId: string;
	createdAt: Date;
	/** The last time the secret was replaced. */
	updatedAt: Date;
}

export interface CreateCredentialParams {
	/** Chosen by the caller, not by the database: the secret is sealed for this ID before the row exists (decision C1). */
	id: string;
	name: string;
	kind: CredentialKind;
	allowedHosts: string[];
	keyId: string;
	/** The envelope, sealed for the ID, the user, the name, the kind, and the hosts above. */
	encryptedSecret: Buffer;
}

export type CreateCredentialResult =
	| { status: "created"; credential: CredentialRecord }
	/** The user has a credential of that name. Nothing was written. */
	| { status: "name_taken" };

/** What replaces the sealed part of a credential. The three go together: the envelope is sealed for these hosts and that key. */
export interface CredentialChange {
	allowedHosts: string[];
	keyId: string;
	encryptedSecret: Buffer;
}

export interface DeleteCredentialParams {
	/**
	 * The names of the credentials a stored definition refers to. Asked about
	 * the latest published version of each of the user's workflows that is not
	 * archived (decision C11). A throw deletes nothing and is passed on.
	 */
	credentialNamesIn: (definition: unknown) => string[];
}

/** A workflow whose latest published version refers to a credential. */
export interface WorkflowInUse {
	id: string;
	name: string;
	version: number;
}

export type DeleteCredentialResult =
	| { status: "deleted" }
	| { status: "not_found" }
	/** The latest published version of these workflows, none of them archived, refers to the credential. Nothing was deleted. */
	| { status: "in_use"; name: string; workflows: WorkflowInUse[] };

/**
 * A credential as the worker is handed it (decision F30): the row of the
 * name a step refers to, among the credentials of the owner of the run, with
 * the sealed secret that only the worker can open.
 */
export interface RunCredential {
	id: string;
	ownerId: string;
	name: string;
	kind: CredentialKind;
	allowedHosts: string[];
	keyId: string;
	encryptedSecret: Buffer;
}

/** The levels of a record, lowest first. */
const LOG_LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];

/**
 * The setting in which a transaction says whose rows it works on: the id of
 * the user, for that transaction only (see `asUser`). The policies of
 * row-level security compare `owner_id` with it (migration 008): the API's
 * role reaches the rows of the user stated here, and no row when nobody is.
 */
export const USER_ID_SETTING = "tinyflow.user_id";

/** The `source` of the rows in trigger_deliveries that hold the idempotency keys of the API's starts. */
const API_DELIVERY_SOURCE = "api";

/** The `source` of the rows in trigger_deliveries that hold the delivery IDs of webhook requests (decision F33). */
const WEBHOOK_DELIVERY_SOURCE = "webhook";

/** The statuses of a run that is not over. */
const UNFINISHED_RUN_STATUSES = ["queued", "running", "waiting"];

/** How long a limit on webhook starts asks to wait when the time cannot be computed: the cap on unfinished runs. */
const UNFINISHED_RETRY_AFTER_SECONDS = 60;

/** The columns of a WorkflowRecord, for a query that has the workflow as `w` and its draft as `d`. */
const WORKFLOW_RECORD_COLUMNS = `
	w.id, w.name, w.created_at, COALESCE(w.updated_at, w.created_at) AS updated_at, w.archived_at, w.active,
	d.revision AS draft_revision,
	(SELECT MAX(v.version) FROM workflow_versions v WHERE v.workflow_id = w.id) AS latest_version,
	(SELECT h.created_at FROM webhooks h WHERE h.workflow_id = w.id) AS webhook_created_at,
	(SELECT h.rotated_at FROM webhooks h WHERE h.workflow_id = w.id) AS webhook_rotated_at,
	(SELECT h.secret_set_at IS NOT NULL FROM webhooks h WHERE h.workflow_id = w.id) AS webhook_has_secret
`;

interface WorkflowRecordRow {
	id: string;
	name: string;
	created_at: Date;
	updated_at: Date;
	archived_at: Date | null;
	active: boolean;
	draft_revision: number;
	latest_version: number | null;
	webhook_created_at: Date | null;
	webhook_rotated_at: Date | null;
	webhook_has_secret: boolean | null;
}

/** The columns of a RunRecord, for a query that has the run as `r`, its workflow as `w`, and its version, if it has one, as `v`. */
const RUN_RECORD_COLUMNS = `
	r.id, r.workflow_id, w.name AS workflow_name, v.version, r.draft_snapshot_id IS NOT NULL AS is_test,
	r.status, r.rerun_of_run_id, r.created_at, r.started_at, r.finished_at, r.cancellation_requested_at
`;

/** The columns of a CredentialRecord: what the API's role may read, without the owner, and never `encrypted_secret`. */
const CREDENTIAL_RECORD_COLUMNS = "id, name, kind, allowed_hosts, key_id, created_at, updated_at";

interface CredentialRecordRow {
	id: string;
	name: string;
	kind: CredentialKind;
	allowed_hosts: string[];
	key_id: string;
	created_at: Date;
	updated_at: Date;
}

interface RunRecordRow {
	id: string;
	workflow_id: string;
	workflow_name: string;
	version: number | null;
	is_test: boolean;
	status: Run["status"];
	rerun_of_run_id: string | null;
	created_at: Date;
	started_at: Date | null;
	finished_at: Date | null;
	cancellation_requested_at: Date | null;
}

/**
 * The run `$2` of the user `$1` with the definition it executes: the one of
 * its version, or for a test run the one of its draft snapshot. No row for a
 * run the user does not have.
 */
const OWNED_RUN = `
	SELECT ${RUN_RECORD_COLUMNS}, r.trigger_payload_json, COALESCE(v.definition_json, ds.definition_json) AS definition_json
	FROM runs r
	JOIN workflows w ON w.id = r.workflow_id
	LEFT JOIN workflow_versions v ON v.id = r.workflow_version_id
	LEFT JOIN draft_snapshots ds ON ds.id = r.draft_snapshot_id
	WHERE r.id = $2 AND w.owner_id = $1
`;

/**
 * The nodes of the definition of `run` (see OWNED_RUN): id, name, and kind,
 * each as text or NULL.
 *
 * A stored definition is read as it is, not parsed: whatever it holds, a run
 * can be read. One that has no list of nodes yields no row, an entry without
 * a text id is left out, and of two entries with the same id the first one
 * counts, so that a step never appears twice.
 */
const RUN_NODES = `
	SELECT DISTINCT ON (e.value->>'id') e.value->>'id' AS id,
		CASE WHEN jsonb_typeof(e.value->'name') = 'string' THEN e.value->>'name' END AS name,
		CASE WHEN jsonb_typeof(e.value->'kind') = 'string' THEN e.value->>'kind' END AS kind
	FROM run,
		jsonb_array_elements(
			CASE WHEN jsonb_typeof(run.definition_json->'nodes') = 'array' THEN run.definition_json->'nodes' ELSE '[]'::jsonb END
		) WITH ORDINALITY AS e(value, ord)
	WHERE jsonb_typeof(e.value) = 'object' AND jsonb_typeof(e.value->'id') = 'string'
	ORDER BY e.value->>'id', e.ord
`;

/** The `kind` of the nodes whose output is a result of the run. */
const END_NODE_KIND = "end";

/**
 * A worker tried to write on behalf of a job it no longer holds: its lease
 * expired and another worker claimed the job, or the job is already finished.
 * The write was rolled back. The worker must drop the work — another worker
 * owns the step now — and must not retry or record a failure.
 */
export class FencingError extends Error {
	readonly code = "FENCING_VIOLATION";
	readonly retryable = false;

	constructor(message: string) {
		super(message);
		this.name = "FencingError";
	}
}

/**
 * A worker holds a job and is shown no run for it (decision F20). Not a lost
 * lease: the job is there, and no other worker gets further with it. It is
 * what row-level security answers a role that has no policy on a table, with
 * no rows and no error. Nothing was written. The job stays leased to the
 * worker until its lease ends, and the same happens to whoever claims it next,
 * until the policies are back.
 */
export class RunNotVisibleError extends Error {
	readonly code = "RUN_NOT_VISIBLE";

	constructor(lease: Lease) {
		super(
			`Job ${lease.jobId} is there, and the run of its step ${lease.stepExecutionId} cannot be read. ` +
				`A table under row-level security hides its rows without an error: check that the policy worker_all_rows exists on runs and on step_executions for the role this worker connects as (migration 008).`,
		);
		this.name = "RunNotVisibleError";
	}
}

/**
 * The durable job queue and step state machine.
 *
 * Delivery is at-least-once: a job stays in the table until the transaction
 * that records its step's result deletes it, so a worker that dies mid-step
 * leaves the job behind for another worker to claim once the lease expires.
 * What keeps "at least once" from turning into corrupted state:
 *
 * - Fencing. Claiming a job increments its lease_token. Every later write
 *   re-reads the job FOR UPDATE and requires the same worker and token, so a
 *   worker that was presumed dead cannot overwrite its successor.
 * - One transaction per transition. A step's result, its attempt record, the
 *   removal of its job, and the creation of the next steps and their jobs
 *   commit together or not at all.
 * - Uniqueness. One step per (run, node), one job per step, one attempt per
 *   number (migration 003), so a repeated transition cannot duplicate work.
 *
 * Lock order is always run row, then job row. Two branches of one run that
 * finish at the same moment are serialized by the run lock, which is what
 * makes "is this the last unfinished step?" safe to ask.
 *
 * Cancellation. `cancelRun` records the request on the run and closes what
 * nobody is working on, a step that waits for a retry or for its time
 * included. A step that a worker is executing is left to that
 * worker, which learns of the request when it next renews its lease
 * (`renewLease`) and stops the node. Whatever the worker then records, a
 * result or a failure, is kept: nothing is scheduled after it, a failure is
 * not retried, and a job that was claimed but not begun is refused. The run
 * becomes canceled in the transaction that removes its last job. From the
 * request on, no transaction moves the run to succeeded or failed.
 */
export class DatabaseClient {
	constructor(private pool: Pool) {}

	async query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
		return this.pool.query<T>(text, params);
	}

	async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const result = await fn(client);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			// If the rollback fails too, the connection is broken; the original error is the one to report.
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	/**
	 * A transaction that begins by stating the user it works for. Every method
	 * that takes a user runs in one, the single statements too, and no method of
	 * the worker does.
	 *
	 * The setting ends with the transaction, on commit and on rollback, so the
	 * connection goes back to the pool without a user. The id is sent as a
	 * parameter, in a statement of its own.
	 *
	 * The queries keep their own filter on the owner. Stating the user adds
	 * nothing to what they return.
	 */
	private async asUser<T>(ownerId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
		return this.transaction(async (client) => {
			await client.query(`SELECT set_config('${USER_ID_SETTING}', $1, true)`, [ownerId]);
			return fn(client);
		});
	}

	/**
	 * Claims one job that is due and not leased, or returns null.
	 *
	 * FOR UPDATE SKIP LOCKED lets concurrent workers each take a different job
	 * instead of queueing behind the same row. A job whose lease has expired is
	 * claimable again; that is the crash recovery path. The incremented
	 * lease_token is the fencing token for everything the worker does next.
	 */
	async claimJob(workerId: string, leaseSeconds: number = 30): Promise<Job | null> {
		const result = await this.pool.query<Job>(
			`
			WITH claim AS (
				SELECT id
				FROM jobs
				WHERE available_at <= NOW()
					AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
				ORDER BY available_at, id
				LIMIT 1
				FOR UPDATE SKIP LOCKED
			)
			UPDATE jobs AS j
			SET claimed_by = $1,
				lease_expires_at = NOW() + make_interval(secs => $2),
				lease_token = j.lease_token + 1
			FROM claim
			WHERE j.id = claim.id
			RETURNING j.*
			`,
			[workerId, leaseSeconds],
		);

		return result.rows[0] ?? null;
	}

	/**
	 * Extends the lease of a job by `leaseSeconds` from now, on the database's
	 * clock, and says whether a cancel was requested for its run (decision
	 * F20). Null if the worker no longer holds the job: another worker took it,
	 * or its step is finished.
	 *
	 * One statement. As for a result, the token decides and not the clock: a
	 * lease that has ended and that nobody else took is renewed. Only the job
	 * row is locked, so the order of locks (run, then job) is not touched; the
	 * run is read as it was committed when the statement began.
	 *
	 * A run that cannot be read does not keep the lease from being renewed:
	 * nothing is known of a cancel then, and the write that ends the step
	 * reports it (RunNotVisibleError).
	 */
	async renewLease(lease: Lease, leaseSeconds: number = 30): Promise<RenewedLease | null> {
		if (!(Number.isFinite(leaseSeconds) && leaseSeconds > 0)) {
			throw new RangeError(`leaseSeconds must be a number of seconds above zero, got ${leaseSeconds}`);
		}

		const result = await this.pool.query<{ cancel_requested: boolean | null }>(
			`
			UPDATE jobs AS j
			SET lease_expires_at = NOW() + make_interval(secs => $4)
			WHERE j.id = $1 AND j.claimed_by = $2 AND j.lease_token = $3
			RETURNING (
				SELECT r.cancellation_requested_at IS NOT NULL
				FROM step_executions s
				JOIN runs r ON r.id = s.run_id
				WHERE s.id = j.step_execution_id
			) AS cancel_requested
			`,
			[lease.jobId, lease.workerId, lease.leaseToken, leaseSeconds],
		);

		if (result.rows.length === 0) return null;
		return { cancelRequested: result.rows[0].cancel_requested === true };
	}

	/**
	 * Records that a worker is about to execute a step and returns the attempt
	 * number, or null if there is nothing to execute (the run has finished, or
	 * a cancel was requested, in the meantime; the job is removed).
	 *
	 * An attempt that is still marked running at this point belongs to a worker
	 * that died: it is closed as abandoned, and this attempt is numbered after
	 * it. The answer says how many attempts of the step ended that way, so
	 * that the worker can stop a step that keeps taking its worker down
	 * (decision F18): they are not counted against the retry policy.
	 *
	 * A run that was waiting for this step is running again (decision F16).
	 *
	 * With `runLifetimeMs` the answer also says whether the run has outlived
	 * its life, on the database's clock. The attempt is recorded either way,
	 * and the worker closes it with the reason.
	 *
	 * A step that waited and whose time has come is not executed again
	 * (decision F21). No attempt is recorded and none is closed as abandoned:
	 * the answer carries the output the node produced when it asked to wait
	 * (`resume`) and the number of that attempt, and the worker finishes the
	 * step with it. Waking up is not an attempt, so the life of the run is not
	 * asked after here; it is for the attempts of the steps that follow.
	 */
	async beginAttempt(lease: Lease, options: BeginAttemptOptions = {}): Promise<BegunAttempt | null> {
		assertDuration("runLifetimeMs", options.runLifetimeMs);

		return this.transaction(async (client) => {
			const run = await this.lockRun(client, lease);
			await this.assertLease(client, lease);

			const step = await client.query<Pick<StepExecution, "status" | "output_json"> & { attempts_before_retry: number }>("SELECT status, output_json, attempts_before_retry FROM step_executions WHERE id = $1", [lease.stepExecutionId]);
			const stepFinished = ["succeeded", "skipped", "failed_terminal"].includes(step.rows[0].status);
			const attemptsBeforeRetry = step.rows[0].attempts_before_retry;

			if (isFinished(run.status) || isCanceling(run) || stepFinished) {
				await client.query("DELETE FROM jobs WHERE id = $1", [lease.jobId]);
				if (isCanceling(run)) {
					// The step this job stood for is closed like one nobody had taken: skipped if it never ran.
					await this.stopCanceledRun(client, run.id);
				} else if (isFinished(run.status)) {
					await this.settleUnfinishedSteps(client, run.id);
				}
				return null;
			}

			if (step.rows[0].status === "waiting") {
				const waited = await client.query<{ attempt_no: number | null }>("SELECT MAX(attempt_no) AS attempt_no FROM step_attempts WHERE step_execution_id = $1", [lease.stepExecutionId]);
				const attemptNo = waited.rows[0].attempt_no;
				if (attemptNo === null) {
					throw new Error(`Step ${lease.stepExecutionId} waits but was never attempted`);
				}

				await client.query("UPDATE runs SET status = 'running', started_at = COALESCE(started_at, NOW()) WHERE id = $1 AND status IN ('queued', 'waiting')", [run.id]);

				return {
					attemptNo,
					abandonedAttempts: await this.countAbandonedAttempts(client, lease.stepExecutionId, attemptsBeforeRetry),
					attemptsBeforeRetry,
					runExpired: false,
					resume: { output: step.rows[0].output_json },
				};
			}

			await client.query(
				`
				UPDATE step_attempts
				SET status = 'failed_retryable', error_code = $2, error_category = 'abandoned', error = $3, finished_at = NOW()
				WHERE step_execution_id = $1 AND status = 'running'
				`,
				[lease.stepExecutionId, ABANDONED_CODE, ABANDONED_MESSAGE],
			);

			const attempt = await client.query<{ attempt_no: number }>(
				`
				INSERT INTO step_attempts (step_execution_id, owner_id, attempt_no, status, started_at, lease_token)
				SELECT $1, $3::uuid, COALESCE(MAX(attempt_no), 0) + 1, 'running', NOW(), $2
				FROM step_attempts
				WHERE step_execution_id = $1
				RETURNING attempt_no
				`,
				[lease.stepExecutionId, lease.leaseToken, run.owner_id],
			);

			await client.query("UPDATE step_executions SET status = 'running', updated_at = NOW() WHERE id = $1", [lease.stepExecutionId]);
			await client.query("UPDATE runs SET status = 'running', started_at = COALESCE(started_at, NOW()) WHERE id = $1 AND status IN ('queued', 'waiting')", [run.id]);

			return {
				attemptNo: attempt.rows[0].attempt_no,
				abandonedAttempts: await this.countAbandonedAttempts(client, lease.stepExecutionId, attemptsBeforeRetry),
				attemptsBeforeRetry,
				runExpired: await this.isAfterRun(client, run.id, 0, options.runLifetimeMs),
				resume: null,
			};
		});
	}

	/** Loads what a worker needs to execute a step. Read-only. */
	async loadStepContext(stepExecutionId: string): Promise<StepContext> {
		// A run has a published version or a draft snapshot, never both (migration 004),
		// so exactly one of the two joins finds a row.
		const step = await this.pool.query<{
			id: string;
			run_id: string;
			node_id: string;
			input_json: unknown;
			trigger_payload_json: unknown;
			definition_json: unknown;
		}>(
			`
			SELECT s.id, s.run_id, s.node_id, s.input_json, r.trigger_payload_json,
				COALESCE(v.definition_json, d.definition_json) AS definition_json
			FROM step_executions s
			JOIN runs r ON r.id = s.run_id
			LEFT JOIN workflow_versions v ON v.id = r.workflow_version_id
			LEFT JOIN draft_snapshots d ON d.id = r.draft_snapshot_id
			WHERE s.id = $1
			`,
			[stepExecutionId],
		);

		const row = step.rows[0];
		if (!row) {
			throw new Error(`Step execution ${stepExecutionId} not found`);
		}

		// An output never changes once its step has succeeded, so reading without a lock is safe.
		const outputs = await this.pool.query<{ node_id: string; output_json: unknown }>(
			"SELECT node_id, output_json FROM step_executions WHERE run_id = $1 AND status = 'succeeded' ORDER BY created_at, id",
			[row.run_id],
		);

		return {
			stepExecutionId: row.id,
			runId: row.run_id,
			nodeId: row.node_id,
			input: row.input_json,
			triggerPayload: row.trigger_payload_json,
			definition: row.definition_json,
			outputs: outputs.rows.map((output) => ({ nodeId: output.node_id, output: output.output_json })),
		};
	}

	/**
	 * Records a step's result and schedules what follows, atomically.
	 *
	 * Either all of it is committed — output stored, attempt closed, job
	 * removed, next steps and their jobs created, untaken branches marked
	 * skipped, run marked succeeded if nothing is left — or, if the worker no
	 * longer holds the job, none of it (FencingError).
	 *
	 * For a run with a cancel requested the result is stored and nothing
	 * follows: no next step, no skipped branch, and the run is not marked
	 * succeeded even if this was its last step.
	 *
	 * A run whose other steps all wait, for a retry or for their time, is
	 * `waiting` from here on, and it does not succeed while one of them waits.
	 *
	 * For a step that waited (decision F21) the attempt is left as it is: it
	 * was closed when the step was parked. The worker hands back the output
	 * that was stored then.
	 */
	async completeStep(params: CompleteStepParams): Promise<void> {
		return this.transaction(async (client) => {
			const run = await this.lockRun(client, params);
			await this.assertLease(client, params);

			const step = await client.query<Pick<StepExecution, "status">>("SELECT status FROM step_executions WHERE id = $1", [params.stepExecutionId]);
			const waited = step.rows[0].status === "waiting";

			await client.query("UPDATE step_executions SET status = $2, output_json = $3::jsonb, updated_at = NOW() WHERE id = $1", [
				params.stepExecutionId,
				params.status ?? "succeeded",
				toJson(params.output),
			]);
			if (!waited) {
				await this.finishAttempt(client, params, "succeeded", null);
			}
			await client.query("DELETE FROM jobs WHERE id = $1", [params.jobId]);

			if (isCanceling(run)) {
				await this.stopCanceledRun(client, run.id);
				return;
			}

			// A run that already failed (a sibling branch hit a terminal error while
			// this step was executing) keeps this step's result and goes no further
			// now. Its plan is recorded all the same (decision F54): the next steps
			// are born closed, marked as pending when the run's end closed them, so
			// that a retry revives them; they get no job.
			const closed = run.status === "failed";
			if (run.status !== "running" && !closed) return;

			for (const { nodeId, input } of params.next) {
				const created = await client.query<{ id: string }>(
					`
					INSERT INTO step_executions (run_id, owner_id, node_id, status, input_json, closed_from)
					VALUES ($1, $2, $3, $4, $5::jsonb, $6)
					ON CONFLICT (run_id, node_id) DO NOTHING
					RETURNING id
					`,
					[run.id, run.owner_id, nodeId, closed ? "skipped" : "pending", toJson(input), closed ? "pending" : null],
				);
				// No row back means the step already exists, and so does (or did) its job.
				if (created.rows.length > 0 && !closed) {
					await client.query("INSERT INTO jobs (step_execution_id, owner_id) VALUES ($1, $2)", [created.rows[0].id, run.owner_id]);
				}
			}

			for (const nodeId of params.skippedNodeIds) {
				await client.query(
					"INSERT INTO step_executions (run_id, owner_id, node_id, status) VALUES ($1, $2, $3, 'skipped') ON CONFLICT (run_id, node_id) DO NOTHING",
					[run.id, run.owner_id, nodeId],
				);
			}

			if (closed) return;

			// Nothing left to do: the run succeeds, or fails again when a step that
			// failed for good still stands (decision F56), which only a retry can bring about.
			await client.query(
				`
				UPDATE runs
				SET status = CASE WHEN EXISTS (SELECT 1 FROM step_executions WHERE run_id = $1 AND status = 'failed_terminal') THEN 'failed' ELSE 'succeeded' END,
					finished_at = NOW()
				WHERE id = $1
					AND status = 'running'
					AND NOT EXISTS (
						SELECT 1 FROM step_executions
						WHERE run_id = $1 AND status IN ('pending', 'running', 'waiting', 'failed_retryable')
					)
				`,
				[run.id],
			);
			await this.waitIfNothingIsDue(client, run.id);
		});
	}

	/**
	 * Records that a step's node asked to wait (decision F21), atomically, and
	 * says what became of the step.
	 *
	 * The attempt is closed as succeeded, the output is stored, the step is
	 * `waiting` with the time it continues, and the job is released and not
	 * due before that time: the step and the job get the same time. For a
	 * delay the time is counted from here on the database's clock. A time that
	 * has passed is now, so the job does not go ahead of the ones that were
	 * due before it. A run that has nothing else to do until then is `waiting`
	 * (decision F16). The worker that takes the job when it is due is told to
	 * finish the step (`beginAttempt`), and does so with `completeStep`.
	 *
	 * A wait that would end after the life of the run is not begun (decision
	 * F19): the step fails for good with RUN_LIFETIME_EXCEEDED, without an
	 * output, and the run fails with it.
	 *
	 * In a run that is over, or that has a cancel requested, nothing waits.
	 * What the step did is recorded as above, and the step is then closed like
	 * any other that waits: `failed_terminal`, its attempt still succeeded.
	 * The life of the run is not looked at.
	 *
	 * If the worker no longer holds the job, none of it is written
	 * (FencingError).
	 */
	async parkStep(params: ParkStepParams): Promise<ParkStepResult> {
		if ((params.delayMs === undefined) === (params.resumeAt === undefined)) {
			throw new RangeError("A step waits for a delay or until a time: exactly one of delayMs and resumeAt must be given");
		}
		assertDuration("delayMs", params.delayMs);
		if (params.resumeAt !== undefined && Number.isNaN(params.resumeAt.getTime())) {
			throw new RangeError("resumeAt must be a valid date");
		}
		assertDuration("runLifetimeMs", params.runLifetimeMs);

		// One reading of the clock for the whole transaction: NOW() is the time it began.
		const resumeAtSql = "GREATEST(COALESCE($2::timestamptz, NOW() + $3::double precision * INTERVAL '1 millisecond'), NOW())";
		const wait = [params.resumeAt ?? null, params.delayMs ?? null];

		return this.transaction(async (client) => {
			const run = await this.lockRun(client, params);
			await this.assertLease(client, params);

			const closing = isFinished(run.status) || isCanceling(run);

			if (!closing && params.runLifetimeMs !== undefined) {
				const life = await client.query<{ after: boolean }>(
					`SELECT ${resumeAtSql} > COALESCE(reopened_at, created_at) + $4::double precision * INTERVAL '1 millisecond' AS after FROM runs WHERE id = $1`,
					[run.id, ...wait, params.runLifetimeMs],
				);

				if (life.rows[0].after) {
					await this.finishAttempt(client, params, "failed_terminal", { error: WAIT_LIFETIME_MESSAGE, errorCode: LIFETIME_CODE, errorCategory: "expired" });
					await client.query("UPDATE step_executions SET status = 'failed_terminal', updated_at = NOW() WHERE id = $1", [params.stepExecutionId]);
					await client.query("DELETE FROM jobs WHERE id = $1", [params.jobId]);
					await client.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [run.id]);
					await this.settleUnfinishedSteps(client, run.id);
					return { status: "expired" };
				}
			}

			await this.finishAttempt(client, params, "succeeded", null);
			const parked = await client.query<{ resume_at: Date }>(
				`
				UPDATE step_executions
				SET status = 'waiting', output_json = $4::jsonb, resume_at = ${resumeAtSql}, updated_at = NOW()
				WHERE id = $1
				RETURNING resume_at
				`,
				[params.stepExecutionId, ...wait, toJson(params.output)],
			);
			// The time the step was given, not a second reading of the clock.
			await client.query(
				`
				UPDATE jobs j
				SET claimed_by = NULL, lease_expires_at = NULL, available_at = s.resume_at
				FROM step_executions s
				WHERE j.id = $1 AND s.id = j.step_execution_id
				`,
				[params.jobId],
			);

			if (closing) {
				// The job was just released, so the settling removes it and closes the step.
				if (isCanceling(run)) {
					await this.stopCanceledRun(client, run.id);
				} else {
					await this.settleUnfinishedSteps(client, run.id);
				}
				return { status: "closed" };
			}

			await this.waitIfNothingIsDue(client, run.id);
			return { status: "waiting", resumeAt: parked.rows[0].resume_at };
		});
	}

	/**
	 * Records a failed attempt, atomically, and says when the step is run
	 * again.
	 *
	 * With `retryDelayMs` the job is released and becomes claimable again
	 * after that time, counted from the end of the attempt on the database's
	 * clock: the attempt and the job get the same time. A run that has nothing
	 * else to do until then is `waiting` (decision F16). Without a delay the
	 * failure is terminal: the step and the run fail, and every step of the
	 * run that has not finished is settled so that nothing is left waiting on
	 * a run that is over.
	 *
	 * A retry whose wait would end after the life of the run is not scheduled
	 * (decision F19). The step fails for good with RUN_LIFETIME_EXCEEDED, and
	 * the message keeps the code and the message of the error itself.
	 *
	 * For a run with a cancel requested `retryDelayMs` is ignored: the step
	 * fails for good with its own error, and the run does not fail. It is on
	 * its way to canceled.
	 */
	async failStep(params: FailStepParams): Promise<FailStepResult> {
		assertDuration("retryDelayMs", params.retryDelayMs);
		assertDuration("runLifetimeMs", params.runLifetimeMs);

		return this.transaction(async (client) => {
			const run = await this.lockRun(client, params);
			await this.assertLease(client, params);

			// There is no point retrying a step of a run that is already over, or that is being canceled.
			let retryDelayMs = isFinished(run.status) || isCanceling(run) ? undefined : params.retryDelayMs;
			// A retry dropped only because the run has failed is marked (decision F55): a retry of the run brings the step back.
			const droppedByEnd = run.status === "failed" && params.retryDelayMs !== undefined;
			let failure: Failure = { error: params.error, errorCode: params.errorCode, errorCategory: params.errorCategory };

			if (retryDelayMs !== undefined && (await this.isAfterRun(client, run.id, retryDelayMs, params.runLifetimeMs))) {
				retryDelayMs = undefined;
				failure = { error: `${LIFETIME_MESSAGE} Last error (${params.errorCode}): ${params.error}`, errorCode: LIFETIME_CODE, errorCategory: "expired" };
			}

			const status = retryDelayMs === undefined ? "failed_terminal" : "failed_retryable";
			const retryAt = await this.finishAttempt(client, params, status, failure, retryDelayMs);
			await client.query("UPDATE step_executions SET status = $2, closed_from = CASE WHEN $3 THEN 'failed_retryable' ELSE closed_from END, updated_at = NOW() WHERE id = $1", [
				params.stepExecutionId,
				status,
				droppedByEnd,
			]);

			if (retryDelayMs !== undefined) {
				// The time the attempt was given, not a second reading of the clock.
				await client.query(
					`
					UPDATE jobs j
					SET claimed_by = NULL, lease_expires_at = NULL, available_at = a.retry_at
					FROM step_attempts a
					WHERE j.id = $1 AND a.step_execution_id = j.step_execution_id AND a.attempt_no = $2
					`,
					[params.jobId, params.attemptNo],
				);
				await this.waitIfNothingIsDue(client, run.id);
				return { retryAt };
			}

			await client.query("DELETE FROM jobs WHERE id = $1", [params.jobId]);

			if (isCanceling(run)) {
				await this.stopCanceledRun(client, run.id);
			} else if (!isFinished(run.status)) {
				await client.query("UPDATE runs SET status = 'failed', finished_at = NOW() WHERE id = $1", [run.id]);
				await this.settleUnfinishedSteps(client, run.id);
			}
			return { retryAt: null };
		});
	}

	/**
	 * Adds a batch of records to the log of a step, in the order of the batch
	 * (decision F22). One statement: the whole batch is stored, or none of it.
	 *
	 * The owner and the run are the step's, read in the statement. A step that
	 * is gone gets no record, and that is no error: its log went with it.
	 *
	 * Each record is dated on the database's clock, by how long ago the worker
	 * made it: the worker's own clock decides the distance between two
	 * records, never the time itself (decision F19).
	 *
	 * The lease is not asked for. A record is what was said or decided during
	 * an attempt, also one whose worker lost the job since: that the lease was
	 * lost is itself a record. Nothing a run goes on from is written here.
	 */
	async appendStepLogs(stepExecutionId: string, attemptNo: number, records: StepLogInput[]): Promise<void> {
		if (records.length === 0) return;

		await this.pool.query(
			`
			INSERT INTO step_logs (owner_id, run_id, step_execution_id, attempt_no, source, level, message, data, created_at)
			SELECT s.owner_id, s.run_id, s.id, $2, r.record->>'source', r.record->>'level', r.record->>'message',
				NULLIF(r.record->'data', 'null'::jsonb),
				NOW() - GREATEST((r.record->>'ageMs')::float8, 0) * INTERVAL '1 millisecond'
			FROM step_executions s, jsonb_array_elements($3::jsonb) WITH ORDINALITY AS r(record, n)
			WHERE s.id = $1
			ORDER BY r.n
			`,
			[stepExecutionId, attemptNo, toJson(records.map(({ source, level, message, data, ageMs }) => ({ source, level, message, data, ageMs })))],
		);
	}

	// --- Workflows and drafts ---
	//
	// A workflow belongs to one user. Every method below takes that user's id
	// first and treats a workflow of someone else as one that does not exist.
	// There is no unscoped variant.
	//
	// Every method that takes a user, here and in the sections below, runs in a
	// transaction that states that user first (see asUser).
	//
	// A stored draft always carries its workflow's id and version 0. Both are
	// written here, in SQL, whatever the definition that was handed in says.

	/** Creates a workflow and its draft (revision 1). One statement, so there is never one without the other. */
	async createWorkflow(ownerId: string, params: CreateWorkflowParams): Promise<WorkflowRecord> {
		const definition = params.definition ?? { schemaVersion: 1, nodes: [], edges: [] };

		const result = await this.asUser(ownerId, (client) =>
			client.query<WorkflowRecordRow>(
				`
				WITH w AS (
					INSERT INTO workflows (owner_id, name) VALUES ($1, $2)
					RETURNING *
				), d AS (
					INSERT INTO workflow_drafts (workflow_id, owner_id, definition_json)
					SELECT w.id, w.owner_id, $3::jsonb || jsonb_build_object('id', w.id, 'version', 0) FROM w
					RETURNING revision
				)
				SELECT ${WORKFLOW_RECORD_COLUMNS}
				FROM w, d
				`,
				[ownerId, params.name, toJson(definition)],
			),
		);

		return toWorkflowRecord(result.rows[0]);
	}

	/**
	 * One page of a user's workflows, newest first, either the archived ones or
	 * the others.
	 *
	 * Paged by keyset on (created_at, id), the order of
	 * idx_workflows_owner_created: the next page starts after the last row of
	 * this one, so a workflow created in the meantime neither repeats a row nor
	 * hides one.
	 */
	async listWorkflows(ownerId: string, params: ListWorkflowsParams): Promise<WorkflowPage> {
		if (!Number.isInteger(params.limit) || params.limit < 1) {
			throw new RangeError(`limit must be a positive integer, got ${params.limit}`);
		}

		// One row more than asked for tells whether there is a next page.
		const values: unknown[] = [ownerId, params.archived, params.limit + 1];
		let afterCursor = "";
		if (params.after) {
			values.push(params.after.createdAt, params.after.id);
			afterCursor = "AND (created_at, id) < ($4::timestamptz, $5::uuid)";
		}

		const result = await this.asUser(ownerId, (client) =>
			client.query<{
				id: string;
				name: string;
				created_at: Date;
				cursor_created_at: string;
				archived_at: Date | null;
				active: boolean;
				latest_version: number | null;
				draft_updated_at: Date;
				last_run_id: string | null;
				last_run_status: Run["status"];
				last_run_is_test: boolean;
				last_run_created_at: Date;
			}>(
				`
				SELECT w.id, w.name, w.created_at, w.archived_at, w.active,
					to_char(w.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
					(SELECT MAX(v.version) FROM workflow_versions v WHERE v.workflow_id = w.id) AS latest_version,
					COALESCE(d.updated_at, w.created_at) AS draft_updated_at,
					r.id AS last_run_id, r.status AS last_run_status, r.created_at AS last_run_created_at,
					r.draft_snapshot_id IS NOT NULL AS last_run_is_test
				FROM (
					SELECT id, name, created_at, archived_at, active
					FROM workflows
					WHERE owner_id = $1 AND (archived_at IS NOT NULL) = $2 ${afterCursor}
					ORDER BY created_at DESC, id DESC
					LIMIT $3
				) w
				JOIN workflow_drafts d ON d.workflow_id = w.id
				LEFT JOIN LATERAL (
					SELECT id, status, created_at, draft_snapshot_id
					FROM runs
					WHERE workflow_id = w.id
					ORDER BY created_at DESC, id DESC
					LIMIT 1
				) r ON true
				ORDER BY w.created_at DESC, w.id DESC
				`,
				values,
			),
		);

		const rows = result.rows.slice(0, params.limit);
		const last = rows[rows.length - 1];

		return {
			workflows: rows.map((row) => ({
				id: row.id,
				name: row.name,
				createdAt: row.created_at,
				archivedAt: row.archived_at,
				latestVersion: row.latest_version,
				draftUpdatedAt: row.draft_updated_at,
				active: row.active,
				lastRun:
					row.last_run_id === null
						? null
						: { id: row.last_run_id, status: row.last_run_status, mode: row.last_run_is_test ? "test" : "published", createdAt: row.last_run_created_at },
			})),
			next: result.rows.length > params.limit ? { createdAt: last.cursor_created_at, id: last.id } : null,
		};
	}

	async getWorkflow(ownerId: string, workflowId: string): Promise<WorkflowRecord | null> {
		const result = await this.asUser(ownerId, (client) =>
			client.query<WorkflowRecordRow>(
				`
				SELECT ${WORKFLOW_RECORD_COLUMNS}
				FROM workflows w
				JOIN workflow_drafts d ON d.workflow_id = w.id
				WHERE w.id = $2 AND w.owner_id = $1
				`,
				[ownerId, workflowId],
			),
		);

		return result.rows[0] ? toWorkflowRecord(result.rows[0]) : null;
	}

	/**
	 * Renames a workflow, archives it or restores it, switches its webhook off
	 * or on. What is not given stays as it is. Archiving a workflow that is
	 * archived keeps the time it was first archived. Returns null if the user
	 * has no such workflow.
	 */
	async updateWorkflow(ownerId: string, workflowId: string, params: UpdateWorkflowParams): Promise<WorkflowRecord | null> {
		const result = await this.asUser(ownerId, (client) =>
			client.query<WorkflowRecordRow>(
				`
				WITH w AS (
					UPDATE workflows
					SET name = COALESCE($3, name),
						archived_at = CASE
							WHEN $4::boolean IS NULL THEN archived_at
							WHEN $4::boolean THEN COALESCE(archived_at, NOW())
						END,
						active = COALESCE($5::boolean, active),
						updated_at = NOW()
					WHERE id = $2 AND owner_id = $1
					RETURNING *
				)
				SELECT ${WORKFLOW_RECORD_COLUMNS}
				FROM w
				JOIN workflow_drafts d ON d.workflow_id = w.id
				`,
				[ownerId, workflowId, params.name ?? null, params.archived ?? null, params.active ?? null],
			),
		);

		return result.rows[0] ? toWorkflowRecord(result.rows[0]) : null;
	}

	/** The draft of a workflow, archived or not. Returns null if the user has no such workflow. */
	async getDraft(ownerId: string, workflowId: string): Promise<DraftRecord | null> {
		const result = await this.asUser(ownerId, (client) =>
			client.query<{ definition_json: unknown; revision: number; updated_at: Date }>(
				`
				SELECT d.definition_json, d.revision, COALESCE(d.updated_at, w.created_at) AS updated_at
				FROM workflow_drafts d
				JOIN workflows w ON w.id = d.workflow_id
				WHERE w.id = $2 AND w.owner_id = $1
				`,
				[ownerId, workflowId],
			),
		);

		const row = result.rows[0];
		return row ? { definition: row.definition_json, revision: row.revision, updatedAt: row.updated_at } : null;
	}

	/**
	 * Replaces the draft, provided it is still at the revision the caller
	 * edited. Nothing is written otherwise, and the result says why.
	 *
	 * Two saves based on the same revision cannot both win: the second update
	 * waits for the first, then finds the revision changed and matches no row.
	 * The lock on the workflow row is shared, so saves do not wait for each
	 * other there; it makes an archive or a publish wait until the save is
	 * through, and a save wait for one of them that is in progress. The
	 * workflow's own updated_at is not touched: that would need the row
	 * exclusively.
	 */
	async saveDraft(ownerId: string, workflowId: string, params: SaveDraftParams): Promise<SaveDraftResult> {
		return this.asUser(ownerId, async (client) => {
			const workflow = await client.query<{ archived_at: Date | null }>("SELECT archived_at FROM workflows WHERE id = $2 AND owner_id = $1 FOR SHARE", [
				ownerId,
				workflowId,
			]);
			if (workflow.rows.length === 0) return { status: "not_found" };
			if (workflow.rows[0].archived_at !== null) return { status: "archived" };

			const saved = await client.query<{ revision: number; updated_at: Date }>(
				`
				UPDATE workflow_drafts
				SET definition_json = $2::jsonb || jsonb_build_object('id', workflow_id, 'version', 0),
					revision = revision + 1,
					updated_at = NOW()
				WHERE workflow_id = $1 AND revision = $3
				RETURNING revision, updated_at
				`,
				[workflowId, toJson(params.definition), params.revision],
			);
			if (saved.rows.length > 0) {
				return { status: "saved", revision: saved.rows[0].revision, updatedAt: saved.rows[0].updated_at };
			}

			// A new statement, so it sees a save that committed while the update above was waiting for it.
			const current = await client.query<{ revision: number }>("SELECT revision FROM workflow_drafts WHERE workflow_id = $1", [workflowId]);
			if (current.rows.length === 0) {
				throw new Error(`Workflow ${workflowId} has no draft`);
			}
			return { status: "conflict", currentRevision: current.rows[0].revision };
		});
	}

	// --- Publishing and versions ---
	//
	// A version is a copy of the draft that does not change afterwards. Versions
	// are numbered from 1 within their workflow, and the stored definition of
	// each carries that number as its `version`.

	/**
	 * Publishes the draft as the next version, provided the workflow is not
	 * archived, the draft is at the revision the caller names (if it names
	 * one), and the validator finds nothing wrong with it. The checks are made
	 * in that order. Nothing is written otherwise, and the result says why.
	 *
	 * The workflow row stays locked until the transaction ends. Publishes of
	 * one workflow therefore run one after the other, and each takes the number
	 * after the last. A save holds the same row shared, so it is either through
	 * before the draft is read here or starts after the version is written:
	 * the draft that was validated is the draft that is copied. The lock is the
	 * one an update of the row takes (FOR NO KEY UPDATE), which does not hold
	 * up inserts that only refer to the workflow, such as a run being started.
	 *
	 * Only the version is written. The draft keeps its revision, and the
	 * workflow its updated_at.
	 */
	async publishDraft<TProblem>(ownerId: string, workflowId: string, params: PublishDraftParams<TProblem>): Promise<PublishDraftResult<TProblem>> {
		return this.asUser(ownerId, async (client) => {
			const workflow = await client.query<{ archived_at: Date | null }>(
				"SELECT archived_at FROM workflows WHERE id = $2 AND owner_id = $1 FOR NO KEY UPDATE",
				[ownerId, workflowId],
			);
			if (workflow.rows.length === 0) return { status: "not_found" };
			if (workflow.rows[0].archived_at !== null) return { status: "archived" };

			const draft = await client.query<{ definition_json: unknown; revision: number }>(
				"SELECT definition_json, revision FROM workflow_drafts WHERE workflow_id = $1",
				[workflowId],
			);
			if (draft.rows.length === 0) {
				throw new Error(`Workflow ${workflowId} has no draft`);
			}
			const { definition_json: definition, revision } = draft.rows[0];
			if (params.revision !== undefined && params.revision !== revision) {
				return { status: "conflict", currentRevision: revision };
			}

			const errors = await params.validate(definition, this.credentialLocker(client, ownerId));
			if (errors.length > 0) return { status: "invalid", errors };

			// Copied in SQL, so the version is the draft exactly as it is stored.
			// published_at is the time of this statement. The column default is the
			// time the transaction started, and a publish that waited for the lock
			// would be dated before the version it follows.
			const published = await client.query<{ version: number; published_at: Date }>(
				`
				INSERT INTO workflow_versions (workflow_id, owner_id, version, definition_json, published_at)
				SELECT d.workflow_id, $2::uuid, n.version, d.definition_json || jsonb_build_object('version', n.version), clock_timestamp()
				FROM workflow_drafts d,
					(SELECT COALESCE(MAX(version), 0) + 1 AS version FROM workflow_versions WHERE workflow_id = $1) n
				WHERE d.workflow_id = $1
				RETURNING version, published_at
				`,
				[workflowId, ownerId],
			);

			return { status: "published", version: published.rows[0].version, publishedAt: published.rows[0].published_at };
		});
	}

	/**
	 * One page of the versions of a workflow, newest first, without their
	 * definitions. Returns null if the user has no such workflow.
	 *
	 * Paged by keyset on the version number: the next page starts below the
	 * last version of this one, so a version published in the meantime neither
	 * repeats a row nor hides one.
	 */
	async listVersions(ownerId: string, workflowId: string, params: ListVersionsParams): Promise<VersionPage | null> {
		if (!Number.isInteger(params.limit) || params.limit < 1) {
			throw new RangeError(`limit must be a positive integer, got ${params.limit}`);
		}

		// One statement answers both questions: no row means no such workflow, and
		// a workflow without versions on this page comes back as one row without a version.
		// One version more than asked for tells whether there is a next page.
		const result = await this.asUser(ownerId, (client) =>
			client.query<{ version: number | null; published_at: Date }>(
				`
				SELECT v.version, COALESCE(v.published_at, w.created_at) AS published_at
				FROM workflows w
				LEFT JOIN LATERAL (
					SELECT version, published_at
					FROM workflow_versions
					WHERE workflow_id = w.id AND ($4::integer IS NULL OR version < $4::integer)
					ORDER BY version DESC
					LIMIT $3
				) v ON true
				WHERE w.id = $2 AND w.owner_id = $1
				ORDER BY v.version DESC
				`,
				[ownerId, workflowId, params.limit + 1, params.after ?? null],
			),
		);
		if (result.rows.length === 0) return null;

		const found = result.rows.flatMap((row) => (row.version === null ? [] : [{ version: row.version, publishedAt: row.published_at }]));
		const versions = found.slice(0, params.limit);

		return { versions, next: found.length > params.limit ? versions[versions.length - 1].version : null };
	}

	/** One version with its definition. Returns null if the workflow has no such version, or the user no such workflow. */
	async getVersion(ownerId: string, workflowId: string, version: number): Promise<VersionRecord | null> {
		const result = await this.asUser(ownerId, (client) =>
			client.query<{ version: number; definition_json: unknown; published_at: Date }>(
				`
				SELECT v.version, v.definition_json, COALESCE(v.published_at, w.created_at) AS published_at
				FROM workflow_versions v
				JOIN workflows w ON w.id = v.workflow_id
				WHERE w.id = $2 AND w.owner_id = $1 AND v.version = $3
				`,
				[ownerId, workflowId, version],
			),
		);

		const row = result.rows[0];
		return row ? { version: row.version, publishedAt: row.published_at, definition: row.definition_json } : null;
	}

	// --- Starting runs ---
	//
	// The three starts of the API: a published version, the draft, and a run
	// again. Each is one transaction and makes its checks in a fixed order;
	// nothing is written unless a run is started, and the result says why not.
	//
	// All three hold the workflow row shared until they commit. An archive, a
	// restore, or a publish in progress is therefore waited for, and none of
	// them gets in between the checks and the run. Starts and draft saves take
	// the same lock and do not wait for each other.
	//
	// An idempotency key belongs to the workflow, whichever of the three starts
	// used it. A key that already started a run gets that run back, before the
	// state of the workflow is looked at: the caller is asking again about a
	// start that went through. A start that is refused does not keep its key.

	/**
	 * Starts a run of a published version: the one named, or the latest.
	 * Checks, in order: the workflow is not archived, it has a version, it has
	 * the version that is named, `findTrigger` names a node.
	 */
	async startRun(ownerId: string, workflowId: string, params: StartRunParams): Promise<StartRunResult> {
		return this.asUser(ownerId, async (client) => {
			const workflow = await client.query<{ archived_at: Date | null }>("SELECT archived_at FROM workflows WHERE id = $2 AND owner_id = $1 FOR SHARE", [
				ownerId,
				workflowId,
			]);
			if (workflow.rows.length === 0) return { status: "not_found" };

			const repeated = await this.findRunOfKey(client, workflowId, API_DELIVERY_SOURCE, params.idempotencyKey);
			if (repeated) return { status: "repeated", run: repeated };

			if (workflow.rows[0].archived_at !== null) return { status: "archived" };

			const version = await client.query<{ id: string; definition_json: unknown }>(
				`
				SELECT id, definition_json
				FROM workflow_versions
				WHERE workflow_id = $1 AND ($2::integer IS NULL OR version = $2::integer)
				ORDER BY version DESC
				LIMIT 1
				`,
				[workflowId, params.version ?? null],
			);
			if (version.rows.length === 0) {
				if (params.version === undefined) return { status: "not_published" };
				const any = await client.query("SELECT 1 FROM workflow_versions WHERE workflow_id = $1 LIMIT 1", [workflowId]);
				return { status: any.rows.length === 0 ? "not_published" : "version_not_found" };
			}

			const triggerNodeId = params.findTrigger(version.rows[0].definition_json);
			if (triggerNodeId === null) return { status: "trigger_refused" };

			const key = await this.claimKey(client, ownerId, workflowId, API_DELIVERY_SOURCE, params.idempotencyKey);
			if ("taken" in key) return { status: "repeated", run: key.taken };

			const { runId } = await this.insertRun(client, {
				ownerId,
				workflowId,
				workflowVersionId: version.rows[0].id,
				triggerNodeId,
				triggerSource: "manual",
				payload: params.payload,
				deliveryId: key.deliveryId,
			});
			return { status: "started", run: { id: runId, status: "queued", mode: "published" } };
		});
	}

	/**
	 * Starts a test run: copies the draft into a snapshot and runs that copy,
	 * so the run is not affected by what is saved afterwards. Checks, in order:
	 * the workflow is not archived, the draft is at the revision the caller
	 * names (if it names one), the validator finds nothing wrong with it.
	 *
	 * The draft row is held shared from the moment it is read. A save in
	 * progress is waited for, and a save cannot change the draft between its
	 * validation and its copy. Test runs do not wait for each other.
	 */
	async createTestRun<TProblem>(ownerId: string, workflowId: string, params: CreateTestRunParams<TProblem>): Promise<CreateTestRunResult<TProblem>> {
		return this.asUser(ownerId, async (client) => {
			const workflow = await client.query<{ archived_at: Date | null }>("SELECT archived_at FROM workflows WHERE id = $2 AND owner_id = $1 FOR SHARE", [
				ownerId,
				workflowId,
			]);
			if (workflow.rows.length === 0) return { status: "not_found" };

			const repeated = await this.findRunOfKey(client, workflowId, API_DELIVERY_SOURCE, params.idempotencyKey);
			if (repeated) return { status: "repeated", run: repeated };

			if (workflow.rows[0].archived_at !== null) return { status: "archived" };

			const draft = await client.query<{ definition_json: unknown; revision: number }>(
				"SELECT definition_json, revision FROM workflow_drafts WHERE workflow_id = $1 FOR SHARE",
				[workflowId],
			);
			if (draft.rows.length === 0) {
				throw new Error(`Workflow ${workflowId} has no draft`);
			}
			const { definition_json: definition, revision } = draft.rows[0];
			if (params.revision !== undefined && params.revision !== revision) {
				return { status: "conflict", currentRevision: revision };
			}

			const errors = await params.validate(definition, this.credentialLocker(client, ownerId));
			if (errors.length > 0) return { status: "invalid", errors };
			const triggerNodeId = params.findTrigger(definition);

			const key = await this.claimKey(client, ownerId, workflowId, API_DELIVERY_SOURCE, params.idempotencyKey);
			if ("taken" in key) return { status: "repeated", run: key.taken };

			// Copied in SQL, so the snapshot is the draft exactly as it is stored.
			const snapshot = await client.query<{ id: string }>(
				"INSERT INTO draft_snapshots (workflow_id, owner_id, definition_json) SELECT workflow_id, $2::uuid, definition_json FROM workflow_drafts WHERE workflow_id = $1 RETURNING id",
				[workflowId, ownerId],
			);

			const { runId } = await this.insertRun(client, {
				ownerId,
				workflowId,
				draftSnapshotId: snapshot.rows[0].id,
				triggerNodeId,
				triggerSource: "test",
				payload: params.payload,
				deliveryId: key.deliveryId,
			});
			return { status: "started", run: { id: runId, status: "queued", mode: "test" } };
		});
	}

	/**
	 * Starts a run with the payload of a run that is over, and records which
	 * run it repeats. `same` runs what that run executed: its version, or for a
	 * test run its snapshot, and the new run is then a test run too. `latest`
	 * runs the latest published version. Checks, in order: the workflow is not
	 * archived, the run is finished, and for `latest` the workflow has a version.
	 *
	 * The run that is repeated is not locked and not changed. A finished run
	 * does not become unfinished, and nothing deletes a run.
	 */
	async rerunRun(ownerId: string, runId: string, params: RerunRunParams): Promise<RerunRunResult> {
		return this.asUser(ownerId, async (client) => {
			const workflow = await client.query<{ id: string; archived_at: Date | null }>(
				"SELECT id, archived_at FROM workflows WHERE id = (SELECT workflow_id FROM runs WHERE id = $2) AND owner_id = $1 FOR SHARE",
				[ownerId, runId],
			);
			if (workflow.rows.length === 0) return { status: "not_found" };
			const workflowId = workflow.rows[0].id;

			const repeated = await this.findRunOfKey(client, workflowId, API_DELIVERY_SOURCE, params.idempotencyKey);
			if (repeated) return { status: "repeated", run: repeated };

			if (workflow.rows[0].archived_at !== null) return { status: "archived" };

			// Read after the lock was granted, so a run that finished while this start waited is seen as finished.
			const original = await client.query<Pick<Run, "status" | "workflow_version_id" | "draft_snapshot_id">>(
				"SELECT status, workflow_version_id, draft_snapshot_id FROM runs WHERE id = $1",
				[runId],
			);
			if (original.rows.length === 0) return { status: "not_found" };
			if (!isFinished(original.rows[0].status)) return { status: "not_finished" };

			let source: { workflowVersionId: string } | { draftSnapshotId: string };
			let definition: unknown;
			if (params.version === "same" && original.rows[0].draft_snapshot_id !== null) {
				const snapshot = await client.query<{ definition_json: unknown }>("SELECT definition_json FROM draft_snapshots WHERE id = $1", [
					original.rows[0].draft_snapshot_id,
				]);
				source = { draftSnapshotId: original.rows[0].draft_snapshot_id };
				definition = snapshot.rows[0].definition_json;
			} else {
				const version = await client.query<{ id: string; definition_json: unknown }>(
					`
					SELECT id, definition_json
					FROM workflow_versions
					WHERE workflow_id = $1 AND ($2::uuid IS NULL OR id = $2::uuid)
					ORDER BY version DESC
					LIMIT 1
					`,
					[workflowId, params.version === "same" ? original.rows[0].workflow_version_id : null],
				);
				// Only for `latest`: the version of a run cannot be missing, the run refers to it.
				if (version.rows.length === 0) return { status: "not_published" };
				source = { workflowVersionId: version.rows[0].id };
				definition = version.rows[0].definition_json;
			}

			const triggerNodeId = params.findTrigger(definition);

			const key = await this.claimKey(client, ownerId, workflowId, API_DELIVERY_SOURCE, params.idempotencyKey);
			if ("taken" in key) return { status: "repeated", run: key.taken };

			const created = await this.insertRun(client, { ownerId, workflowId, ...source, rerunOfRunId: runId, triggerNodeId, triggerSource: "rerun", deliveryId: key.deliveryId });
			return { status: "started", run: { id: created.runId, status: "queued", mode: "draftSnapshotId" in source ? "test" : "published" } };
		});
	}

	/**
	 * Asks for a run to be canceled. A run that has succeeded or failed is
	 * refused. Otherwise the time of the request is recorded, once: a repeated
	 * cancel keeps the first time.
	 *
	 * What nobody is working on is closed at once (see settleUnfinishedSteps):
	 * a step that never ran becomes skipped, and a step that is waiting for a
	 * retry, or whose worker let its lease run out, has failed for good. If no
	 * job is left after that the run is canceled in this transaction.
	 *
	 * A job with a live lease is left to its worker, which hears of the
	 * request when it next renews the lease (renewLease) and stops the node.
	 * The run keeps its status until that worker's next write (beginAttempt,
	 * completeStep, or failStep), which is where it becomes canceled. If the
	 * worker is gone, that write never comes: once the lease has ended, the
	 * worker that claims the job, or a repeated cancel, ends the run instead.
	 *
	 * The workflow is not locked and may be archived: stopping a run stays
	 * possible. Lock order is run, then jobs, as for a worker's writes.
	 */
	async cancelRun(ownerId: string, runId: string): Promise<CancelRunResult> {
		return this.asUser(ownerId, async (client) => {
			const locked = await client.query<Pick<Run, "status">>(
				`
				SELECT r.status
				FROM runs r
				JOIN workflows w ON w.id = r.workflow_id
				WHERE r.id = $2 AND w.owner_id = $1
				FOR UPDATE OF r
				`,
				[ownerId, runId],
			);
			if (locked.rows.length === 0) return { status: "not_found" };

			const { status } = locked.rows[0];
			if (status === "succeeded" || status === "failed") return { status: "finished", runStatus: status };

			// A canceled run has no job left, and nothing about it changes.
			if (status !== "canceled") {
				await client.query("UPDATE runs SET cancellation_requested_at = COALESCE(cancellation_requested_at, NOW()) WHERE id = $1", [runId]);
				await this.stopCanceledRun(client, runId);
			}

			const run = await client.query<RunRecordRow>(
				`
				SELECT ${RUN_RECORD_COLUMNS}
				FROM runs r
				JOIN workflows w ON w.id = r.workflow_id
				LEFT JOIN workflow_versions v ON v.id = r.workflow_version_id
				WHERE r.id = $1
				`,
				[runId],
			);
			return { status: "accepted", run: toRunRecord(run.rows[0]) };
		});
	}

	// --- Reading runs ---
	//
	// A run belongs to the user its workflow belongs to. Every method below
	// takes that user's id first and treats a run of someone else as one that
	// does not exist. Each reads with one statement: what it returns is the run
	// at one moment, also while a worker is writing to it.

	/**
	 * One page of a user's runs across all their workflows, newest first. The
	 * runs of archived workflows are part of it. Every filter that is given
	 * narrows the list.
	 *
	 * Paged by keyset on (created_at, id), like the workflow list. With
	 * `workflowId` that is the order of idx_runs_workflow_created, and without
	 * it the order of idx_runs_owner_created. The owner in the filter is the
	 * run's own (migration 006), which is what lets that index be used.
	 */
	async listRuns(ownerId: string, params: ListRunsParams): Promise<RunPage> {
		if (!Number.isInteger(params.limit) || params.limit < 1) {
			throw new RangeError(`limit must be a positive integer, got ${params.limit}`);
		}

		// One row more than asked for tells whether there is a next page.
		const values: unknown[] = [ownerId, params.limit + 1];
		const conditions: string[] = [];
		const value = (given: unknown): string => `$${values.push(given)}`;

		if (params.workflowId !== undefined) conditions.push(`r.workflow_id = ${value(params.workflowId)}::uuid`);
		if (params.status !== undefined) conditions.push(`r.status = ${value(params.status)}`);
		if (params.mode !== undefined) conditions.push(`(r.draft_snapshot_id IS NOT NULL) = ${value(params.mode === "test")}::boolean`);
		if (params.createdAfter !== undefined) conditions.push(`r.created_at >= ${value(params.createdAfter)}::timestamptz`);
		if (params.createdBefore !== undefined) conditions.push(`r.created_at < ${value(params.createdBefore)}::timestamptz`);
		if (params.after) conditions.push(`(r.created_at, r.id) < (${value(params.after.createdAt)}::timestamptz, ${value(params.after.id)}::uuid)`);

		const result = await this.asUser(ownerId, (client) =>
			client.query<RunRecordRow & { cursor_created_at: string }>(
				`
				SELECT ${RUN_RECORD_COLUMNS},
					to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
				FROM runs r
				JOIN workflows w ON w.id = r.workflow_id
				LEFT JOIN workflow_versions v ON v.id = r.workflow_version_id
				WHERE ${["r.owner_id = $1", ...conditions].join(" AND ")}
				ORDER BY r.created_at DESC, r.id DESC
				LIMIT $2
				`,
				values,
			),
		);

		const rows = result.rows.slice(0, params.limit);
		const last = rows[rows.length - 1];

		return {
			runs: rows.map(toRunRecord),
			next: result.rows.length > params.limit ? { createdAt: last.cursor_created_at, id: last.id } : null,
		};
	}

	/**
	 * One run with what it was started with, what its End steps produced so
	 * far, and, once it has failed, the step whose failure ended it. Returns
	 * null if the user has no such run.
	 *
	 * A failed run can hold several failed steps: the one that ended the run,
	 * and the ones that were unfinished then and were closed with it. The one
	 * that ended it is the one whose last attempt failed for good at the moment
	 * the run finished (both are written in one transaction, with one clock
	 * reading) and was not abandoned. For rows a worker would not have written,
	 * a step whose last attempt failed for good comes before one whose did not,
	 * and then the one whose attempt finished first.
	 */
	async getRun(ownerId: string, runId: string): Promise<RunDetail | null> {
		const result = await this.asUser(ownerId, (client) =>
			client.query<
				RunRecordRow & {
					trigger_payload_json: unknown;
					outputs: RunOutput[];
					failed_step_id: string | null;
					failed_node_id: string;
					failed_node_name: string | null;
					failed_node_kind: string | null;
					failed_error_code: string | null;
					failed_error: string | null;
				}
			>(
				`
				WITH run AS (${OWNED_RUN}),
				node AS (${RUN_NODES})
				SELECT run.id, run.workflow_id, run.workflow_name, run.version, run.is_test, run.status, run.rerun_of_run_id,
					run.created_at, run.started_at, run.finished_at, run.cancellation_requested_at, run.trigger_payload_json,
					(
						SELECT COALESCE(
							jsonb_agg(jsonb_build_object('nodeId', s.node_id, 'nodeName', n.name, 'output', s.output_json) ORDER BY s.created_at, s.id),
							'[]'::jsonb
						)
						FROM step_executions s
						JOIN node n ON n.id = s.node_id
						WHERE s.run_id = run.id AND s.status = 'succeeded' AND n.kind = $3
					) AS outputs,
					f.id AS failed_step_id, f.node_id AS failed_node_id, f.node_name AS failed_node_name, f.node_kind AS failed_node_kind,
					f.error_code AS failed_error_code, f.error AS failed_error
				FROM run
				LEFT JOIN LATERAL (
					SELECT s.id, s.node_id, n.name AS node_name, n.kind AS node_kind, a.error_code, a.error
					FROM step_executions s
					LEFT JOIN node n ON n.id = s.node_id
					LEFT JOIN LATERAL (
						SELECT status, error, error_code, finished_at
						FROM step_attempts
						WHERE step_execution_id = s.id
						ORDER BY attempt_no DESC
						LIMIT 1
					) a ON true
					WHERE s.run_id = run.id AND s.status = 'failed_terminal'
					ORDER BY
						COALESCE(a.status = 'failed_terminal' AND a.finished_at = run.finished_at AND a.error_code IS DISTINCT FROM $4, false) DESC,
						COALESCE(a.status = 'failed_terminal', false) DESC,
						a.finished_at NULLS LAST,
						s.created_at,
						s.id
					LIMIT 1
				) f ON run.status = 'failed'
				`,
				[ownerId, runId, END_NODE_KIND, ABANDONED_CODE],
			),
		);

		const row = result.rows[0];
		if (!row) return null;

		return {
			...toRunRecord(row),
			// SQL NULL (no payload) and JSON null are both null here.
			payload: row.trigger_payload_json ?? null,
			outputs: row.outputs,
			failedStep:
				row.failed_step_id === null
					? null
					: {
							id: row.failed_step_id,
							nodeId: row.failed_node_id,
							nodeName: row.failed_node_name,
							nodeKind: row.failed_node_kind,
							errorCode: row.failed_error_code,
							error: row.failed_error,
						},
		};
	}

	/**
	 * All the steps of a run in the order they were created, each with its
	 * attempts and the name and kind of its node, without inputs and outputs.
	 * Steps that were created together (the ones that follow one step) keep the
	 * same order among themselves from one call to the next. Returns null if
	 * the user has no such run.
	 */
	async listSteps(ownerId: string, runId: string): Promise<StepRecord[] | null> {
		const steps = await this.readSteps(ownerId, runId, null);
		return steps && steps.map(({ step }) => step);
	}

	/**
	 * One step with its input and output. Returns null if the run has no such
	 * step, or the user no such run: `getRun` tells the two apart.
	 */
	async getStep(ownerId: string, runId: string, stepId: string): Promise<StepDetail | null> {
		const found = (await this.readSteps(ownerId, runId, stepId))?.[0];
		return found ? { ...found.step, input: found.input, output: found.output } : null;
	}

	/**
	 * One page of the log of a run, oldest record first: what the nodes of its
	 * steps logged and what the worker decided about each attempt (decision
	 * F22). Every filter that is given narrows the list. Returns null if the
	 * user has no such run; a run that has logged nothing has an empty page.
	 *
	 * Paged by keyset on the id, the order of idx_step_logs_run: the next page
	 * starts after the last record of this one. A run that is still executing
	 * adds records at the end, so a reader that keeps the last `next` it was
	 * given reads on from there.
	 */
	async listRunLogs(ownerId: string, runId: string, params: ListRunLogsParams): Promise<StepLogPage | null> {
		if (!Number.isInteger(params.limit) || params.limit < 1) {
			throw new RangeError(`limit must be a positive integer, got ${params.limit}`);
		}

		// One row more than asked for tells whether there is a next page.
		const values: unknown[] = [ownerId, runId, params.limit + 1];
		const conditions: string[] = [];
		const value = (given: unknown): string => `$${values.push(given)}`;

		if (params.stepId !== undefined) conditions.push(`l.step_execution_id = ${value(params.stepId)}::uuid`);
		if (params.level !== undefined) conditions.push(`l.level = ANY(${value(LOG_LEVELS.slice(LOG_LEVELS.indexOf(params.level)))}::text[])`);
		if (params.after !== undefined) conditions.push(`l.id > ${value(params.after)}::bigint`);

		// A run without a record to return still comes back as one row, without a record.
		const result = await this.asUser(ownerId, (client) =>
			client.query<{
				id: string | null;
				step_execution_id: string;
				attempt_no: number;
				source: StepLog["source"];
				level: LogLevel;
				message: string;
				data: unknown;
				created_at: Date;
			}>(
				`
				WITH run AS (SELECT r.id FROM runs r WHERE r.id = $2 AND r.owner_id = $1)
				SELECT l.id, l.step_execution_id, l.attempt_no, l.source, l.level, l.message, l.data, l.created_at
				FROM run
				LEFT JOIN LATERAL (
					SELECT l.id, l.step_execution_id, l.attempt_no, l.source, l.level, l.message, l.data, l.created_at
					FROM step_logs l
					WHERE ${["l.run_id = run.id", "l.owner_id = $1", ...conditions].join(" AND ")}
					ORDER BY l.id
					LIMIT $3
				) l ON true
				ORDER BY l.id
				`,
				values,
			),
		);

		if (result.rows.length === 0) return null;

		const found = result.rows.filter((row) => row.id !== null);
		const rows = found.slice(0, params.limit);

		return {
			logs: rows.map((row) => ({
				id: row.id as string,
				stepId: row.step_execution_id,
				attemptNo: row.attempt_no,
				source: row.source,
				level: row.level,
				message: row.message,
				// SQL NULL (no data) is null here.
				data: row.data ?? null,
				createdAt: row.created_at,
			})),
			next: found.length > params.limit ? (rows[rows.length - 1].id as string) : null,
		};
	}

	// --- Credentials ---
	//
	// A credential belongs to one user, as a workflow does: every method takes
	// that user's id first, and another user's credential does not exist.
	//
	// --- Webhooks (decisions F31 to F33) ---

	/**
	 * Makes the webhook of a workflow, or makes its token anew: the hash of
	 * the token is stored, never the token. A webhook that exists keeps its
	 * secret and the time it was made. Returns null if the user has no such
	 * workflow.
	 *
	 * The workflow's row is locked first, so that two calls at the same moment
	 * make one webhook: the second finds the first one's row and replaces its token.
	 */
	async setWebhookToken(ownerId: string, workflowId: string, tokenHash: string): Promise<{ createdAt: Date; rotatedAt: Date } | null> {
		return this.asUser(ownerId, async (client) => {
			const workflow = await client.query("SELECT 1 FROM workflows WHERE id = $2 AND owner_id = $1 FOR NO KEY UPDATE", [ownerId, workflowId]);
			if (workflow.rows.length === 0) return null;

			const rotated = await client.query<{ created_at: Date; rotated_at: Date }>(
				"UPDATE webhooks SET token_hash = $3, rotated_at = NOW() WHERE workflow_id = $2 AND owner_id = $1 RETURNING created_at, rotated_at",
				[ownerId, workflowId, tokenHash],
			);
			const row =
				rotated.rows[0] ??
				(await client.query<{ created_at: Date; rotated_at: Date }>("INSERT INTO webhooks (workflow_id, owner_id, token_hash) VALUES ($2, $1, $3) RETURNING created_at, rotated_at", [ownerId, workflowId, tokenHash])).rows[0];
			return { createdAt: row.created_at, rotatedAt: row.rotated_at };
		});
	}

	/** Stores the signing secret of a workflow's webhook, with the time (decision F32). A webhook has to exist: a secret goes with a token. */
	async setWebhookSecret(ownerId: string, workflowId: string, secret: string): Promise<SetWebhookSecretResult> {
		return this.asUser(ownerId, async (client) => {
			const set = await client.query<{ secret_set_at: Date }>(
				"UPDATE webhooks SET signing_secret = $3, secret_set_at = NOW() WHERE workflow_id = $2 AND owner_id = $1 RETURNING secret_set_at",
				[ownerId, workflowId, secret],
			);
			if (set.rows[0]) return { status: "set", secretSetAt: set.rows[0].secret_set_at };

			const workflow = await client.query("SELECT 1 FROM workflows WHERE id = $2 AND owner_id = $1", [ownerId, workflowId]);
			return { status: workflow.rows.length === 0 ? "not_found" : "no_webhook" };
		});
	}

	/** Removes the signing secret of a workflow's webhook. Nothing to remove is no error; a workflow the user does not have is. */
	async clearWebhookSecret(ownerId: string, workflowId: string): Promise<ClearWebhookSecretResult> {
		return this.asUser(ownerId, async (client) => {
			const workflow = await client.query("SELECT 1 FROM workflows WHERE id = $2 AND owner_id = $1", [ownerId, workflowId]);
			if (workflow.rows.length === 0) return { status: "not_found" };

			await client.query("UPDATE webhooks SET signing_secret = NULL, secret_set_at = NULL WHERE workflow_id = $2 AND owner_id = $1", [ownerId, workflowId]);
			return { status: "cleared" };
		});
	}

	/**
	 * The workflow of a webhook token, its owner, and its signing secret, or
	 * null for a hash nobody has (decision F31). For the receiver, which has no
	 * user yet: the function of migration 014 answers one row, as
	 * `login_lookup` does for a login, and no user is stated.
	 */
	async lookupWebhook(tokenHash: string): Promise<WebhookLookup | null> {
		const result = await this.pool.query<{ workflow_id: string; owner_id: string; signing_secret: string | null }>("SELECT workflow_id, owner_id, signing_secret FROM webhook_lookup($1)", [tokenHash]);

		const row = result.rows[0];
		return row ? { workflowId: row.workflow_id, ownerId: row.owner_id, signingSecret: row.signing_secret } : null;
	}

	/**
	 * Starts a run from a webhook request (decision F33): of the latest
	 * published version, as the owner of the workflow, marked as started by a
	 * webhook. Checks, in order: the workflow is the owner's and has a version;
	 * what the receiver decides from that version (the trigger is a webhook,
	 * the signature holds); a delivery that was handled before, which gets its
	 * run whatever the state of the workflow is now; the workflow is not
	 * archived and not switched off; the limits of F10.
	 *
	 * The limits are counted in this transaction, under a shared lock on the
	 * workflow: starts at the same moment count each other's run only once it
	 * is committed, so they can pass a limit by a few.
	 */
	async startWebhookRun(ownerId: string, workflowId: string, params: StartWebhookRunParams): Promise<StartWebhookRunResult> {
		return this.asUser(ownerId, async (client) => {
			const workflow = await client.query<{ archived_at: Date | null; active: boolean }>("SELECT archived_at, active FROM workflows WHERE id = $2 AND owner_id = $1 FOR SHARE", [
				ownerId,
				workflowId,
			]);
			if (workflow.rows.length === 0) return { status: "not_found" };

			const version = await client.query<{ id: string; definition_json: unknown }>("SELECT id, definition_json FROM workflow_versions WHERE workflow_id = $1 ORDER BY version DESC LIMIT 1", [workflowId]);
			if (version.rows.length === 0) return { status: "not_published" };

			const plan = params.prepare(version.rows[0].definition_json);
			if ("refused" in plan) return { status: plan.refused };

			const repeated = await this.findRunOfKey(client, workflowId, WEBHOOK_DELIVERY_SOURCE, plan.deliveryId);
			if (repeated) return { status: "repeated", run: repeated };

			if (workflow.rows[0].archived_at !== null) return { status: "archived" };
			if (!workflow.rows[0].active) return { status: "inactive" };

			const limit = await client.query<{ recent: number; wait_seconds: number | null; unfinished: number }>(
				`
				SELECT
					count(*) FILTER (WHERE created_at > NOW() - interval '1 minute')::int AS recent,
					CEIL(EXTRACT(EPOCH FROM (MIN(created_at) FILTER (WHERE created_at > NOW() - interval '1 minute') + interval '1 minute' - NOW())))::int AS wait_seconds,
					count(*) FILTER (WHERE status = ANY($3))::int AS unfinished
				FROM runs
				WHERE workflow_id = $1 AND trigger_source = $2
				`,
				[workflowId, WEBHOOK_DELIVERY_SOURCE, UNFINISHED_RUN_STATUSES],
			);
			const { recent, wait_seconds: waitSeconds, unfinished } = limit.rows[0];
			if (recent >= params.limits.runsPerMinute) return { status: "rate_limited", retryAfterSeconds: Math.max(1, waitSeconds ?? 1) };
			if (unfinished >= params.limits.maxUnfinishedRuns) return { status: "rate_limited", retryAfterSeconds: UNFINISHED_RETRY_AFTER_SECONDS };

			const key = await this.claimKey(client, ownerId, workflowId, WEBHOOK_DELIVERY_SOURCE, plan.deliveryId);
			if ("taken" in key) return { status: "repeated", run: key.taken };

			const { runId } = await this.insertRun(client, {
				ownerId,
				workflowId,
				workflowVersionId: version.rows[0].id,
				triggerNodeId: plan.triggerNodeId,
				triggerSource: "webhook",
				payload: plan.payload,
				deliveryId: key.deliveryId,
			});
			return { status: "started", run: { id: runId, status: "queued", mode: "published" } };
		});
	}

	// The secret arrives sealed and is never read back. The API's role cannot
	// select `encrypted_secret` (migration 012), so a statement here names the
	// columns it wants and never the whole row: `SELECT *` and `RETURNING *`
	// are refused by the database.

	/** A user's credentials, by name. Not paged: a user has few. */
	async listCredentials(ownerId: string): Promise<CredentialRecord[]> {
		const result = await this.asUser(ownerId, (client) =>
			client.query<CredentialRecordRow>(`SELECT ${CREDENTIAL_RECORD_COLUMNS} FROM credentials WHERE owner_id = $1 ORDER BY name`, [ownerId]),
		);

		return result.rows.map(toCredentialRecord);
	}

	/**
	 * Writes a credential, unless the user has one of that name.
	 *
	 * One statement. Of two calls with one name at the same moment, the second
	 * waits for the first and then writes nothing: the unique constraint on
	 * (owner_id, name) decides, not a look at the table before.
	 */
	async createCredential(ownerId: string, params: CreateCredentialParams): Promise<CreateCredentialResult> {
		const result = await this.asUser(ownerId, (client) =>
			client.query<CredentialRecordRow>(
				`
				INSERT INTO credentials (id, owner_id, name, kind, allowed_hosts, key_id, encrypted_secret)
				VALUES ($2, $1, $3, $4, $5, $6, $7)
				ON CONFLICT (owner_id, name) DO NOTHING
				RETURNING ${CREDENTIAL_RECORD_COLUMNS}
				`,
				[ownerId, params.id, params.name, params.kind, params.allowedHosts, params.keyId, params.encryptedSecret],
			),
		);

		return result.rows[0] ? { status: "created", credential: toCredentialRecord(result.rows[0]) } : { status: "name_taken" };
	}

	/**
	 * Replaces the secret of a credential, and with it the hosts and the key it
	 * is sealed for. Returns null if the user has no such credential, without
	 * calling `change`.
	 *
	 * `change` is handed the credential as it is and answers what to write. The
	 * row is locked from the read to the write: the secret is sealed for the
	 * row that was read, and that row is the one written. If `change` throws,
	 * nothing is written. It runs inside the transaction and should be quick.
	 */
	async updateCredential(
		ownerId: string,
		credentialId: string,
		change: (current: CredentialRecord) => CredentialChange | Promise<CredentialChange>,
	): Promise<CredentialRecord | null> {
		return this.asUser(ownerId, async (client) => {
			const current = await client.query<CredentialRecordRow>(`SELECT ${CREDENTIAL_RECORD_COLUMNS} FROM credentials WHERE id = $2 AND owner_id = $1 FOR UPDATE`, [
				ownerId,
				credentialId,
			]);
			if (current.rows.length === 0) return null;

			const next = await change(toCredentialRecord(current.rows[0]));

			const updated = await client.query<CredentialRecordRow>(
				`
				UPDATE credentials
				SET allowed_hosts = $3, key_id = $4, encrypted_secret = $5, updated_at = NOW()
				WHERE id = $2 AND owner_id = $1
				RETURNING ${CREDENTIAL_RECORD_COLUMNS}
				`,
				[ownerId, credentialId, next.allowedHosts, next.keyId, next.encryptedSecret],
			);
			return toCredentialRecord(updated.rows[0]);
		});
	}

	/**
	 * Removes a credential, unless the latest published version of one of the
	 * user's workflows that is not archived refers to it (decision C11): then
	 * nothing is removed and those workflows are answered. Older versions,
	 * drafts, the snapshots of test runs, and runs under way do not hold it.
	 *
	 * The row is locked `FOR UPDATE` before the versions are read, and a
	 * publish holds the credentials it names `FOR SHARE` while it writes its
	 * version (decision F29). So a publish that was first is seen, and the
	 * delete is refused; a publish that comes second finds no credential to
	 * lock, and its validator refuses it.
	 */
	async deleteCredential(ownerId: string, credentialId: string, params: DeleteCredentialParams): Promise<DeleteCredentialResult> {
		return this.asUser(ownerId, async (client) => {
			const credential = await client.query<{ name: string }>("SELECT name FROM credentials WHERE id = $2 AND owner_id = $1 FOR UPDATE", [ownerId, credentialId]);
			if (credential.rows.length === 0) return { status: "not_found" };
			const { name } = credential.rows[0];

			// The latest version of each workflow that is not archived; a workflow without a version has nothing that could refer to the credential.
			const latest = await client.query<{ id: string; name: string; version: number; definition_json: unknown }>(
				`
				SELECT w.id, w.name, v.version, v.definition_json
				FROM workflows w
				JOIN LATERAL (
					SELECT version, definition_json FROM workflow_versions WHERE workflow_id = w.id ORDER BY version DESC LIMIT 1
				) v ON true
				WHERE w.owner_id = $1 AND w.archived_at IS NULL
				ORDER BY w.name, w.id
				`,
				[ownerId],
			);

			const workflows: WorkflowInUse[] = [];
			for (const row of latest.rows) {
				if (params.credentialNamesIn(row.definition_json).includes(name)) {
					workflows.push({ id: row.id, name: row.name, version: row.version });
				}
			}
			if (workflows.length > 0) return { status: "in_use", name, workflows };

			await client.query("DELETE FROM credentials WHERE id = $2 AND owner_id = $1", [ownerId, credentialId]);
			return { status: "deleted" };
		});
	}

	/**
	 * The credential of this name among the credentials of the owner of this
	 * run, with its sealed secret, or null (decision F30). For the worker,
	 * which has no privilege on the table: the function of migration 013
	 * answers one row, for a run that exists.
	 */
	async credentialForRun(runId: string, name: string): Promise<RunCredential | null> {
		const result = await this.pool.query<{ id: string; owner_id: string; name: string; kind: CredentialKind; allowed_hosts: string[]; key_id: string; encrypted_secret: Buffer }>(
			"SELECT id, owner_id, name, kind, allowed_hosts, key_id, encrypted_secret FROM credential_for_run($1, $2)",
			[runId, name],
		);

		const row = result.rows[0];
		if (!row) return null;
		return { id: row.id, ownerId: row.owner_id, name: row.name, kind: row.kind, allowedHosts: row.allowed_hosts, keyId: row.key_id, encryptedSecret: row.encrypted_secret };
	}

	/** The `lockCredentials` a validator is handed: the user's credentials of the names it asks for, `FOR SHARE` in this transaction (decision F29). */
	private credentialLocker(client: PoolClient, ownerId: string): LockCredentials {
		return async (names) => {
			if (names.length === 0) return [];
			const result = await client.query<CredentialRecordRow>(
				`SELECT ${CREDENTIAL_RECORD_COLUMNS} FROM credentials WHERE owner_id = $1 AND name = ANY($2) ORDER BY name FOR SHARE`,
				[ownerId, [...names]],
			);
			return result.rows.map(toCredentialRecord);
		};
	}

	async close(): Promise<void> {
		await this.pool.end();
	}

	/**
	 * The steps of a run, or with `stepId` that one step of it. Inputs and
	 * outputs are read for one step only, and are null otherwise. Returns null
	 * if the user has no such run.
	 */
	private async readSteps(ownerId: string, runId: string, stepId: string | null): Promise<Array<{ step: StepRecord; input: unknown; output: unknown }> | null> {
		// One row per attempt, and one for a step without attempts. A run without
		// a step to return still comes back as one row, without a step.
		const result = await this.asUser(ownerId, (client) =>
			client.query<{
				id: string | null;
				node_id: string;
				node_name: string | null;
				node_kind: string | null;
				status: StepExecution["status"];
				created_at: Date;
				finished_at: Date | null;
				resume_at: Date | null;
				input_json: unknown;
				output_json: unknown;
				attempt_no: number | null;
				attempt_status: StepAttempt["status"];
				attempt_started_at: Date;
				attempt_finished_at: Date | null;
				error_code: string | null;
				error_category: ErrorCategory | null;
				error: string | null;
				retry_at: Date | null;
			}>(
				`
				WITH run AS (${OWNED_RUN}),
				node AS (${RUN_NODES})
				SELECT s.id, s.node_id, n.name AS node_name, n.kind AS node_kind, s.status,
					COALESCE(s.created_at, run.created_at) AS created_at,
					-- A step is written for the last time when it reaches its last status.
					CASE WHEN s.status IN ('succeeded', 'skipped', 'failed_terminal') THEN COALESCE(s.updated_at, s.created_at, run.created_at) END AS finished_at,
					s.resume_at,
					${stepId === null ? "NULL::jsonb AS input_json, NULL::jsonb AS output_json" : "s.input_json, s.output_json"},
					a.attempt_no, a.status AS attempt_status,
					COALESCE(a.started_at, a.created_at, s.created_at, run.created_at) AS attempt_started_at,
					a.finished_at AS attempt_finished_at, a.error_code, a.error_category, a.error, a.retry_at
				FROM run
				LEFT JOIN step_executions s ON s.run_id = run.id AND ($3::uuid IS NULL OR s.id = $3::uuid)
				LEFT JOIN node n ON n.id = s.node_id
				LEFT JOIN step_attempts a ON a.step_execution_id = s.id
				ORDER BY s.created_at, s.id, a.attempt_no
				`,
				[ownerId, runId, stepId],
			),
		);
		if (result.rows.length === 0) return null;

		const steps: Array<{ step: StepRecord; input: unknown; output: unknown }> = [];
		for (const row of result.rows) {
			if (row.id === null) continue;

			let step = steps[steps.length - 1]?.step;
			if (step?.id !== row.id) {
				step = {
					id: row.id,
					nodeId: row.node_id,
					nodeName: row.node_name,
					nodeKind: row.node_kind,
					status: row.status,
					createdAt: row.created_at,
					// The rows of a step come in the order of its attempts.
					startedAt: row.attempt_no === null ? null : row.attempt_started_at,
					finishedAt: row.finished_at,
					resumeAt: row.resume_at,
					attempts: [],
				};
				steps.push({ step, input: row.input_json ?? null, output: row.output_json ?? null });
			}

			if (row.attempt_no !== null) {
				step.attempts.push({
					attemptNo: row.attempt_no,
					status: row.attempt_status,
					startedAt: row.attempt_started_at,
					finishedAt: row.attempt_finished_at,
					errorCode: row.error_code,
					errorCategory: row.error_category,
					error: row.error,
					retryAt: row.retry_at,
				});
			}
		}
		return steps;
	}

	/** The run an idempotency key, or a webhook's delivery ID, of this workflow started, or null for a key that is new. */
	private async findRunOfKey(client: PoolClient, workflowId: string, source: string, key: string | undefined): Promise<StartedRun | null> {
		if (key === undefined) return null;

		const result = await client.query<{ id: string; status: Run["status"]; is_test: boolean }>(
			`
			SELECT r.id, r.status, r.draft_snapshot_id IS NOT NULL AS is_test
			FROM trigger_deliveries t
			JOIN runs r ON r.id = t.run_id
			WHERE t.workflow_id = $1 AND t.source = $2 AND t.delivery_id = $3
			`,
			[workflowId, source, key],
		);

		const row = result.rows[0];
		return row ? { id: row.id, status: row.status, mode: row.is_test ? "test" : "published" } : null;
	}

	/**
	 * Records an idempotency key for the run that is about to be created, and
	 * returns the row to point at that run. Called last, once nothing stands in
	 * the way of the run, so a start that is refused leaves no key behind.
	 *
	 * Two starts with the same key at the same moment both find the key new.
	 * The unique index then makes the second insert wait for the first start.
	 * If that one commits, the second inserts nothing and is `taken`: it gets
	 * the first one's run. If it rolls back, the second goes ahead.
	 */
	private async claimKey(
		client: PoolClient,
		ownerId: string,
		workflowId: string,
		source: string,
		key: string | undefined,
	): Promise<{ deliveryId: string | null } | { taken: StartedRun }> {
		if (key === undefined) return { deliveryId: null };

		const claimed = await client.query<{ id: string }>(
			`
			INSERT INTO trigger_deliveries (workflow_id, owner_id, source, delivery_id)
			VALUES ($1, $2, $3, $4)
			ON CONFLICT (workflow_id, source, delivery_id) DO NOTHING
			RETURNING id
			`,
			[workflowId, ownerId, source, key],
		);
		if (claimed.rows.length > 0) return { deliveryId: claimed.rows[0].id };

		// A new statement, so it sees the start that committed while the insert above was waiting for it.
		const taken = await this.findRunOfKey(client, workflowId, source, key);
		if (!taken) {
			throw new Error(`An idempotency key of workflow ${workflowId} is recorded without a run`);
		}
		return { taken };
	}

	/**
	 * Writes a queued run, the step for its trigger node, and the job for that
	 * step. The run's payload becomes the trigger step's input, and the three
	 * rows get the owner of the workflow.
	 */
	private async insertRun(
		client: PoolClient,
		params: {
			/** The owner of the workflow. The database refuses a run with anyone else as its owner (migration 006). */
			ownerId: string;
			workflowId: string;
			/** What the run executes: exactly one of the two. */
			workflowVersionId?: string;
			draftSnapshotId?: string;
			/** The run this one repeats. The new run gets that run's payload, and `payload` is not used. */
			rerunOfRunId?: string;
			triggerNodeId: string;
			/** How the run began (decision F33). */
			triggerSource: TriggerSource;
			payload?: unknown;
			/** The row of the idempotency key that started the run, if it had one. */
			deliveryId?: string | null;
		},
	): Promise<{ runId: string; stepExecutionId: string }> {
		// The payload of a rerun is copied in SQL, so it is the original's exactly
		// as it is stored: no payload stays SQL NULL, and a JSON null stays one.
		const run = await client.query<{ id: string }>(
			`
			INSERT INTO runs (workflow_id, owner_id, workflow_version_id, draft_snapshot_id, rerun_of_run_id, trigger_payload_json, trigger_source, status)
			VALUES (
				$1::uuid, $6::uuid, $2::uuid, $3::uuid, $4::uuid,
				CASE WHEN $4::uuid IS NULL THEN $5::jsonb ELSE (SELECT o.trigger_payload_json FROM runs o WHERE o.id = $4::uuid) END,
				$7,
				'queued'
			)
			RETURNING id
			`,
			[params.workflowId, params.workflowVersionId ?? null, params.draftSnapshotId ?? null, params.rerunOfRunId ?? null, toJson(params.payload), params.ownerId, params.triggerSource],
		);
		const runId = run.rows[0].id;

		const step = await client.query<{ id: string }>(
			`
			INSERT INTO step_executions (run_id, owner_id, node_id, status, input_json)
			SELECT id, owner_id, $2, 'pending', trigger_payload_json FROM runs WHERE id = $1
			RETURNING id
			`,
			[runId, params.triggerNodeId],
		);
		const stepExecutionId = step.rows[0].id;

		await client.query("INSERT INTO jobs (step_execution_id, owner_id) VALUES ($1, $2)", [stepExecutionId, params.ownerId]);

		if (params.deliveryId) {
			await client.query("UPDATE trigger_deliveries SET run_id = $2 WHERE id = $1", [params.deliveryId, runId]);
		}

		return { runId, stepExecutionId };
	}

	/**
	 * Locks the run a step belongs to for the rest of the transaction.
	 * Always called first, before the job row is locked.
	 *
	 * No run has one of two reasons, and they are told apart by the job
	 * (decision F20). A job that is gone went with its run: a lost lease. A job
	 * that is there has a run, which this role is not shown.
	 */
	private async lockRun(client: PoolClient, lease: Lease): Promise<LockedRun> {
		const result = await client.query<LockedRun>(
			`
			SELECT id, owner_id, status, cancellation_requested_at
			FROM runs
			WHERE id = (SELECT run_id FROM step_executions WHERE id = $1)
			FOR UPDATE
			`,
			[lease.stepExecutionId],
		);

		if (result.rows.length === 0) {
			// Asked after the run: a run that was deleted in the meantime has taken its steps and jobs with it by now.
			const job = await client.query("SELECT 1 FROM jobs WHERE id = $1", [lease.jobId]);
			if (job.rows.length > 0) {
				throw new RunNotVisibleError(lease);
			}
			throw new FencingError(`Job ${lease.jobId} no longer exists`);
		}
		return result.rows[0];
	}

	/**
	 * The fencing check. Locks the job row, so the answer stays true until the
	 * transaction ends. Only the token decides, not the clock: an expired lease
	 * that nobody else has claimed is still this worker's to finish.
	 */
	private async assertLease(client: PoolClient, lease: Lease): Promise<void> {
		const result = await client.query<Pick<Job, "claimed_by" | "lease_token">>("SELECT claimed_by, lease_token FROM jobs WHERE id = $1 FOR UPDATE", [
			lease.jobId,
		]);

		const job = result.rows[0];
		if (!job) {
			throw new FencingError(`Job ${lease.jobId} no longer exists; its step was already finished`);
		}
		if (job.claimed_by !== lease.workerId || job.lease_token !== lease.leaseToken) {
			throw new FencingError(
				`Job ${lease.jobId} is no longer held by ${lease.workerId} with token ${lease.leaseToken} ` +
					`(now ${job.claimed_by ?? "unclaimed"}, token ${job.lease_token})`,
			);
		}
	}

	/**
	 * Closes an attempt and returns the time of its retry: the end of the
	 * attempt and `retryDelayMs`, both from one reading of the database's
	 * clock, or null without a delay.
	 */
	private async finishAttempt(
		client: PoolClient,
		params: Lease & { attemptNo: number },
		status: "succeeded" | "failed_retryable" | "failed_terminal",
		failure: Failure | null,
		retryDelayMs?: number,
	): Promise<Date | null> {
		const result = await client.query<{ retry_at: Date | null }>(
			`
			UPDATE step_attempts
			SET status = $3, error = $4, error_code = $5, error_category = $6, finished_at = NOW(),
				retry_at = NOW() + $7::double precision * INTERVAL '1 millisecond'
			WHERE step_execution_id = $1 AND attempt_no = $2
			RETURNING retry_at
			`,
			[
				params.stepExecutionId,
				params.attemptNo,
				status,
				failure?.error.slice(0, MAX_ERROR_LENGTH) ?? null,
				failure?.errorCode ?? null,
				failure?.errorCategory ?? null,
				retryDelayMs ?? null,
			],
		);

		if (result.rowCount !== 1) {
			throw new Error(`Attempt ${params.attemptNo} of step ${params.stepExecutionId} was never started`);
		}
		return result.rows[0].retry_at;
	}

	/** How many attempts of a step were lost with their worker (decision F18). */
	/** The attempts of the step that were lost with their worker, counted after the latest retry (decisions F18, F55). */
	private async countAbandonedAttempts(client: PoolClient, stepExecutionId: string, attemptsBeforeRetry: number): Promise<number> {
		const abandoned = await client.query<{ count: number }>("SELECT COUNT(*)::int AS count FROM step_attempts WHERE step_execution_id = $1 AND error_code = $2 AND attempt_no > $3", [
			stepExecutionId,
			ABANDONED_CODE,
			attemptsBeforeRetry,
		]);
		return abandoned.rows[0].count;
	}

	/**
	 * Whether the moment `delayMs` from now is after the life of the run, which
	 * is counted from its creation. Both on the database's clock. Never, for a
	 * run without a lifetime.
	 */
	private async isAfterRun(client: PoolClient, runId: string, delayMs: number, runLifetimeMs: number | undefined): Promise<boolean> {
		if (runLifetimeMs === undefined) return false;

		const result = await client.query<{ after: boolean }>(
			`
			SELECT NOW() + $2::double precision * INTERVAL '1 millisecond' > COALESCE(reopened_at, created_at) + $3::double precision * INTERVAL '1 millisecond' AS after
			FROM runs
			WHERE id = $1
			`,
			[runId, delayMs, runLifetimeMs],
		);
		return result.rows[0].after;
	}

	/**
	 * Called, with the run locked, by a write that may have left the run with
	 * nothing to do for now: a retry was scheduled, a step was parked until
	 * its time, or a step ended next to one of those. The run is `waiting`
	 * when it has jobs and none of them is due
	 * (decision F16). A job that a worker holds was due when it was taken, so a
	 * run with a step in flight stays `running`. `beginAttempt` makes the run
	 * `running` again.
	 */
	private async waitIfNothingIsDue(client: PoolClient, runId: string): Promise<void> {
		await client.query(
			`
			UPDATE runs
			SET status = 'waiting'
			WHERE id = $1
				AND status = 'running'
				AND EXISTS (
					SELECT 1 FROM jobs j JOIN step_executions s ON s.id = j.step_execution_id
					WHERE s.run_id = $1
				)
				AND NOT EXISTS (
					SELECT 1 FROM jobs j JOIN step_executions s ON s.id = j.step_execution_id
					WHERE s.run_id = $1 AND j.available_at <= NOW()
				)
			`,
			[runId],
		);
	}

	/**
	 * Called, with the run locked, by every transaction that could be the last
	 * one of a run with a cancel requested: the cancel itself, and each write
	 * of a worker that has just removed its job. Closes what nobody is working
	 * on, and marks the run canceled if no job is left. "No job" is the test
	 * for "nothing is executing and nothing will": after the settling every
	 * unfinished step has a job with a live lease, and only a step that
	 * completes can create a job, which it does not do for this run any more.
	 */
	private async stopCanceledRun(client: PoolClient, runId: string): Promise<void> {
		await this.settleUnfinishedSteps(client, runId);

		await client.query(
			`
			UPDATE runs
			SET status = 'canceled', finished_at = NOW()
			WHERE id = $1
				AND status NOT IN ('succeeded', 'failed', 'canceled')
				AND NOT EXISTS (
					SELECT 1 FROM jobs j JOIN step_executions s ON s.id = j.step_execution_id
					WHERE s.run_id = $1
				)
			`,
			[runId],
		);
	}

	/**
	 * Called once a run is over, or is being canceled. Removes the jobs nobody
	 * is working on and closes the steps they belonged to: a step that never
	 * ran becomes skipped; a step that ran without succeeding (waiting for a
	 * retry, or abandoned by a dead worker) becomes failed_terminal, and so
	 * does a step that waits for its time (decision F21): it keeps its output,
	 * its time, and its attempt, which succeeded.
	 *
	 * A job with a live lease is left alone. Its worker is in the middle of the
	 * step, will find the run finished or being canceled at its next write, and
	 * settles it then.
	 */
	private async settleUnfinishedSteps(client: PoolClient, runId: string): Promise<void> {
		await client.query(
			`
			DELETE FROM jobs j
			USING step_executions s
			WHERE j.step_execution_id = s.id
				AND s.run_id = $1
				AND (j.claimed_by IS NULL OR j.lease_expires_at < NOW())
			`,
			[runId],
		);

		await client.query(
			`
			UPDATE step_attempts a
			SET status = 'failed_terminal', error_code = $2, error_category = 'abandoned', error = $3, finished_at = NOW()
			FROM step_executions s
			WHERE a.step_execution_id = s.id
				AND s.run_id = $1
				AND a.status = 'running'
				AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.step_execution_id = s.id)
			`,
			[runId, ABANDONED_CODE, ABANDONED_MESSAGE],
		);

		// The status the step had is kept as its mark (decision F55), so that a retry of the run can set it back.
		await client.query(
			`
			UPDATE step_executions s
			SET status = CASE WHEN s.status = 'pending' THEN 'skipped' ELSE 'failed_terminal' END, closed_from = s.status, updated_at = NOW()
			WHERE s.run_id = $1
				AND s.status IN ('pending', 'running', 'waiting', 'failed_retryable')
				AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.step_execution_id = s.id)
			`,
			[runId],
		);
	}

	/**
	 * Reopens a failed run at a step that failed for good (decisions F3, F34):
	 * the run is running again and dated as reopened, the step is pending with
	 * a job, and every step the end of the run had closed (marked by
	 * `closed_from`, decision F55) is set back to where it was: pending,
	 * running, and a dropped retry as pending with a job due now, a wait as
	 * waiting with its job at its time. A step a branch skipped has no mark and
	 * stays skipped. Attempt numbers continue; the policy counts from here.
	 *
	 * One transaction under the run's lock: two retries at the same moment
	 * make one job, since the second finds the run running. A canceled run is
	 * not reopened. The run executes the version or the snapshot it had.
	 */
	async retryStep(ownerId: string, runId: string, stepId: string): Promise<RetryStepResult> {
		return this.asUser(ownerId, async (client) => {
			const run = await client.query<Pick<Run, "status">>("SELECT r.status FROM runs r JOIN workflows w ON w.id = r.workflow_id WHERE r.id = $2 AND w.owner_id = $1 FOR UPDATE OF r", [ownerId, runId]);
			if (run.rows.length === 0) return { status: "not_found" };

			const step = await client.query<Pick<StepExecution, "status">>("SELECT status FROM step_executions WHERE id = $2 AND run_id = $1", [runId, stepId]);
			if (step.rows.length === 0) return { status: "step_not_found" };

			if (run.rows[0].status !== "failed") return { status: "run_not_failed", runStatus: run.rows[0].status };
			if (step.rows[0].status !== "failed_terminal") return { status: "step_not_failed", stepStatus: step.rows[0].status };

			await client.query("UPDATE runs SET status = 'running', reopened_at = NOW(), finished_at = NULL WHERE id = $1", [runId]);

			// The named step, and every step the end of the run closed, as the end found them; a wait keeps its time.
			const reopened = await client.query<{ id: string; owner_id: string; available_at: Date }>(
				`
				UPDATE step_executions s
				SET status = CASE WHEN s.closed_from = 'waiting' THEN 'waiting' ELSE 'pending' END,
					attempts_before_retry = CASE
						WHEN s.closed_from = 'waiting' THEN s.attempts_before_retry
						ELSE (SELECT COALESCE(MAX(a.attempt_no), 0) FROM step_attempts a WHERE a.step_execution_id = s.id)
					END,
					closed_from = NULL,
					updated_at = NOW()
				WHERE s.run_id = $1 AND (s.id = $2 OR s.closed_from IS NOT NULL)
				RETURNING s.id, s.owner_id, CASE WHEN s.status = 'waiting' THEN GREATEST(s.resume_at, NOW()) ELSE NOW() END AS available_at
				`,
				[runId, stepId],
			);
			for (const row of reopened.rows) {
				await client.query("INSERT INTO jobs (step_execution_id, owner_id, available_at) VALUES ($1, $2, $3) ON CONFLICT (step_execution_id) DO NOTHING", [row.id, row.owner_id, row.available_at]);
			}

			const record = await client.query<RunRecordRow>(
				`
				SELECT ${RUN_RECORD_COLUMNS}
				FROM runs r
				JOIN workflows w ON w.id = r.workflow_id
				LEFT JOIN workflow_versions v ON v.id = r.workflow_version_id
				WHERE r.id = $1
				`,
				[runId],
			);
			return { status: "retried", run: toRunRecord(record.rows[0]) };
		});
	}
}

/** The run a worker's transaction holds the lock of. The rows the worker writes for it get its owner. */
type LockedRun = Pick<Run, "id" | "owner_id" | "status" | "cancellation_requested_at">;

/** What an attempt failed with, as it is stored. */
interface Failure {
	error: string;
	errorCode: string;
	errorCategory: ErrorCategory;
}

/** Refuses a time span that the database could not add to a time: it is handed over in milliseconds, zero or more. */
function assertDuration(name: string, value: number | undefined): void {
	if (value !== undefined && !(Number.isFinite(value) && value >= 0)) {
		throw new RangeError(`${name} must be a number of milliseconds, zero or more, got ${value}`);
	}
}

function isFinished(runStatus: string): boolean {
	return runStatus === "succeeded" || runStatus === "failed" || runStatus === "canceled";
}

/** A cancel was requested and the run has not ended yet: it can only become canceled. */
function isCanceling(run: LockedRun): boolean {
	return run.cancellation_requested_at !== null && !isFinished(run.status);
}

function toWorkflowRecord(row: WorkflowRecordRow): WorkflowRecord {
	return {
		id: row.id,
		name: row.name,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		archivedAt: row.archived_at,
		latestVersion: row.latest_version,
		draftRevision: row.draft_revision,
		active: row.active,
		webhook:
			row.webhook_created_at === null || row.webhook_rotated_at === null
				? null
				: { createdAt: row.webhook_created_at, rotatedAt: row.webhook_rotated_at, hasSecret: row.webhook_has_secret === true },
	};
}

function toCredentialRecord(row: CredentialRecordRow): CredentialRecord {
	return {
		id: row.id,
		name: row.name,
		kind: row.kind,
		allowedHosts: row.allowed_hosts,
		keyId: row.key_id,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function toRunRecord(row: RunRecordRow): RunRecord {
	return {
		id: row.id,
		workflowId: row.workflow_id,
		workflowName: row.workflow_name,
		version: row.version,
		mode: row.is_test ? "test" : "published",
		status: row.status,
		rerunOfRunId: row.rerun_of_run_id,
		createdAt: row.created_at,
		startedAt: row.started_at,
		finishedAt: row.finished_at,
		cancellationRequestedAt: row.cancellation_requested_at,
	};
}

// Always serialized here and cast to jsonb in the query. Left to the driver, an
// array would be sent as a PostgreSQL array and a string as invalid JSON.
// undefined is stored as SQL NULL.
function toJson(value: unknown): string | null {
	return value === undefined ? null : JSON.stringify(value);
}
