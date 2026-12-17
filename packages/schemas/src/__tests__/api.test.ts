import { describe, it, expect } from "vitest";
import {
	ApiErrorCodeSchema,
	CreateWorkflowRequestSchema,
	DraftResponseSchema,
	EmptyRequestSchema,
	IdempotencyKeySchema,
	NodeTypeSchema,
	PublishRequestSchema,
	RerunRequestSchema,
	RunListResponseSchema,
	RunResponseSchema,
	RunStartResponseSchema,
	RunSummarySchema,
	SaveDraftRequestSchema,
	SaveDraftResponseSchema,
	StartRunRequestSchema,
	StartTestRunRequestSchema,
	StepListResponseSchema,
	StepLogListResponseSchema,
	StepLogSchema,
	StepResponseSchema,
	StepSummarySchema,
	UpdateWorkflowRequestSchema,
	SetWebhookSecretRequestSchema,
	TriggerSourceSchema,
	WEBHOOK_SECRET_MAX_LENGTH,
	WEBHOOK_SECRET_MIN_LENGTH,
	WebhookSecretResponseSchema,
	WebhookTokenResponseSchema,
	VersionListResponseSchema,
	VersionNumberSchema,
	VersionResponseSchema,
	VersionSummarySchema,
	WorkflowListResponseSchema,
	WorkflowMetadataSchema,
	WorkflowNameSchema,
} from "../api.js";

const WORKFLOW_ID = "00000000-0000-4000-8000-000000000900";
const NODE_ID = "00000000-0000-4000-8000-000000000001";

const empty = { schemaVersion: 1, id: WORKFLOW_ID, version: 0, nodes: [], edges: [] };

/** The paths of the issues a schema reports for a value; empty when the value is accepted. */
function issuePaths(schema: { safeParse(value: unknown): unknown }, value: unknown): string[] {
	const parsed = schema.safeParse(value) as { success: boolean; error?: { issues: Array<{ path: Array<string | number> }> } };
	return parsed.success ? [] : parsed.error!.issues.map((issue) => issue.path.join("."));
}

describe("ApiErrorCodeSchema", () => {
	it.each(["DRAFT_CONFLICT", "WORKFLOW_ARCHIVED", "WORKFLOW_INVALID", "NOT_PUBLISHED", "TRIGGER_NOT_MANUAL", "RUN_NOT_FINISHED", "RUN_FINISHED", "RATE_LIMITED"])("knows %s", (code) => {
		expect(ApiErrorCodeSchema.safeParse(code).success).toBe(true);
	});
});

describe("WorkflowNameSchema", () => {
	it("trims the name", () => {
		expect(WorkflowNameSchema.parse("  Invoices \n")).toBe("Invoices");
	});

	it.each([
		["one character", "a"],
		["255 characters", "n".repeat(255)],
		["255 characters once trimmed", `  ${"n".repeat(255)}  `],
	])("accepts %s", (_label, name) => {
		expect(WorkflowNameSchema.safeParse(name).success).toBe(true);
	});

	it.each([
		["an empty name", ""],
		["a name of spaces only", "   \t "],
		["256 characters", "n".repeat(256)],
		["a number", 5],
		["null", null],
	])("refuses %s", (_label, name) => {
		expect(WorkflowNameSchema.safeParse(name).success).toBe(false);
	});
});

describe("CreateWorkflowRequestSchema", () => {
	it("needs only a name", () => {
		expect(CreateWorkflowRequestSchema.parse({ name: " Invoices " })).toEqual({ name: "Invoices" });
	});

	it("accepts a definition", () => {
		expect(CreateWorkflowRequestSchema.parse({ name: "Invoices", definition: empty })).toEqual({ name: "Invoices", definition: empty });
	});

	it.each([
		["a missing name", {}, ["name"]],
		["a definition of the wrong shape", { name: "Invoices", definition: { ...empty, schemaVersion: 2 } }, ["definition.schemaVersion"]],
		["a definition that is null", { name: "Invoices", definition: null }, ["definition"]],
		["an unknown key", { name: "Invoices", owner: "someone" }, [""]],
	])("refuses %s", (_label, body, paths) => {
		expect(issuePaths(CreateWorkflowRequestSchema, body)).toEqual(paths);
	});
});

