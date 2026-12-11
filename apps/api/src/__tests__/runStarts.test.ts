import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, afterEach } from "vitest";
import type { Express } from "express";
import request from "supertest";
import { assertWorkerSeesEveryRow, createTestDatabase, type TestDatabase } from "@tinyflow/database/testing";
import type { NodeRegistry } from "@tinyflow/engine";
import { ApiErrorResponseSchema, RunStartResponseSchema, type WorkflowDefinition, type WorkflowEdge, type WorkflowMetadata, type WorkflowNode } from "@tinyflow/schemas";
import { WorkflowWorker } from "@tinyflow/worker";
import { SESSION, definition, edge, id, makeDatabaseTestApp, makeTestApp, node, type TestUser } from "./test-helpers.js";

// The routes are tested against a real PostgreSQL (decision P1). Those tests are
// skipped unless TEST_DATABASE_URL points at a disposable server.
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = id(404);
const WORKFLOW_NOT_FOUND = { error: "Workflow not found", code: "NOT_FOUND" };
const RUN_NOT_FOUND = { error: "Run not found", code: "NOT_FOUND" };

/** The largest trigger payload a start accepts, as UTF-8 JSON. */
const MAX_PAYLOAD_BYTES = 256 * 1024;

type Method = "get" | "post" | "put" | "patch";

/** The three routes of this step. `path` is given the id of a workflow, or for the rerun the id of a run. */
const routes: { name: string; path: (resourceId: string) => string; notFound: object }[] = [
	{ name: "POST /api/workflows/:id/runs", path: (workflowId) => `/api/workflows/${workflowId}/runs`, notFound: WORKFLOW_NOT_FOUND },
	{ name: "POST /api/workflows/:id/draft/runs", path: (workflowId) => `/api/workflows/${workflowId}/draft/runs`, notFound: WORKFLOW_NOT_FOUND },
	{ name: "POST /api/runs/:runId/rerun", path: (runId) => `/api/runs/${runId}/rerun`, notFound: RUN_NOT_FOUND },
];

/** The two routes that take a payload. */
const payloadRoutes = routes.slice(0, 2);

/** A definition for the draft of this workflow: a trigger wired to an end node unless told otherwise. */
function draftOf(workflowId: string, nodes: WorkflowNode[] = [node(1, "manualTrigger"), node(2, "end")], edges: WorkflowEdge[] = [edge(1, 1, 2)]): WorkflowDefinition {
	return { ...definition(nodes, edges), id: workflowId };
}

/** A draft that can be saved and not run: its `set` node has no config, and nothing leads to its end node. */
const brokenDraftOf = (workflowId: string) => draftOf(workflowId, [node(1, "manualTrigger"), node(2, "set"), node(3, "end")], [edge(1, 1, 2)]);

/** A draft whose run shows what it was given: it ends with `{ greeting: "<word> <trigger.user>" }`. */
const greetingDraftOf =
	(word: string) =>
	(workflowId: string): WorkflowDefinition =>
		draftOf(
			workflowId,
			[
				node(1, "manualTrigger", { name: "start" }),
				node(2, "set", { name: "shape", config: { fields: [{ name: "greeting", value: `${word} {{ trigger.user }}` }] } }),
				node(3, "end", { config: { output: { greeting: "{{ nodes.shape.output.greeting }}" } } }),
			],
			[edge(1, 1, 2), edge(2, 2, 3)],
		);

function send(app: Express, cookie: string | null, method: Method, path: string, body?: unknown, idempotencyKey?: string): request.Test {
	const req = request(app)[method](path);
	if (cookie !== null) req.set("Cookie", cookie);
	if (idempotencyKey !== undefined) req.set("Idempotency-Key", idempotencyKey);
	return body === undefined ? req : req.send(body as object);
}

/** Sends the text as the JSON body: for what `JSON.stringify` would not write, such as a `__proto__` key. */
const sendText = (app: Express, cookie: string, path: string, json: string): request.Test =>
	request(app).post(path).set("Cookie", cookie).set("Content-Type", "application/json").send(json);

/** A string that is exactly `bytes` bytes as JSON. */
const textOfJsonSize = (bytes: number): string => "x".repeat(bytes - 2);

/** Arrays inside arrays, `depth` levels deep. */
const nested = (depth: number): unknown => (depth === 0 ? "bottom" : [nested(depth - 1)]);

afterEach(() => {
	vi.restoreAllMocks();
});