describe("UpdateWorkflowRequestSchema", () => {
	it.each([
		["a name", { name: " Renamed " }, { name: "Renamed" }],
		["archived", { archived: true }, { archived: true }],
		["both", { name: "Renamed", archived: false }, { name: "Renamed", archived: false }],
		["active (decision F33)", { active: false }, { active: false }],
		["all three", { name: "Renamed", archived: false, active: true }, { name: "Renamed", archived: false, active: true }],
	])("accepts %s", (_label, body, parsed) => {
		expect(UpdateWorkflowRequestSchema.parse(body)).toEqual(parsed);
	});

	it.each([
		["an empty body: there is nothing to change", {}, [""]],
		["an empty name", { name: " " }, ["name"]],
		["archived that is not a boolean", { archived: "true" }, ["archived"]],
		["archived that is null", { archived: null }, ["archived"]],
		["active that is not a boolean", { active: "false" }, ["active"]],
		["an unknown key", { name: "Renamed", ownerId: WORKFLOW_ID }, [""]],
	])("refuses %s", (_label, body, paths) => {
		expect(issuePaths(UpdateWorkflowRequestSchema, body)).toEqual(paths);
	});
});

// Decisions F31 and F32: the token is shown once; the secret is the user's or a generated one, shown once.
describe("the webhook schemas", () => {
	const at = "2026-12-02T10:00:00.000Z";

	it("WebhookTokenResponseSchema is the token with the times of the webhook", () => {
		expect(WebhookTokenResponseSchema.strict().safeParse({ token: "a".repeat(43), createdAt: at, rotatedAt: at }).success).toBe(true);
		expect(issuePaths(WebhookTokenResponseSchema, { createdAt: at, rotatedAt: at })).toEqual(["token"]);
	});

	it("SetWebhookSecretRequestSchema takes a secret of 16 to 256 printable characters, or nothing", () => {
		expect(SetWebhookSecretRequestSchema.parse({})).toEqual({});
		expect(SetWebhookSecretRequestSchema.parse({ secret: "s".repeat(16) })).toEqual({ secret: "s".repeat(16) });
		expect(SetWebhookSecretRequestSchema.parse({ secret: "s".repeat(256) })).toEqual({ secret: "s".repeat(256) });
		expect(issuePaths(SetWebhookSecretRequestSchema, { secret: "s".repeat(15) })).toEqual(["secret"]);
		expect(issuePaths(SetWebhookSecretRequestSchema, { secret: "s".repeat(257) })).toEqual(["secret"]);
		expect(issuePaths(SetWebhookSecretRequestSchema, { secret: `${"s".repeat(16)}
` })).toEqual(["secret"]);
		expect(issuePaths(SetWebhookSecretRequestSchema, { secret: ` ${"s".repeat(16)}` })).toEqual(["secret"]);
		expect(issuePaths(SetWebhookSecretRequestSchema, { secret: null })).toEqual(["secret"]);
		expect(issuePaths(SetWebhookSecretRequestSchema, { generate: true })).toEqual([""]);
		expect(WEBHOOK_SECRET_MIN_LENGTH).toBe(16);
		expect(WEBHOOK_SECRET_MAX_LENGTH).toBe(256);
	});

	it("WebhookSecretResponseSchema says when the secret was set, and carries the secret only when it was generated", () => {
		expect(WebhookSecretResponseSchema.strict().safeParse({ secretSetAt: at }).success).toBe(true);
		expect(WebhookSecretResponseSchema.strict().safeParse({ secret: "g".repeat(32), secretSetAt: at }).success).toBe(true);
		expect(issuePaths(WebhookSecretResponseSchema, {})).toEqual(["secretSetAt"]);
	});

	it("TriggerSourceSchema knows how a run began (decision F33)", () => {
		expect(TriggerSourceSchema.options).toEqual(["manual", "test", "rerun", "webhook"]);
	});

	it.each(["INVALID_SIGNATURE", "WORKFLOW_INACTIVE", "TRIGGER_NOT_WEBHOOK", "WEBHOOK_NOT_CREATED", "RATE_LIMITED", "RUN_NOT_FAILED", "STEP_NOT_FAILED"])("ApiErrorCodeSchema knows %s", (code) => {
		expect(ApiErrorCodeSchema.safeParse(code).success).toBe(true);
	});
});