// What is decided before a workflow or a run is looked up. The store of this
// app is an empty object: a request that reached it would be answered with a 500.
describe("run start routes, before the database", () => {
	const app = makeTestApp().app;
	const post = (path: string, body?: unknown, idempotencyKey?: string) => send(app, SESSION, "post", path, body, idempotencyKey);

	it.each(routes)("$name requires a session", async ({ path }) => {
		const res = await send(app, null, "post", path(id(1)));

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Authentication required", code: "UNAUTHENTICATED" });
	});

	it.each(routes)("$name answers an id that is not a UUID like a resource that does not exist", async ({ path }) => {
		const res = await post(path("42"), { payload: {} });

		expect(res.status).toBe(404);
		expect(res.body.code).toBe("NOT_FOUND");
	});

	it("POST /api/runs/:runId/rerun says that it is the run that was not found", async () => {
		expect((await post("/api/runs/42/rerun")).body).toEqual(RUN_NOT_FOUND);
		expect((await post("/api/runs/not-a-run/rerun", { version: "latest" })).body).toEqual(RUN_NOT_FOUND);
	});

	it.each(routes)("$name refuses a body that is not JSON", async ({ path }) => {
		const res = await request(app).post(path(id(1))).set("Cookie", SESSION).set("Content-Type", "text/plain").send("payload=1");

		expect(res.status).toBe(415);
		expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
	});

	describe("the body", () => {
		it.each([
			["version 0, the number of the draft", { version: 0 }, ["version"]],
			["a version that is text", { version: "1" }, ["version"]],
			["the word latest: the latest version is run when none is named", { version: "latest" }, ["version"]],
			["a version with a fraction", { version: 1.5 }, ["version"]],
			["a version that is null", { version: null }, ["version"]],
			["a version larger than the column holds", { version: 2_147_483_648 }, ["version"]],
			["a revision: that belongs to a test run", { payload: {}, revision: 1 }, []],
			["a key it does not know", { payload: {}, mode: "test" }, []],
			["an array", [], []],
		])("POST /api/workflows/:id/runs with %s is a 400 that says where", async (_label, body, path) => {
			const res = await post(`/api/workflows/${id(1)}/runs`, body);

			expect(res.status).toBe(400);
			expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
			expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
		});

		it.each([
			["revision 0", { revision: 0 }, ["revision"]],
			["a revision that is text", { revision: "1" }, ["revision"]],
			["a revision that is null", { revision: null }, ["revision"]],
			["a revision larger than the column holds", { revision: 2_147_483_648 }, ["revision"]],
			["a version: a test run executes the draft", { version: 1 }, []],
			["a definition: what is run is the saved draft", { definition: draftOf(id(1)) }, []],
			["an array", [], []],
		])("POST /api/workflows/:id/draft/runs with %s is a 400 that says where", async (_label, body, path) => {
			const res = await post(`/api/workflows/${id(1)}/draft/runs`, body);

			expect(res.status).toBe(400);
			expect(res.body).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
			expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
		});

		it.each([
			["a version number", { version: 2 }, ["version"]],
			["a word it does not know", { version: "newest" }, ["version"]],
			["a version that is null", { version: null }, ["version"]],
			["a payload: a rerun uses the payload of the run it repeats", { payload: {} }, []],
			["a key it does not know", { version: "same", force: true }, []],
			["an array", [], []],
		])("POST /api/runs/:runId/rerun with %s is a 400 that says where", async (_label, body, path) => {
			const res = await post(`/api/runs/${id(1)}/rerun`, body);

			expect(res.status).toBe(400);
			expect(res.body).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
			expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
		});
	});

	describe.each(payloadRoutes)("the payload of $name", ({ path }) => {
		it.each([
			["a __proto__ key", '{ "payload": { "__proto__": { "admin": true } } }', "__proto__"],
			["a __proto__ key further down", '{ "payload": [{ "list": [{ "__proto__": 1 }] }] }', "__proto__"],
			["a NUL character in a string", JSON.stringify({ payload: { text: "a\u0000b" } }), "$.text"],
			["a NUL character in a key", JSON.stringify({ payload: { "a\u0000b": 1 } }), "$"],
			["half of a surrogate pair", JSON.stringify({ payload: "\ud83d" }), "$"],
			["more than 64 levels of nesting", JSON.stringify({ payload: nested(70) }), "nested"],
		])("with %s is a 400 at `payload`", async (_label, json, hint) => {
			const res = await sendText(app, SESSION, path(id(1)), json);

			expect(res.status).toBe(400);
			expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
			expect(res.body.details).toEqual([{ path: ["payload"], message: expect.stringContaining(hint) }]);
		});

		it("of more than 256 KiB is a 413", async () => {
			const res = await post(path(id(1)), { payload: textOfJsonSize(MAX_PAYLOAD_BYTES + 1) });

			expect(res.status).toBe(413);
			expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toEqual({ error: `Payload is larger than ${MAX_PAYLOAD_BYTES} bytes`, code: "PAYLOAD_TOO_LARGE" });
		});

		it("is measured in bytes, not characters", async () => {
			// Each of these characters is one UTF-16 unit and three bytes.
			const res = await post(path(id(1)), { payload: "€".repeat(MAX_PAYLOAD_BYTES / 3) });

			expect(res.status).toBe(413);
		});

		it("that is too large and cannot be stored either is a 400", async () => {
			const res = await post(path(id(1)), { payload: { text: "a\u0000b", filler: textOfJsonSize(MAX_PAYLOAD_BYTES + 1) } });

			expect(res.status).toBe(400);
			expect(res.body.details).toEqual([{ path: ["payload"], message: expect.any(String) }]);
		});

		it("is not looked at when the body is refused as a whole", async () => {
			const res = await post(path(id(1)), { payload: textOfJsonSize(MAX_PAYLOAD_BYTES + 1), unknown: true });

			expect(res.status).toBe(400);
			expect(res.body.details).toEqual([{ path: [], message: expect.any(String) }]);
		});
	});

	it("a body of more than 1 MB is a 413 that names the limit of the body", async () => {
		const res = await post(`/api/workflows/${id(1)}/runs`, { payload: "x".repeat(1024 * 1024) });

		expect(res.status).toBe(413);
		expect(res.body).toEqual({ error: "Request body is larger than 1048576 bytes", code: "PAYLOAD_TOO_LARGE" });
	});

	describe.each(routes)("the Idempotency-Key of $name", ({ path }) => {
		it.each([
			["that is empty", "", "Key must not be empty"],
			["of 256 characters", "k".repeat(256), "Key must be at most 255 characters"],
		])("%s is a 400 that names the header", async (_label, key, message) => {
			const res = await post(path(id(1)), undefined, key);

			expect(res.status).toBe(400);
			expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toEqual({ error: "Idempotency-Key header is not valid", code: "VALIDATION_FAILED", details: [{ path: ["Idempotency-Key"], message }] });
		});

		it("is checked after the body", async () => {
			const res = await post(path(id(1)), { unknown: true }, "k".repeat(256));

			expect(res.status).toBe(400);
			expect(res.body.error).toBe("Request body is not valid");
		});
	});
});