describe("SaveDraftRequestSchema", () => {
	it("accepts a definition and the revision it was based on", () => {
		expect(SaveDraftRequestSchema.parse({ definition: empty, revision: 1 })).toEqual({ definition: empty, revision: 1 });
	});

	it("accepts the largest revision the column holds", () => {
		expect(SaveDraftRequestSchema.safeParse({ definition: empty, revision: 2_147_483_647 }).success).toBe(true);
	});

	it.each([
		["a missing revision", { definition: empty }, ["revision"]],
		["a missing definition", { revision: 1 }, ["definition"]],
		["revision 0", { definition: empty, revision: 0 }, ["revision"]],
		["a negative revision", { definition: empty, revision: -1 }, ["revision"]],
		["a fractional revision", { definition: empty, revision: 1.5 }, ["revision"]],
		["a revision as a string", { definition: empty, revision: "1" }, ["revision"]],
		["a revision above the INTEGER range", { definition: empty, revision: 2_147_483_648 }, ["revision"]],
		["an unknown key", { definition: empty, revision: 1, force: true }, [""]],
	])("refuses %s", (_label, body, paths) => {
		expect(issuePaths(SaveDraftRequestSchema, body)).toEqual(paths);
	});

	// Decision 9 (2026-12-02): the definition schema is not strict.
	it("drops keys it does not know inside a definition, a node and an edge", () => {
		const node = { id: NODE_ID, kind: "manualTrigger", config: { keep: { any: "thing" } }, position: { x: 0, y: 0 } };
		const edge = { id: WORKFLOW_ID, from: { nodeId: NODE_ID, port: "default" }, to: { nodeId: NODE_ID, port: "default" } };

		const parsed = SaveDraftRequestSchema.parse({
			definition: { ...empty, viewport: { zoom: 2 }, nodes: [{ ...node, selected: true }], edges: [{ ...edge, label: "then" }] },
			revision: 1,
		});

		expect(parsed.definition).toEqual({ ...empty, nodes: [node], edges: [edge] });
	});
});

describe("EmptyRequestSchema", () => {
	it("accepts an object without keys", () => {
		expect(EmptyRequestSchema.parse({})).toEqual({});
	});

	it.each([
		["a key", { revision: 1 }],
		["an array", []],
		["null", null],
		["text", "{}"],
	])("refuses %s", (_label, body) => {
		expect(issuePaths(EmptyRequestSchema, body)).toEqual([""]);
	});
});

describe("PublishRequestSchema", () => {
	it("needs no revision", () => {
		expect(PublishRequestSchema.parse({})).toEqual({});
	});

	it("accepts the revision the draft is expected to be at", () => {
		expect(PublishRequestSchema.parse({ revision: 3 })).toEqual({ revision: 3 });
		expect(PublishRequestSchema.safeParse({ revision: 2_147_483_647 }).success).toBe(true);
	});

	it.each([
		["revision 0", { revision: 0 }, ["revision"]],
		["a negative revision", { revision: -1 }, ["revision"]],
		["a fractional revision", { revision: 1.5 }, ["revision"]],
		["a revision as a string", { revision: "1" }, ["revision"]],
		["a revision that is null", { revision: null }, ["revision"]],
		["a revision above the INTEGER range", { revision: 2_147_483_648 }, ["revision"]],
		["an unknown key", { revision: 1, force: true }, [""]],
		["a definition: what is published is the saved draft", { definition: empty }, [""]],
	])("refuses %s", (_label, body, paths) => {
		expect(issuePaths(PublishRequestSchema, body)).toEqual(paths);
	});
});

describe("VersionNumberSchema", () => {
	it.each([1, 2, 2_147_483_647])("accepts %d", (version) => {
		expect(VersionNumberSchema.safeParse(version).success).toBe(true);
	});

	it.each([
		["0, the number of the draft", 0],
		["a negative number", -1],
		["a fraction", 1.5],
		["a number above the INTEGER range", 2_147_483_648],
		["text", "1"],
		["null", null],
	])("refuses %s", (_label, version) => {
		expect(VersionNumberSchema.safeParse(version).success).toBe(false);
	});
});

describe("StartRunRequestSchema", () => {
	it("needs neither a payload nor a version", () => {
		expect(StartRunRequestSchema.parse({})).toEqual({});
	});

	it.each([
		["an object", { order: { id: 7 } }],
		["an array", [1, "two"]],
		["text", "hello"],
		["a number", 0],
		["false", false],
		["null", null],
	])("accepts %s as the payload", (_label, payload) => {
		expect(StartRunRequestSchema.parse({ payload })).toEqual({ payload });
	});

	it("leaves the payload as it was sent, with a __proto__ key the route has to refuse", () => {
		const body = JSON.parse('{ "payload": { "__proto__": { "admin": true }, "list": [{ "__proto__": 1 }] } }');

		const { payload } = StartRunRequestSchema.parse(body) as { payload: { list: object[] } };

		expect(Object.keys(payload)).toEqual(["__proto__", "list"]);
		expect(Object.keys(payload.list[0])).toEqual(["__proto__"]);
	});

	it("accepts the number of the version to run", () => {
		expect(StartRunRequestSchema.parse({ payload: {}, version: 2 })).toEqual({ payload: {}, version: 2 });
		expect(StartRunRequestSchema.safeParse({ version: 2_147_483_647 }).success).toBe(true);
	});

	it.each([
		["version 0, the number of the draft", { version: 0 }, ["version"]],
		["a version as a string", { version: "1" }, ["version"]],
		["a version that is null", { version: null }, ["version"]],
		["the word latest: the latest version is run when none is named", { version: "latest" }, ["version"]],
		["a version above the INTEGER range", { version: 2_147_483_648 }, ["version"]],
		["a revision: that belongs to a test run", { revision: 1 }, [""]],
		["an unknown key", { payload: {}, mode: "test" }, [""]],
		["an array", [], [""]],
	])("refuses %s", (_label, body, paths) => {
		expect(issuePaths(StartRunRequestSchema, body)).toEqual(paths);
	});
});

describe("StartTestRunRequestSchema", () => {
	it("needs neither a payload nor a revision", () => {
		expect(StartTestRunRequestSchema.parse({})).toEqual({});
	});

	it("accepts a payload and the revision the draft is expected to be at", () => {
		expect(StartTestRunRequestSchema.parse({ payload: [1], revision: 3 })).toEqual({ payload: [1], revision: 3 });
	});

	it("leaves the payload as it was sent", () => {
		const { payload } = StartTestRunRequestSchema.parse(JSON.parse('{ "payload": { "__proto__": 1 } }')) as { payload: object };

		expect(Object.keys(payload)).toEqual(["__proto__"]);
	});

	it.each([
		["revision 0", { revision: 0 }, ["revision"]],
		["a revision as a string", { revision: "1" }, ["revision"]],
		["a revision that is null", { revision: null }, ["revision"]],
		["a revision above the INTEGER range", { revision: 2_147_483_648 }, ["revision"]],
		["a version: a test run executes the draft", { version: 1 }, [""]],
		["a definition: what is run is the saved draft", { definition: empty }, [""]],
	])("refuses %s", (_label, body, paths) => {
		expect(issuePaths(StartTestRunRequestSchema, body)).toEqual(paths);
	});
});

describe("RerunRequestSchema", () => {
	it("reruns the same version unless told otherwise", () => {
		expect(RerunRequestSchema.parse({})).toEqual({ version: "same" });
	});

	it.each(["same", "latest"])("accepts version %s", (version) => {
		expect(RerunRequestSchema.parse({ version })).toEqual({ version });
	});

	it.each([
		["a version number", { version: 2 }, ["version"]],
		["another word", { version: "newest" }, ["version"]],
		["a version that is null", { version: null }, ["version"]],
		["a payload: a rerun uses the payload of the run it repeats", { payload: {} }, [""]],
		["an unknown key", { version: "same", force: true }, [""]],
	])("refuses %s", (_label, body, paths) => {
		expect(issuePaths(RerunRequestSchema, body)).toEqual(paths);
	});
});

describe("IdempotencyKeySchema", () => {
	it.each([
		["one character", "k"],
		["a UUID", "6f1c1f0e-8f0b-4c58-9d55-0f3a4a2c7e11"],
		["255 characters, what the column holds", "k".repeat(255)],
	])("accepts %s", (_label, key) => {
		expect(IdempotencyKeySchema.safeParse(key).success).toBe(true);
	});

	it.each([
		["an empty key", ""],
		["256 characters", "k".repeat(256)],
		["a number", 7],
	])("refuses %s", (_label, key) => {
		expect(IdempotencyKeySchema.safeParse(key).success).toBe(false);
	});
});