describe.skipIf(!url)("run start routes", { timeout: 30_000 }, () => {
	let t: TestDatabase;
	let app: Express;
	let registry: NodeRegistry;
	let alice: TestUser;
	let bob: TestUser;

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		({ app, registry, alice, bob } = await makeDatabaseTestApp(t));
	});

	afterAll(async () => {
		await t?.destroy();
	});

	beforeEach(async () => {
		await t.pool.query("TRUNCATE workflows CASCADE");
	});

	const as = (user: TestUser, method: Method, path: string, body?: unknown, idempotencyKey?: string) => send(app, user.cookie, method, `/api${path}`, body, idempotencyKey);

	/** A workflow of this user. Its draft (revision 1) can be published and run unless another one is given. */
	async function create(user: TestUser, draft: (workflowId: string) => WorkflowDefinition = draftOf): Promise<WorkflowMetadata> {
		const res = await as(user, "post", "/workflows", { name: "Orders", definition: draft(id(900)) });
		expect(res.status).toBe(201);
		return res.body;
	}

	const save = (user: TestUser, workflowId: string, revision: number, definition: unknown = draftOf(workflowId)) =>
		as(user, "put", `/workflows/${workflowId}/draft`, { definition, revision });
	const archive = (user: TestUser, workflowId: string, archived = true) => as(user, "patch", `/workflows/${workflowId}`, { archived });
	const validate = (user: TestUser, workflowId: string) => as(user, "post", `/workflows/${workflowId}/draft/validate`);

	async function publish(user: TestUser, workflowId: string): Promise<void> {
		expect((await as(user, "post", `/workflows/${workflowId}/publish`)).status).toBe(201);
	}

	/** A workflow of this user with its draft published as version 1. */
	async function published(user: TestUser, draft: (workflowId: string) => WorkflowDefinition = draftOf): Promise<string> {
		const { id: workflowId } = await create(user, draft);
		await publish(user, workflowId);
		return workflowId;
	}

	const start = (user: TestUser, workflowId: string, body?: unknown, idempotencyKey?: string) => as(user, "post", `/workflows/${workflowId}/runs`, body, idempotencyKey);
	const testRun = (user: TestUser, workflowId: string, body?: unknown, idempotencyKey?: string) =>
		as(user, "post", `/workflows/${workflowId}/draft/runs`, body, idempotencyKey);
	const rerun = (user: TestUser, runId: string, body?: unknown, idempotencyKey?: string) => as(user, "post", `/runs/${runId}/rerun`, body, idempotencyKey);

	/** Checks the answer of a start that created a run, and returns the run's id. */
	function started(res: request.Response, mode: "published" | "test"): string {
		expect(res.body).toEqual({ runId: expect.any(String), status: "queued", mode });
		expect(res.status).toBe(202);
		expect(RunStartResponseSchema.strict().safeParse(res.body).success).toBe(true);
		// The id is in the body: a start does not point at the run with a header.
		expect(res.headers.location).toBeUndefined();
		return res.body.runId;
	}

	interface RunRow {
		id: string;
		workflow_id: string;
		workflow_version_id: string | null;
		draft_snapshot_id: string | null;
		rerun_of_run_id: string | null;
		status: string;
		trigger_payload_json: unknown;
		payload_is_sql_null: boolean;
		version: number | null;
	}

	const rows = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await t.pool.query(sql, params)).rows as T[];
	const count = async (table: string) => (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))[0].n;

	/** A run as it is stored, with the number of the version it executes. */
	const runRow = async (runId: string) =>
		(
			await rows<RunRow>(
				`
				SELECT r.*, r.trigger_payload_json IS NULL AS payload_is_sql_null, v.version
				FROM runs r LEFT JOIN workflow_versions v ON v.id = r.workflow_version_id
				WHERE r.id = $1
				`,
				[runId],
			)
		)[0];

	const snapshots = (workflowId: string) => rows<{ id: string; definition_json: unknown }>("SELECT id, definition_json FROM draft_snapshots WHERE workflow_id = $1", [workflowId]);

	/** The run's steps by node number. */
	async function stepsOf(runId: string): Promise<Record<number, { status: string; input_json: unknown; output_json: unknown }>> {
		const steps = await rows<{ node_id: string; status: string; input_json: unknown; output_json: unknown }>(
			"SELECT node_id, status, input_json, output_json FROM step_executions WHERE run_id = $1",
			[runId],
		);
		return Object.fromEntries(steps.map(({ node_id, ...step }) => [Number(node_id.slice(-12)), step]));
	}

	/** Ends a run without a worker: no job left, and a final status. */
	async function finish(runId: string, status = "succeeded"): Promise<void> {
		await t.pool.query("DELETE FROM jobs WHERE step_execution_id IN (SELECT id FROM step_executions WHERE run_id = $1)", [runId]);
		await t.pool.query("UPDATE step_executions SET status = 'succeeded' WHERE run_id = $1", [runId]);
		await t.pool.query("UPDATE runs SET status = $2, started_at = NOW(), finished_at = NOW() WHERE id = $1", [runId, status]);
	}

	/** Lets a real worker process jobs until the run is over, and returns the status the run ended with. */
	async function work(runId: string): Promise<string> {
		// Without this, a worker that is shown no row is waited for until the deadline below.
		await assertWorkerSeesEveryRow(t);
		const worker = new WorkflowWorker({ store: t.worker.db, registry, logger: { log: () => {} }, log: () => {}, random: () => 0, pollIntervalMs: 5 });
		const deadline = Date.now() + 20_000;
		for (;;) {
			const worked = await worker.runOnce();
			const { status } = await runRow(runId);
			if (status === "succeeded" || status === "failed") return status;
			if (Date.now() > deadline) throw new Error(`Run ${runId} is still ${status}`);
			if (!worked) await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	/** A finished run of version 1 of a new workflow of this user. */
	async function finishedRun(user: TestUser, payload: unknown = { user: "ada" }): Promise<{ workflowId: string; runId: string }> {
		const workflowId = await published(user);
		const runId = started(await start(user, workflowId, { payload }), "published");
		await finish(runId);
		return { workflowId, runId };
	}

	/** Replaces what is stored as version 1 of the workflow. */
	const storeAsVersion = (workflowId: string, stored: unknown) =>
		t.pool.query("UPDATE workflow_versions SET definition_json = $2::jsonb WHERE workflow_id = $1 AND version = 1", [workflowId, JSON.stringify(stored)]);

	/** What no save and no publish would have let in. */
	const NOT_A_DEFINITION = { schemaVersion: 1, nodes: "none" };

	describe("every route", () => {
		it.each(routes)("$name answers another user's resource exactly like one that does not exist", async ({ path, notFound }) => {
			const { workflowId, runId } = await finishedRun(alice);
			const theirs = path(notFound === RUN_NOT_FOUND ? runId : workflowId);

			const foreign = await send(app, bob.cookie, "post", theirs, {}, "key-of-bob");
			const missing = await send(app, bob.cookie, "post", path(UNKNOWN_ID), {}, "key-of-bob");

			expect(foreign.status).toBe(404);
			expect(foreign.body).toEqual(notFound);
			expect(missing.status).toBe(404);
			expect(missing.body).toEqual(foreign.body);
			// Nothing was started or recorded for alice's workflow.
			expect(await count("runs")).toBe(1);
			expect(await count("trigger_deliveries")).toBe(0);
		});

		it.each(routes)("$name looks at the request before it looks for the resource", async ({ path }) => {
			expect((await send(app, alice.cookie, "post", path(UNKNOWN_ID), { unknown: true })).status).toBe(400);
			expect((await send(app, alice.cookie, "post", path(UNKNOWN_ID), {}, "k".repeat(256))).status).toBe(400);
		});

		it.each(payloadRoutes)("$name refuses a payload that is too large before it looks for the workflow", async ({ path }) => {
			const res = await send(app, alice.cookie, "post", path(UNKNOWN_ID), { payload: textOfJsonSize(MAX_PAYLOAD_BYTES + 1) });

			expect(res.status).toBe(413);
		});
	});

	describe("POST /api/workflows/:id/runs", () => {
		it("starts a run of the latest version and answers 202 with its id", async () => {
			const workflowId = await published(alice);

			const runId = started(await start(alice, workflowId, { payload: { order: 7 } }), "published");

			expect(await runRow(runId)).toMatchObject({
				workflow_id: workflowId,
				version: 1,
				draft_snapshot_id: null,
				rerun_of_run_id: null,
				status: "queued",
				trigger_payload_json: { order: 7 },
			});
			expect(await stepsOf(runId)).toEqual({ 1: { status: "pending", input_json: { order: 7 }, output_json: null } });
			expect(await count("jobs")).toBe(1);
		});

		it("a worker runs it to the end", async () => {
			const workflowId = await published(alice, greetingDraftOf("hello"));
			const runId = started(await start(alice, workflowId, { payload: { user: "ada" } }), "published");

			expect(await work(runId)).toBe("succeeded");

			const steps = await stepsOf(runId);
			expect(steps[1]).toMatchObject({ status: "succeeded", input_json: { user: "ada" }, output_json: { user: "ada" } });
			expect(steps[2]).toMatchObject({ status: "succeeded", output_json: { user: "ada", greeting: "hello ada" } });
			expect(steps[3]).toMatchObject({ status: "succeeded", output_json: { greeting: "hello ada" } });
			expect(await count("jobs")).toBe(0);
		});

		it.each([
			["no body", undefined],
			["an empty object", {}],
			["a payload that is null", { payload: null }],
		])("takes %s and starts the run without a payload", async (_label, body) => {
			const workflowId = await published(alice);

			const runId = started(await start(alice, workflowId, body), "published");

			expect(await runRow(runId)).toMatchObject({ trigger_payload_json: null, payload_is_sql_null: true });
			// The trigger node then starts from an empty object.
			expect(await work(runId)).toBe("succeeded");
			expect((await stepsOf(runId))[1].output_json).toEqual({});
		});

		it.each([
			["an array", [1, "two", null]],
			["text", "hello"],
			["zero", 0],
			["false", false],
			["an empty object", {}],
		])("takes %s as the payload", async (_label, payload) => {
			const workflowId = await published(alice);

			const runId = started(await start(alice, workflowId, { payload }), "published");

			expect(await runRow(runId)).toMatchObject({ trigger_payload_json: payload, payload_is_sql_null: false });
		});

		it("takes a payload of exactly 256 KiB, and a worker can run it", async () => {
			const workflowId = await published(alice);
			const payload = textOfJsonSize(MAX_PAYLOAD_BYTES);

			const runId = started(await start(alice, workflowId, { payload }), "published");

			expect((await runRow(runId)).trigger_payload_json).toBe(payload);
			expect(await work(runId)).toBe("succeeded");
		});

		it("refuses a payload one byte larger, and starts nothing", async () => {
			const workflowId = await published(alice);

			const res = await start(alice, workflowId, { payload: textOfJsonSize(MAX_PAYLOAD_BYTES + 1) });

			expect(res.status).toBe(413);
			expect(res.body.code).toBe("PAYLOAD_TOO_LARGE");
			expect(await count("runs")).toBe(0);
		});

		it("runs the version that is named, and the latest one otherwise", async () => {
			const workflowId = await published(alice);
			await publish(alice, workflowId);
			await publish(alice, workflowId);

			const named = started(await start(alice, workflowId, { version: 2 }), "published");
			const latest = started(await start(alice, workflowId), "published");

			expect((await runRow(named)).version).toBe(2);
			expect((await runRow(latest)).version).toBe(3);
		});

		it("runs what was published, not the draft that was saved since", async () => {
			const workflowId = await published(alice, greetingDraftOf("hello"));
			expect((await save(alice, workflowId, 1, greetingDraftOf("goodbye")(workflowId))).status).toBe(200);

			const runId = started(await start(alice, workflowId, { payload: { user: "ada" } }), "published");

			expect(await work(runId)).toBe("succeeded");
			expect((await stepsOf(runId))[3].output_json).toEqual({ greeting: "hello ada" });
		});

		describe("refusals", () => {
			it("answers a workflow that was never published with 409 NOT_PUBLISHED, also when a version is named", async () => {
				const { id: workflowId } = await create(alice);

				for (const body of [undefined, { version: 1 }]) {
					const res = await start(alice, workflowId, body);

					expect(res.status).toBe(409);
					expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
					expect(res.body).toEqual({ error: "Workflow has no published version. Publish its draft to run it", code: "NOT_PUBLISHED" });
				}
				expect(await count("runs")).toBe(0);
			});

			it("answers a version the workflow does not have with 404 Version not found", async () => {
				const workflowId = await published(alice);

				const res = await start(alice, workflowId, { version: 2 });

				expect(res.status).toBe(404);
				expect(res.body).toEqual({ error: "Version not found", code: "NOT_FOUND" });
				expect(await count("runs")).toBe(0);
			});

			it("answers an archived workflow with 409 WORKFLOW_ARCHIVED, and starts it again once it is restored", async () => {
				const workflowId = await published(alice);
				await archive(alice, workflowId);

				const res = await start(alice, workflowId);

				expect(res.status).toBe(409);
				expect(res.body).toEqual({ error: "Workflow is archived. Restore it to start a run", code: "WORKFLOW_ARCHIVED" });
				expect(await count("runs")).toBe(0);

				await archive(alice, workflowId, false);
				started(await start(alice, workflowId), "published");
			});

			it.each(["webhookTrigger", "scheduleTrigger"] as const)("answers a version that starts with a %s node with 409 TRIGGER_NOT_MANUAL", async (kind) => {
				// No node of this kind is implemented yet, so such a version cannot be published: it is stored directly.
				const workflowId = await published(alice);
				await storeAsVersion(workflowId, { ...draftOf(workflowId, [node(1, kind), node(2, "end")]), version: 1 });

				const res = await start(alice, workflowId, { payload: {} }, "order-7");

				expect(res.status).toBe(409);
				expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
				expect(res.body).toEqual({ error: "This version does not start with a manual trigger and cannot be started by hand", code: "TRIGGER_NOT_MANUAL" });
				expect(await count("runs")).toBe(0);
				expect(await count("trigger_deliveries")).toBe(0);
			});

			it("refuses in this order: archived, never published, the named version", async () => {
				const { id: unpublished } = await create(alice);
				await archive(alice, unpublished);
				const workflowId = await published(alice);
				await archive(alice, workflowId);

				expect((await start(alice, unpublished, { version: 9 })).body.code).toBe("WORKFLOW_ARCHIVED");
				expect((await start(alice, workflowId, { version: 9 })).body.code).toBe("WORKFLOW_ARCHIVED");

				await archive(alice, unpublished, false);
				expect((await start(alice, unpublished, { version: 9 })).body.code).toBe("NOT_PUBLISHED");
			});

			it.each([
				["is not a definition", () => NOT_A_DEFINITION],
				["has no trigger node", (workflowId: string) => ({ ...draftOf(workflowId, [node(2, "end")], []), version: 1 })],
				["has two trigger nodes", (workflowId: string) => ({ ...draftOf(workflowId, [node(1, "manualTrigger"), node(2, "manualTrigger")], []), version: 1 })],
			])("answers a stored version that %s with a 500, logs it, and starts nothing", async (_label, stored) => {
				const workflowId = await published(alice);
				await storeAsVersion(workflowId, stored(workflowId));
				const logged = vi.spyOn(console, "error").mockImplementation(() => {});

				const res = await start(alice, workflowId, { payload: {} }, "order-7");

				expect(res.status).toBe(500);
				expect(res.body).toEqual({ error: "Internal server error", code: "INTERNAL_ERROR" });
				expect(logged).toHaveBeenCalledTimes(1);
				expect(await count("runs")).toBe(0);
				expect(await count("trigger_deliveries")).toBe(0);
			});
		});

		describe("with an Idempotency-Key", () => {
			it("starts one run for the key: the second request gets the first run back with a 200", async () => {
				const workflowId = await published(alice);
				const runId = started(await start(alice, workflowId, { payload: { order: 7 } }, "order-7"), "published");

				const again = await start(alice, workflowId, { payload: { order: 8 } }, "order-7");

				expect(again.status).toBe(200);
				expect(RunStartResponseSchema.strict().safeParse(again.body).success).toBe(true);
				expect(again.body).toEqual({ runId, status: "queued", mode: "published" });
				expect(again.headers.location).toBeUndefined();
				expect(await count("runs")).toBe(1);
				// The body of the second request is not compared and not used.
				expect((await runRow(runId)).trigger_payload_json).toEqual({ order: 7 });
			});

			it("reports the status the run has by now", async () => {
				const workflowId = await published(alice, greetingDraftOf("hello"));
				const runId = started(await start(alice, workflowId, { payload: { user: "ada" } }, "order-7"), "published");
				expect(await work(runId)).toBe("succeeded");

				const again = await start(alice, workflowId, { payload: { user: "ada" } }, "order-7");

				expect(again.status).toBe(200);
				expect(again.body).toEqual({ runId, status: "succeeded", mode: "published" });
			});

			it("starts one run when the same key arrives several times at once", async () => {
				const workflowId = await published(alice);

				const answers = await Promise.all(Array.from({ length: 6 }, () => start(alice, workflowId, { payload: {} }, "order-7")));

				expect(answers.map((res) => res.status).sort()).toEqual([200, 200, 200, 200, 200, 202]);
				expect(new Set(answers.map((res) => res.body.runId)).size).toBe(1);
				expect(await count("runs")).toBe(1);
			});

			it("starts a run per key, and one per request without a key", async () => {
				const workflowId = await published(alice);

				const ids = [
					started(await start(alice, workflowId, {}, "a"), "published"),
					started(await start(alice, workflowId, {}, "b"), "published"),
					started(await start(alice, workflowId, {}), "published"),
					started(await start(alice, workflowId, {}), "published"),
				];

				expect(new Set(ids).size).toBe(4);
			});

			it("takes a key of 255 characters", async () => {
				const workflowId = await published(alice);
				const key = "k".repeat(255);

				const runId = started(await start(alice, workflowId, {}, key), "published");

				expect((await start(alice, workflowId, {}, key)).body.runId).toBe(runId);
			});

			it("keeps the keys of each workflow apart", async () => {
				const one = await published(alice);
				const other = await published(alice);

				const first = started(await start(alice, one, {}, "same"), "published");
				const second = started(await start(alice, other, {}, "same"), "published");

				expect(second).not.toBe(first);
			});

			it("answers a repeated key although the workflow was archived since, and refuses a new key", async () => {
				const workflowId = await published(alice);
				const runId = started(await start(alice, workflowId, {}, "order-7"), "published");
				await archive(alice, workflowId);

				const again = await start(alice, workflowId, { version: 9 }, "order-7");

				expect(again.status).toBe(200);
				expect(again.body.runId).toBe(runId);
				expect((await start(alice, workflowId, {}, "order-8")).body.code).toBe("WORKFLOW_ARCHIVED");
			});

			it("does not keep the key of a start that was refused", async () => {
				const { id: workflowId } = await create(alice);
				expect((await start(alice, workflowId, {}, "order-7")).body.code).toBe("NOT_PUBLISHED");

				await publish(alice, workflowId);

				started(await start(alice, workflowId, {}, "order-7"), "published");
			});
		});
	});

	describe("POST /api/workflows/:id/draft/runs", () => {
		it("starts a test run of a copy of the draft and answers 202 with its id", async () => {
			const { id: workflowId } = await create(alice);

			const runId = started(await testRun(alice, workflowId, { payload: { order: 7 } }), "test");

			const copies = await snapshots(workflowId);
			expect(copies).toEqual([{ id: expect.any(String), definition_json: draftOf(workflowId) }]);
			expect(await runRow(runId)).toMatchObject({
				workflow_id: workflowId,
				workflow_version_id: null,
				draft_snapshot_id: copies[0].id,
				rerun_of_run_id: null,
				status: "queued",
				trigger_payload_json: { order: 7 },
			});
			expect(await stepsOf(runId)).toEqual({ 1: { status: "pending", input_json: { order: 7 }, output_json: null } });
		});

		it("needs no published version, and publishes nothing", async () => {
			const { id: workflowId } = await create(alice);

			started(await testRun(alice, workflowId), "test");

			expect(await count("workflow_versions")).toBe(0);
			expect((await as(alice, "get", `/workflows/${workflowId}`)).body).toMatchObject({ latestVersion: null, draftRevision: 1 });
		});

		it("a worker runs it to the end", async () => {
			const { id: workflowId } = await create(alice, greetingDraftOf("hello"));
			const runId = started(await testRun(alice, workflowId, { payload: { user: "ada" } }), "test");

			expect(await work(runId)).toBe("succeeded");

			const steps = await stepsOf(runId);
			expect(steps[1]).toMatchObject({ status: "succeeded", output_json: { user: "ada" } });
			expect(steps[3]).toMatchObject({ status: "succeeded", output_json: { greeting: "hello ada" } });
		});

		it("runs the draft as it was when the run was started, whatever is saved afterwards", async () => {
			const { id: workflowId } = await create(alice, greetingDraftOf("hello"));
			const runId = started(await testRun(alice, workflowId, { payload: { user: "ada" } }), "test");

			expect((await save(alice, workflowId, 1, greetingDraftOf("goodbye")(workflowId))).status).toBe(200);

			expect(await work(runId)).toBe("succeeded");
			expect((await stepsOf(runId))[3].output_json).toEqual({ greeting: "hello ada" });
			// A test run started now runs the new draft.
			const next = started(await testRun(alice, workflowId, { payload: { user: "ada" } }), "test");
			expect(await work(next)).toBe("succeeded");
			expect((await stepsOf(next))[3].output_json).toEqual({ greeting: "goodbye ada" });
		});

		it("runs the draft, not the version that was published before it was changed", async () => {
			const workflowId = await published(alice, greetingDraftOf("hello"));
			expect((await save(alice, workflowId, 1, greetingDraftOf("goodbye")(workflowId))).status).toBe(200);

			const runId = started(await testRun(alice, workflowId, { payload: { user: "ada" } }), "test");

			expect(await work(runId)).toBe("succeeded");
			expect((await stepsOf(runId))[3].output_json).toEqual({ greeting: "goodbye ada" });
		});

		it.each([
			["no body", undefined],
			["an empty object", {}],
			["a payload that is null", { payload: null }],
		])("takes %s and starts the run without a payload", async (_label, body) => {
			const { id: workflowId } = await create(alice);

			const runId = started(await testRun(alice, workflowId, body), "test");

			expect(await runRow(runId)).toMatchObject({ trigger_payload_json: null, payload_is_sql_null: true });
		});

		it("runs the draft when it is at the revision that is named", async () => {
			const { id: workflowId } = await create(alice);
			expect((await save(alice, workflowId, 1)).status).toBe(200);

			started(await testRun(alice, workflowId, { revision: 2 }), "test");
		});

		describe("refusals", () => {
			it("answers a draft that is not valid with 422 WORKFLOW_INVALID and the errors of a validation", async () => {
				const { id: workflowId } = await create(alice, brokenDraftOf);

				const res = await testRun(alice, workflowId, { payload: {} }, "try-1");

				expect(res.status).toBe(422);
				expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
				expect(res.body).toEqual({
					error: "Draft is not valid and cannot be run",
					code: "WORKFLOW_INVALID",
					details: [
						{ code: "UNREACHABLE_NODE", message: expect.any(String), nodeId: id(3) },
						{ code: "INVALID_NODE_CONFIG", message: expect.any(String), nodeId: id(2) },
					],
				});
				expect(res.body.details).toEqual((await validate(alice, workflowId)).body.errors);
				expect(await count("runs")).toBe(0);
				expect(await count("draft_snapshots")).toBe(0);
				expect(await count("trigger_deliveries")).toBe(0);
			});

			it("cannot run the empty draft of a new workflow: it has no trigger", async () => {
				const created = await as(alice, "post", "/workflows", { name: "Orders" });

				const res = await testRun(alice, created.body.id);

				expect(res.status).toBe(422);
				expect(res.body.details).toEqual([{ code: "NO_TRIGGER", message: "Workflow must have exactly one trigger node" }]);
			});

			it("answers a revision the draft is not at with 409 DRAFT_CONFLICT and the current revision", async () => {
				const { id: workflowId } = await create(alice);
				expect((await save(alice, workflowId, 1)).status).toBe(200);

				for (const revision of [1, 3]) {
					const res = await testRun(alice, workflowId, { revision });

					expect(res.status).toBe(409);
					expect(res.body).toEqual({ error: "Draft has changed since the revision this test run is based on", code: "DRAFT_CONFLICT", details: [{ revision: 2 }] });
				}
				expect(await count("runs")).toBe(0);
				expect(await count("draft_snapshots")).toBe(0);
			});

			it("answers an archived workflow with 409 WORKFLOW_ARCHIVED, and runs it again once it is restored", async () => {
				const { id: workflowId } = await create(alice);
				await archive(alice, workflowId);

				const res = await testRun(alice, workflowId);

				expect(res.status).toBe(409);
				expect(res.body).toEqual({ error: "Workflow is archived. Restore it to start a run", code: "WORKFLOW_ARCHIVED" });
				expect(await count("draft_snapshots")).toBe(0);

				await archive(alice, workflowId, false);
				started(await testRun(alice, workflowId), "test");
			});

			it("refuses in this order: archived, stale revision, invalid draft", async () => {
				const { id: workflowId } = await create(alice, brokenDraftOf);

				expect((await testRun(alice, workflowId)).body.code).toBe("WORKFLOW_INVALID");
				expect((await testRun(alice, workflowId, { revision: 5 })).body.code).toBe("DRAFT_CONFLICT");

				await archive(alice, workflowId);
				expect((await testRun(alice, workflowId, { revision: 5 })).body.code).toBe("WORKFLOW_ARCHIVED");
			});

			it("answers a stored draft that is not a definition with a 500, logs it, and starts nothing", async () => {
				const { id: workflowId } = await create(alice);
				await t.pool.query("UPDATE workflow_drafts SET definition_json = $2::jsonb WHERE workflow_id = $1", [workflowId, JSON.stringify(NOT_A_DEFINITION)]);
				const logged = vi.spyOn(console, "error").mockImplementation(() => {});

				const res = await testRun(alice, workflowId);

				expect(res.status).toBe(500);
				expect(res.body).toEqual({ error: "Internal server error", code: "INTERNAL_ERROR" });
				expect(logged).toHaveBeenCalledTimes(1);
				expect(await count("runs")).toBe(0);
				expect(await count("draft_snapshots")).toBe(0);
			});
		});

		describe("with an Idempotency-Key", () => {
			it("starts one test run for the key, and copies the draft once", async () => {
				const { id: workflowId } = await create(alice);
				const runId = started(await testRun(alice, workflowId, {}, "try-1"), "test");

				const again = await testRun(alice, workflowId, {}, "try-1");

				expect(again.status).toBe(200);
				expect(again.body).toEqual({ runId, status: "queued", mode: "test" });
				expect(await count("runs")).toBe(1);
				expect(await count("draft_snapshots")).toBe(1);
			});

			it("answers a repeated key although the draft cannot be run any more", async () => {
				const { id: workflowId } = await create(alice);
				const runId = started(await testRun(alice, workflowId, {}, "try-1"), "test");
				expect((await save(alice, workflowId, 1, brokenDraftOf(workflowId))).status).toBe(200);

				const again = await testRun(alice, workflowId, { revision: 1 }, "try-1");

				expect(again.status).toBe(200);
				expect(again.body.runId).toBe(runId);
				expect((await testRun(alice, workflowId, {}, "try-2")).body.code).toBe("WORKFLOW_INVALID");
			});

			it("shares its keys with the other starts of the workflow: `mode` tells which run the key started", async () => {
				const workflowId = await published(alice);
				const manual = started(await start(alice, workflowId, {}, "shared"), "published");

				const again = await testRun(alice, workflowId, {}, "shared");

				expect(again.status).toBe(200);
				expect(again.body).toEqual({ runId: manual, status: "queued", mode: "published" });
				expect(await count("draft_snapshots")).toBe(0);
			});

			it("starts one test run when the same key arrives several times at once", async () => {
				const { id: workflowId } = await create(alice);

				const answers = await Promise.all(Array.from({ length: 6 }, () => testRun(alice, workflowId, {}, "try-1")));

				expect(answers.map((res) => res.status).sort()).toEqual([200, 200, 200, 200, 200, 202]);
				expect(await count("runs")).toBe(1);
				expect(await count("draft_snapshots")).toBe(1);
			});
		});
	});

	describe("POST /api/runs/:runId/rerun", () => {
		it("starts a run of the same version with the same payload, and answers 202 with its id", async () => {
			const { workflowId, runId } = await finishedRun(alice, { order: 7 });
			const original = await runRow(runId);

			const again = started(await rerun(alice, runId), "published");

			expect(again).not.toBe(runId);
			expect(await runRow(again)).toMatchObject({
				workflow_id: workflowId,
				version: 1,
				draft_snapshot_id: null,
				rerun_of_run_id: runId,
				status: "queued",
				trigger_payload_json: { order: 7 },
			});
			expect(await stepsOf(again)).toEqual({ 1: { status: "pending", input_json: { order: 7 }, output_json: null } });
			// The run it repeats is as it was.
			expect(await runRow(runId)).toEqual(original);
		});

		it("a worker runs the run and its rerun to the same end", async () => {
			const workflowId = await published(alice, greetingDraftOf("hello"));
			const runId = started(await start(alice, workflowId, { payload: { user: "ada" } }), "published");
			expect(await work(runId)).toBe("succeeded");

			const again = started(await rerun(alice, runId), "published");
			expect(await work(again)).toBe("succeeded");

			expect(await stepsOf(again)).toEqual(await stepsOf(runId));
			expect((await stepsOf(again))[3].output_json).toEqual({ greeting: "hello ada" });
		});

		it.each([
			["no body", undefined],
			["an empty object", {}],
			["version same", { version: "same" }],
		])("with %s reruns the version the run executed, although a newer one exists", async (_label, body) => {
			const { workflowId, runId } = await finishedRun(alice);
			await publish(alice, workflowId);

			const again = started(await rerun(alice, runId, body), "published");

			expect((await runRow(again)).version).toBe(1);
		});

		it("with version latest runs the latest published version", async () => {
			const { workflowId, runId } = await finishedRun(alice, { order: 7 });
			await publish(alice, workflowId);

			const again = started(await rerun(alice, runId, { version: "latest" }), "published");

			expect(await runRow(again)).toMatchObject({ version: 2, rerun_of_run_id: runId, trigger_payload_json: { order: 7 } });
		});

		it.each(["succeeded", "failed", "canceled"])("reruns a run that %s", async (status) => {
			const workflowId = await published(alice);
			const runId = started(await start(alice, workflowId), "published");
			await finish(runId, status);

			started(await rerun(alice, runId), "published");
		});

		it("repeats a run that had no payload without one", async () => {
			const workflowId = await published(alice);
			const runId = started(await start(alice, workflowId), "published");
			await finish(runId);

			const again = started(await rerun(alice, runId), "published");

			expect((await runRow(again)).payload_is_sql_null).toBe(true);
		});

		it("links a rerun of a rerun to the run that was named", async () => {
			const { runId: first } = await finishedRun(alice);
			const second = started(await rerun(alice, first), "published");
			await finish(second);

			const third = started(await rerun(alice, second), "published");

			expect((await runRow(third)).rerun_of_run_id).toBe(second);
		});

		it("does not ask what kind of trigger the version starts with", async () => {
			const { workflowId, runId } = await finishedRun(alice);
			await storeAsVersion(workflowId, { ...draftOf(workflowId, [node(1, "webhookTrigger"), node(2, "end")]), version: 1 });

			started(await rerun(alice, runId), "published");
		});

		describe("of a test run", () => {
			it("runs the same copy of the draft, as a test run again, whatever the draft is now", async () => {
				const { id: workflowId } = await create(alice, greetingDraftOf("hello"));
				const runId = started(await testRun(alice, workflowId, { payload: { user: "ada" } }), "test");
				expect(await work(runId)).toBe("succeeded");
				expect((await save(alice, workflowId, 1, greetingDraftOf("goodbye")(workflowId))).status).toBe(200);

				const again = started(await rerun(alice, runId), "test");

				expect(await runRow(again)).toMatchObject({ workflow_version_id: null, draft_snapshot_id: (await runRow(runId)).draft_snapshot_id, rerun_of_run_id: runId });
				expect(await count("draft_snapshots")).toBe(1);
				expect(await work(again)).toBe("succeeded");
				expect((await stepsOf(again))[3].output_json).toEqual({ greeting: "hello ada" });
			});

			it("with version latest runs the latest published version, and is then not a test run", async () => {
				const workflowId = await published(alice);
				const runId = started(await testRun(alice, workflowId, { payload: { order: 7 } }), "test");
				await finish(runId);

				const again = started(await rerun(alice, runId, { version: "latest" }), "published");

				expect(await runRow(again)).toMatchObject({ version: 1, draft_snapshot_id: null, rerun_of_run_id: runId, trigger_payload_json: { order: 7 } });
			});

			it("with version latest is a 409 NOT_PUBLISHED when the workflow was never published", async () => {
				const { id: workflowId } = await create(alice);
				const runId = started(await testRun(alice, workflowId), "test");
				await finish(runId);

				const res = await rerun(alice, runId, { version: "latest" });

				expect(res.status).toBe(409);
				expect(res.body).toEqual({ error: "Workflow has no published version. Publish its draft to run it", code: "NOT_PUBLISHED" });
				expect(await count("runs")).toBe(1);
			});
		});

		describe("refusals", () => {
			it.each(["queued", "running", "waiting"])("answers a run that is %s with 409 RUN_NOT_FINISHED", async (status) => {
				const workflowId = await published(alice);
				const runId = started(await start(alice, workflowId), "published");
				await t.pool.query("UPDATE runs SET status = $2 WHERE id = $1", [runId, status]);

				const res = await rerun(alice, runId, {}, "again-1");

				expect(res.status).toBe(409);
				expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
				expect(res.body).toEqual({ error: "Run is not finished. Only a run that succeeded, failed, or was canceled can be rerun", code: "RUN_NOT_FINISHED" });
				expect(await count("runs")).toBe(1);
				expect(await count("trigger_deliveries")).toBe(0);
			});

			it("answers a run of an archived workflow with 409 WORKFLOW_ARCHIVED, before it asks whether the run is finished", async () => {
				const workflowId = await published(alice);
				const runId = started(await start(alice, workflowId), "published");
				await archive(alice, workflowId);

				const res = await rerun(alice, runId);

				expect(res.status).toBe(409);
				expect(res.body).toEqual({ error: "Workflow is archived. Restore it to start a run", code: "WORKFLOW_ARCHIVED" });

				await archive(alice, workflowId, false);
				expect((await rerun(alice, runId)).body.code).toBe("RUN_NOT_FINISHED");
			});

			it("answers the id of a workflow, which is not a run, with 404 Run not found", async () => {
				const { workflowId } = await finishedRun(alice);

				const res = await rerun(alice, workflowId);

				expect(res.status).toBe(404);
				expect(res.body).toEqual(RUN_NOT_FOUND);
			});

			it("answers a stored version that is not a definition with a 500, logs it, and starts nothing", async () => {
				const { workflowId, runId } = await finishedRun(alice);
				await storeAsVersion(workflowId, NOT_A_DEFINITION);
				const logged = vi.spyOn(console, "error").mockImplementation(() => {});

				const res = await rerun(alice, runId);

				expect(res.status).toBe(500);
				expect(res.body).toEqual({ error: "Internal server error", code: "INTERNAL_ERROR" });
				expect(logged).toHaveBeenCalledTimes(1);
				expect(await count("runs")).toBe(1);
			});
		});

		describe("with an Idempotency-Key", () => {
			it("starts one rerun for the key: the second request gets the first rerun back with a 200", async () => {
				const { runId } = await finishedRun(alice);
				const again = started(await rerun(alice, runId, {}, "again-1"), "published");

				const repeated = await rerun(alice, runId, { version: "latest" }, "again-1");

				expect(repeated.status).toBe(200);
				expect(repeated.body).toEqual({ runId: again, status: "queued", mode: "published" });
				expect(await count("runs")).toBe(2);
			});

			it("keeps its keys per workflow: the key that started the run gets that run back", async () => {
				const workflowId = await published(alice);
				const runId = started(await start(alice, workflowId, {}, "shared"), "published");
				await finish(runId);

				const repeated = await rerun(alice, runId, {}, "shared");

				expect(repeated.status).toBe(200);
				expect(repeated.body).toEqual({ runId, status: "succeeded", mode: "published" });
				expect(await count("runs")).toBe(1);
			});

			it("starts one rerun when the same key arrives several times at once", async () => {
				const { runId } = await finishedRun(alice);

				const answers = await Promise.all(Array.from({ length: 6 }, () => rerun(alice, runId, {}, "again-1")));

				expect(answers.map((res) => res.status).sort()).toEqual([200, 200, 200, 200, 200, 202]);
				expect(await count("runs")).toBe(2);
			});
		});
	});
});