describe("response schemas", () => {
	const at = "2026-12-02T10:00:00.000Z";

	it("WorkflowMetadataSchema describes a workflow that was never published", () => {
		const workflow = { id: WORKFLOW_ID, name: "Invoices", createdAt: at, updatedAt: at, archivedAt: null, latestVersion: null, draftRevision: 1, active: true, webhook: null };

		expect(WorkflowMetadataSchema.strict().safeParse(workflow).success).toBe(true);
		expect(WorkflowMetadataSchema.safeParse({ ...workflow, createdAt: "yesterday" }).success).toBe(false);
	});

	// Decisions F31, F33: whether a webhook token and a signing secret exist, never their values.
	it("WorkflowMetadataSchema says whether the workflow is active and what its webhook has", () => {
		const workflow = { id: WORKFLOW_ID, name: "Invoices", createdAt: at, updatedAt: at, archivedAt: null, latestVersion: null, draftRevision: 1, active: false, webhook: { createdAt: at, rotatedAt: at, hasSecret: true } };
		const { active: _active, ...withoutActive } = workflow;
		const { webhook: _webhook, ...withoutWebhook } = workflow;

		expect(WorkflowMetadataSchema.strict().safeParse(workflow).success).toBe(true);
		expect(issuePaths(WorkflowMetadataSchema, withoutActive)).toEqual(["active"]);
		expect(issuePaths(WorkflowMetadataSchema, withoutWebhook)).toEqual(["webhook"]);
		expect(issuePaths(WorkflowMetadataSchema, { ...workflow, webhook: { createdAt: at, rotatedAt: at } })).toEqual(["webhook.hasSecret"]);
	});

	it("WorkflowListResponseSchema describes a page", () => {
		const summary = { id: WORKFLOW_ID, name: "Invoices", createdAt: at, archivedAt: null, latestVersion: 3, draftUpdatedAt: at, lastRun: null, active: true };
		const lastRun = { id: NODE_ID, status: "succeeded", mode: "test", createdAt: at };

		expect(WorkflowListResponseSchema.strict().safeParse({ workflows: [summary, { ...summary, lastRun }], nextCursor: null }).success).toBe(true);
		expect(WorkflowListResponseSchema.safeParse({ workflows: [], nextCursor: "b3BhcXVl" }).success).toBe(true);
		expect(WorkflowListResponseSchema.safeParse({ workflows: [] }).success).toBe(false);
		expect(WorkflowListResponseSchema.safeParse({ workflows: [{ ...summary, lastRun: { ...lastRun, mode: "dry" } }], nextCursor: null }).success).toBe(false);
	});

	it("DraftResponseSchema and SaveDraftResponseSchema describe a draft and a save", () => {
		expect(DraftResponseSchema.strict().safeParse({ definition: empty, revision: 4, updatedAt: at }).success).toBe(true);
		expect(SaveDraftResponseSchema.strict().safeParse({ revision: 5, updatedAt: at }).success).toBe(true);
	});

	it("VersionSummarySchema describes a published version without its definition", () => {
		expect(VersionSummarySchema.strict().safeParse({ version: 1, publishedAt: at }).success).toBe(true);
		expect(VersionSummarySchema.safeParse({ version: 0, publishedAt: at }).success).toBe(false);
		expect(VersionSummarySchema.safeParse({ version: 1, publishedAt: null }).success).toBe(false);
	});

	it("VersionListResponseSchema describes a page", () => {
		const versions = [
			{ version: 2, publishedAt: at },
			{ version: 1, publishedAt: at },
		];

		expect(VersionListResponseSchema.strict().safeParse({ versions, nextCursor: null }).success).toBe(true);
		expect(VersionListResponseSchema.safeParse({ versions: [], nextCursor: "WzFd" }).success).toBe(true);
		expect(VersionListResponseSchema.safeParse({ versions }).success).toBe(false);
	});

	it("VersionResponseSchema describes a published version with its definition", () => {
		const version = { version: 2, publishedAt: at, definition: { ...empty, version: 2 } };

		expect(VersionResponseSchema.strict().safeParse(version).success).toBe(true);
		expect(VersionResponseSchema.safeParse({ version: 2, publishedAt: at }).success).toBe(false);
	});

	it("RunStartResponseSchema describes a run that was started, and one a repeated key found again", () => {
		expect(RunStartResponseSchema.strict().safeParse({ runId: NODE_ID, status: "queued", mode: "published" }).success).toBe(true);
		expect(RunStartResponseSchema.strict().safeParse({ runId: NODE_ID, status: "succeeded", mode: "test" }).success).toBe(true);
		expect(RunStartResponseSchema.safeParse({ runId: NODE_ID, status: "queued" }).success).toBe(false);
		expect(RunStartResponseSchema.safeParse({ runId: NODE_ID, status: "started", mode: "test" }).success).toBe(false);
		expect(RunStartResponseSchema.safeParse({ runId: "7", status: "queued", mode: "test" }).success).toBe(false);
	});

	const run = {
		id: NODE_ID,
		workflowId: WORKFLOW_ID,
		workflowName: "Invoices",
		version: 2,
		mode: "published",
		status: "failed",
		rerunOfRunId: null,
		createdAt: at,
		startedAt: at,
		finishedAt: at,
		cancellationRequestedAt: null,
	};
	const testRun = { ...run, version: null, mode: "test", status: "queued", rerunOfRunId: WORKFLOW_ID, startedAt: null, finishedAt: null };

	it("RunSummarySchema describes a run of a version and a test run", () => {
		expect(RunSummarySchema.strict().safeParse(run).success).toBe(true);
		expect(RunSummarySchema.strict().safeParse(testRun).success).toBe(true);
		expect(RunSummarySchema.safeParse({ ...run, version: 0 }).success).toBe(false);
		expect(RunSummarySchema.safeParse({ ...run, status: "done" }).success).toBe(false);
		expect(RunSummarySchema.safeParse({ ...run, mode: "draft" }).success).toBe(false);
		expect(RunSummarySchema.safeParse({ ...run, createdAt: null }).success).toBe(false);
		expect(issuePaths(RunSummarySchema, { ...run, finishedAt: undefined })).toEqual(["finishedAt"]);
	});

	it("RunSummarySchema has the time a cancel was requested, or null", () => {
		const canceled = { ...run, status: "canceled", cancellationRequestedAt: at };
		const stopping = { ...run, status: "running", finishedAt: null, cancellationRequestedAt: at };

		expect(RunSummarySchema.strict().safeParse(canceled).success).toBe(true);
		expect(RunSummarySchema.strict().safeParse(stopping).success).toBe(true);
		expect(issuePaths(RunSummarySchema, { ...run, cancellationRequestedAt: undefined })).toEqual(["cancellationRequestedAt"]);
		expect(issuePaths(RunSummarySchema, { ...run, cancellationRequestedAt: "yesterday" })).toEqual(["cancellationRequestedAt"]);
		expect(issuePaths(RunSummarySchema, { ...run, cancellationRequestedAt: true })).toEqual(["cancellationRequestedAt"]);
	});

	it("RunListResponseSchema describes a page", () => {
		expect(RunListResponseSchema.strict().safeParse({ runs: [run, testRun], nextCursor: null }).success).toBe(true);
		expect(RunListResponseSchema.safeParse({ runs: [], nextCursor: "b3BhcXVl" }).success).toBe(true);
		expect(RunListResponseSchema.safeParse({ runs: [] }).success).toBe(false);
	});

	it("RunResponseSchema adds the payload, the outputs, and the step that failed", () => {
		const failedStep = { id: NODE_ID, nodeId: NODE_ID, nodeName: "check", nodeKind: "ifElse", errorCode: "EXPR_TYPE_MISMATCH", error: "Not a boolean" };
		const outputs = [
			{ nodeId: NODE_ID, nodeName: "done", output: { total: 3 } },
			{ nodeId: NODE_ID, nodeName: null, output: null },
		];

		expect(RunResponseSchema.strict().safeParse({ ...run, payload: { order: 7 }, outputs, failedStep }).success).toBe(true);
		expect(RunResponseSchema.strict().safeParse({ ...testRun, payload: null, outputs: [], failedStep: null }).success).toBe(true);
		// What a stored definition that cannot be read leaves: no name and no kind. A step set to failed by hand has no attempt to take an error from.
		const bare = { ...failedStep, nodeName: null, nodeKind: null, errorCode: null, error: null };
		expect(RunResponseSchema.strict().safeParse({ ...run, payload: 1, outputs: [], failedStep: bare }).success).toBe(true);
		expect(issuePaths(RunResponseSchema, { ...run, payload: null, outputs: [] })).toEqual(["failedStep"]);
		expect(issuePaths(RunResponseSchema, { ...run, payload: null, failedStep: null })).toEqual(["outputs"]);
		expect(issuePaths(RunResponseSchema, { ...run, payload: null, outputs: [{ nodeId: NODE_ID, output: 1 }], failedStep: null })).toEqual(["outputs.0.nodeName"]);
	});

	const attempt = { attemptNo: 1, status: "failed_retryable", startedAt: at, finishedAt: at, errorCode: "HTTP_503", error: "Service unavailable", errorCategory: "server_error", retryAt: at };
	const step = {
		id: NODE_ID,
		nodeId: NODE_ID,
		nodeName: "fetch",
		nodeKind: "log",
		status: "succeeded",
		createdAt: at,
		startedAt: at,
		finishedAt: at,
		resumeAt: null,
		attempts: [attempt, { attemptNo: 2, status: "succeeded", startedAt: at, finishedAt: at, errorCode: null, error: null, errorCategory: null, retryAt: null }],
	};
	const skipped = { ...step, nodeName: null, status: "skipped", startedAt: null, attempts: [] };

	it("StepSummarySchema describes a step with its attempts", () => {
		const running = { ...step, status: "running", finishedAt: null, attempts: [{ ...attempt, status: "running", finishedAt: null, errorCode: null, error: null, errorCategory: null, retryAt: null }] };

		expect(StepSummarySchema.strict().safeParse(step).success).toBe(true);
		expect(StepSummarySchema.strict().safeParse(skipped).success).toBe(true);
		expect(StepSummarySchema.strict().safeParse(running).success).toBe(true);
		expect(StepSummarySchema.safeParse({ ...step, status: "failed" }).success).toBe(false);
		expect(issuePaths(StepSummarySchema, { ...step, attempts: [{ ...attempt, attemptNo: 0 }] })).toEqual(["attempts.0.attemptNo"]);
		expect(issuePaths(StepSummarySchema, { ...step, attempts: [{ ...attempt, status: "skipped" }] })).toEqual(["attempts.0.status"]);
		expect(issuePaths(StepSummarySchema, { ...step, attempts: undefined })).toEqual(["attempts"]);
	});

	it("StepSummarySchema has the category of a failed attempt and the time of its retry (decision F19)", () => {
		const last = { ...attempt, status: "failed_terminal", errorCategory: "expired", retryAt: null };
		const { errorCategory: _errorCategory, ...withoutCategory } = attempt;
		const { retryAt: _retryAt, ...withoutRetryAt } = attempt;

		expect(StepSummarySchema.strict().safeParse({ ...step, attempts: [attempt, last] }).success).toBe(true);
		expect(issuePaths(StepSummarySchema, { ...step, attempts: [{ ...attempt, errorCategory: "flaky" }] })).toEqual(["attempts.0.errorCategory"]);
		expect(issuePaths(StepSummarySchema, { ...step, attempts: [{ ...attempt, retryAt: "soon" }] })).toEqual(["attempts.0.retryAt"]);
		expect(issuePaths(StepSummarySchema, { ...step, attempts: [withoutCategory] })).toEqual(["attempts.0.errorCategory"]);
		expect(issuePaths(StepSummarySchema, { ...step, attempts: [withoutRetryAt] })).toEqual(["attempts.0.retryAt"]);
	});

	it("StepSummarySchema has the status of a step that waits and the time it continues (decision F21)", () => {
		const succeeded = { attemptNo: 1, status: "succeeded", startedAt: at, finishedAt: at, errorCode: null, error: null, errorCategory: null, retryAt: null };
		const waiting = { ...step, status: "waiting", finishedAt: null, resumeAt: at, attempts: [succeeded] };
		const { resumeAt: _resumeAt, ...withoutResumeAt } = step;

		expect(StepSummarySchema.strict().safeParse(waiting).success).toBe(true);
		// The time stays with a step that has continued.
		expect(StepSummarySchema.strict().safeParse({ ...step, resumeAt: at, attempts: [succeeded] }).success).toBe(true);
		expect(issuePaths(StepSummarySchema, { ...step, resumeAt: "tomorrow" })).toEqual(["resumeAt"]);
		expect(issuePaths(StepSummarySchema, withoutResumeAt)).toEqual(["resumeAt"]);
	});

	it("NodeTypeSchema has the retry policy of the kind (decision F42)", () => {
		const defaultRetry = { maxAttempts: 3, initialDelayMs: 1000, multiplier: 2, maxDelayMs: 60_000, jitter: "full", retryOn: ["timeout", "network", "rate_limited", "server_error"] };
		const type = { kind: "log", category: "utility", ports: { inputs: ["default"], outputs: ["default"] }, configSchema: { type: "object" }, secretFields: [], defaultRetry };
		const { defaultRetry: _defaultRetry, ...withoutPolicy } = type;

		expect(NodeTypeSchema.strict().safeParse(type).success).toBe(true);
		expect(issuePaths(NodeTypeSchema, withoutPolicy)).toEqual(["defaultRetry"]);
		expect(issuePaths(NodeTypeSchema, { ...type, defaultRetry: { ...defaultRetry, maxAttempts: 11 } })).toEqual(["defaultRetry.maxAttempts"]);
	});

	it("NodeTypeSchema knows the category of a node that acts on another system (decision F24)", () => {
		const type = { kind: "httpRequest", ports: { inputs: ["default"], outputs: ["default"] }, configSchema: { type: "object" }, secretFields: ["headers.*"], defaultRetry: { maxAttempts: 1, initialDelayMs: 1000, multiplier: 2, maxDelayMs: 60_000, jitter: "full", retryOn: [] } };

		for (const category of ["trigger", "transform", "control", "utility", "action"]) {
			expect(NodeTypeSchema.strict().safeParse({ ...type, category }).success).toBe(true);
		}
		expect(issuePaths(NodeTypeSchema, { ...type, category: "integration" })).toEqual(["category"]);
	});

	it("NodeTypeSchema lists the fields of the config that accept a credential (decision F28)", () => {
		const defaultRetry = { maxAttempts: 1, initialDelayMs: 1000, multiplier: 2, maxDelayMs: 60_000, jitter: "full", retryOn: [] };
		const type = { kind: "httpRequest", category: "action", ports: { inputs: ["default"], outputs: ["default"] }, configSchema: { type: "object" }, defaultRetry };

		expect(NodeTypeSchema.strict().safeParse({ ...type, secretFields: ["headers.*"] }).success).toBe(true);
		// A kind that accepts none says so: the list is always there.
		expect(NodeTypeSchema.strict().safeParse({ ...type, secretFields: [] }).success).toBe(true);
		expect(issuePaths(NodeTypeSchema, type)).toEqual(["secretFields"]);
		expect(issuePaths(NodeTypeSchema, { ...type, secretFields: "headers.*" })).toEqual(["secretFields"]);
		expect(issuePaths(NodeTypeSchema, { ...type, secretFields: ["headers.*", 7] })).toEqual(["secretFields.1"]);
	});

	it("StepListResponseSchema is all the steps of a run: it has no cursor", () => {
		expect(StepListResponseSchema.strict().safeParse({ steps: [step, skipped] }).success).toBe(true);
		expect(StepListResponseSchema.strict().safeParse({ steps: [] }).success).toBe(true);
		expect(StepListResponseSchema.strict().safeParse({ steps: [], nextCursor: null }).success).toBe(false);
		// The input and the output of a step are read one step at a time.
		expect(StepSummarySchema.strict().safeParse({ ...step, input: {}, output: {} }).success).toBe(false);
	});

	it("StepResponseSchema adds the input and the output", () => {
		expect(StepResponseSchema.strict().safeParse({ ...step, input: { order: 7 }, output: [1, 2] }).success).toBe(true);
		expect(StepResponseSchema.strict().safeParse({ ...skipped, input: null, output: null }).success).toBe(true);
	});

	const log = { id: "42", stepId: NODE_ID, attemptNo: 1, source: "node", level: "info", message: "order received", data: { order: 7 }, createdAt: at };

	it("StepLogSchema describes one record of a step's log (decision F22)", () => {
		const { data: _data, ...withoutData } = log;

		expect(StepLogSchema.strict().safeParse(log).success).toBe(true);
		// What the worker says about an attempt, and a record without data.
		expect(StepLogSchema.strict().safeParse({ ...log, source: "worker", level: "warn", data: null }).success).toBe(true);
		expect(StepLogSchema.strict().safeParse(withoutData).success).toBe(true);
		expect(issuePaths(StepLogSchema, { ...log, source: "api" })).toEqual(["source"]);
		expect(issuePaths(StepLogSchema, { ...log, level: "fatal" })).toEqual(["level"]);
		expect(issuePaths(StepLogSchema, { ...log, attemptNo: 0 })).toEqual(["attemptNo"]);
		expect(issuePaths(StepLogSchema, { ...log, stepId: "the first" })).toEqual(["stepId"]);
		expect(issuePaths(StepLogSchema, { ...log, createdAt: "today" })).toEqual(["createdAt"]);
	});

	it("StepLogSchema has the id as text: a number of the database that may not fit a number here", () => {
		expect(StepLogSchema.safeParse({ ...log, id: "9007199254740993" }).success).toBe(true);
		expect(issuePaths(StepLogSchema, { ...log, id: 42 })).toEqual(["id"]);
		expect(issuePaths(StepLogSchema, { ...log, id: "4.2" })).toEqual(["id"]);
		expect(issuePaths(StepLogSchema, { ...log, id: "" })).toEqual(["id"]);
	});

	it("StepLogListResponseSchema is a page of the log, with the cursor of the next", () => {
		expect(StepLogListResponseSchema.strict().safeParse({ logs: [log], nextCursor: "b3BhcXVl" }).success).toBe(true);
		expect(StepLogListResponseSchema.strict().safeParse({ logs: [], nextCursor: null }).success).toBe(true);
		expect(issuePaths(StepLogListResponseSchema, { logs: [] })).toEqual(["nextCursor"]);
		expect(issuePaths(StepLogListResponseSchema, { nextCursor: null })).toEqual(["logs"]);
	});
});
