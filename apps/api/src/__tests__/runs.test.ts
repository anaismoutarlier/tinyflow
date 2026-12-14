import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, afterEach } from "vitest";
import type { Express } from "express";
import request from "supertest";
import { assertWorkerSeesEveryRow, createTestDatabase, type TestDatabase } from "@tinyflow/database/testing";
import type { NodeRegistry } from "@tinyflow/engine";
import {
	ApiErrorResponseSchema,
	RunListResponseSchema,
	RunResponseSchema,
	StepListResponseSchema,
	StepLogListResponseSchema,
	StepResponseSchema,
	TinyFlowError,
	type RunListResponse,
	type StepLogListResponse,
	type StepSummary,
	type WorkflowDefinition,
} from "@tinyflow/schemas";
import { WorkflowWorker } from "@tinyflow/worker";
import { encodeCursor } from "../pagination.js";
import { SESSION, definition, edge, id, makeDatabaseTestApp, makeTestApp, node, type TestUser } from "./test-helpers.js";

// The routes are tested against a real PostgreSQL (decision P1). Those tests are
// skipped unless TEST_DATABASE_URL points at a disposable server.
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = id(404);
const RUN_NOT_FOUND = { error: "Run not found", code: "NOT_FOUND" };
const STEP_NOT_FOUND = { error: "Step not found", code: "NOT_FOUND" };

type Method = "get" | "post" | "put" | "patch";

/** The routes that read runs. `path` is given the id of a run. */
const routes: { name: string; path: (runId: string) => string }[] = [
	{ name: "GET /api/runs", path: () => "/api/runs" },
	{ name: "GET /api/runs/:runId", path: (runId) => `/api/runs/${runId}` },
	{ name: "GET /api/runs/:runId/steps", path: (runId) => `/api/runs/${runId}/steps` },
	{ name: "GET /api/runs/:runId/steps/:stepId", path: (runId) => `/api/runs/${runId}/steps/${id(2)}` },
	{ name: "GET /api/runs/:runId/logs", path: (runId) => `/api/runs/${runId}/logs` },
];

/** The ones that read one run. */
const routesOfOneRun = routes.slice(1);

// The nodes of the workflow these tests run, by the number of their id.
const TRIGGER = 1;
const CHECK = 2;
const YES = 3;
const NO = 4;
const DONE = 5;
const OTHER = 6;

/**
 * A draft with two branches: `trigger.ok` decides which one is taken, and a
 * payload whose `ok` is not a boolean fails the run at the `ifElse` node.
 * The `ifElse` node and the End node of the `false` branch have no name.
 * The `log` node of the `true` branch states a retry policy of its own
 * (decision F5): three attempts, the first retry up to a minute later.
 */
function branchDraftOf(workflowId: string): WorkflowDefinition {
	return {
		...definition(
			[
				node(TRIGGER, "manualTrigger", { name: "start" }),
				node(CHECK, "ifElse", { config: { condition: "{{ trigger.ok }}" } }),
				node(YES, "log", { name: "yes", retry: { maxAttempts: 3, initialDelayMs: 60_000 } }),
				node(NO, "log", { name: "no" }),
				node(DONE, "end", { name: "done", config: { output: { answer: "yes", user: "{{ trigger.user }}" } } }),
				node(OTHER, "end"),
			],
			[edge(1, TRIGGER, CHECK), edge(2, CHECK, YES, { from: "true" }), edge(3, CHECK, NO, { from: "false" }), edge(4, YES, DONE), edge(5, NO, OTHER)],
		),
		id: workflowId,
	};
}

/** An error a retry policy takes for transient: the connection was lost. */
const reset = (message: string) => new TinyFlowError("ECONNRESET", message, { category: "network" });

function send(app: Express, cookie: string | null, method: Method, path: string, body?: unknown): request.Test {
	const req = request(app)[method](path);
	if (cookie !== null) req.set("Cookie", cookie);
	return body === undefined ? req : req.send(body as object);
}

afterEach(() => {
	vi.restoreAllMocks();
});

// What is decided before a run is looked up. The store of this app is an
// empty object: a request that reached it would be answered with a 500.
describe("run inspection routes, before the database", () => {
	const app = makeTestApp().app;
	const get = (path: string) => send(app, SESSION, "get", path);

	it.each(routes)("$name requires a session", async ({ path }) => {
		const res = await send(app, null, "get", path(id(1)));

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Authentication required", code: "UNAUTHENTICATED" });
	});

	it.each(routesOfOneRun)("$name answers an id that is not a UUID like a run that does not exist", async ({ path }) => {
		const res = await get(path("42"));

		expect(res.status).toBe(404);
		expect(res.body).toEqual(RUN_NOT_FOUND);
	});

	it("GET /api/runs/:runId/steps/:stepId says that it is the run that was not found when neither id is a UUID", async () => {
		const res = await get("/api/runs/42/steps/43");

		expect(res.status).toBe(404);
		expect(res.body).toEqual(RUN_NOT_FOUND);
	});

	it.each([
		["limit=0", ["limit"]],
		["limit=201", ["limit"]],
		["limit=ten", ["limit"]],
		["limit=10&limit=20", ["limit"]],
		["cursor=abc", ["cursor"]],
		["cursor=", ["cursor"]],
		// The cursor of a version list.
		["cursor=WzNd", ["cursor"]],
		["workflowId=42", ["workflowId"]],
		["workflowId=", ["workflowId"]],
		[`workflowId=${id(1)}&workflowId=${id(2)}`, ["workflowId"]],
		["status=done", ["status"]],
		["status=", ["status"]],
		["status=FAILED", ["status"]],
		["status=failed,succeeded", ["status"]],
		["status=failed&status=succeeded", ["status"]],
		// A status of a step.
		["status=skipped", ["status"]],
		["mode=draft", ["mode"]],
		["mode=", ["mode"]],
		["mode=test&mode=published", ["mode"]],
		["createdAfter=2026-03-01", ["createdAfter"]],
		["createdAfter=2026-03-01T10:00:00", ["createdAfter"]],
		["createdAfter=2026-03-01%2010:00:00Z", ["createdAfter"]],
		["createdAfter=yesterday", ["createdAfter"]],
		["createdAfter=", ["createdAfter"]],
		["createdAfter=1772359200", ["createdAfter"]],
		["createdAfter=2026-02-30T10:00:00Z", ["createdAfter"]],
		["createdAfter=2026-03-01T24:00:00Z", ["createdAfter"]],
		["createdAfter=12026-03-01T10:00:00Z", ["createdAfter"]],
		["createdAfter=2026-03-01T10:00:00Z&createdAfter=2026-03-02T10:00:00Z", ["createdAfter"]],
		// A `+` that is not written `%2B` arrives as a space.
		["createdAfter=2026-03-01T12:00:00+02:00", ["createdAfter"]],
		["createdBefore=2026-03-01", ["createdBefore"]],
		["createdBefore=2026-13-01T10:00:00Z", ["createdBefore"]],
		["createdBefore=", ["createdBefore"]],
		["sort=createdAt", []],
		["archived=true", []],
		["workflow_id=" + id(1), []],
	])("GET /api/runs?%s is a 400 that names the parameter", async (query, path) => {
		const res = await get(`/api/runs?${query}`);

		expect(res.status).toBe(400);
		expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
		expect(res.body).toMatchObject({ error: "Query string is not valid", code: "VALIDATION_FAILED" });
		expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
	});

	it("GET /api/runs names every parameter that is wrong", async () => {
		const res = await get("/api/runs?limit=0&status=done&mode=draft&createdAfter=noon&workflowId=7");

		expect(res.status).toBe(400);
		expect((res.body.details as { path: string[] }[]).map((issue) => issue.path[0]).sort()).toEqual(["createdAfter", "limit", "mode", "status", "workflowId"]);
	});

	it("GET /api/runs says what a time has to look like", async () => {
		const res = await get("/api/runs?createdBefore=2026-03-01");

		expect(res.body.details[0].message).toContain("2026-03-01T10:00:00Z");
	});

	// The list of steps is not paged, and takes no parameter at all.
	it.each(["limit=10", "cursor=abc", "status=failed", "limit="])("GET /api/runs/:runId/steps?%s is a 400, before the run is looked up", async (query) => {
		const res = await get(`/api/runs/${id(1)}/steps?${query}`);

		expect(res.status).toBe(400);
		expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
		expect(res.body).toMatchObject({ error: "Query string is not valid", code: "VALIDATION_FAILED" });
		expect(res.body.details).toEqual([{ path: [], message: expect.any(String) }]);
	});

	it.each([
		["limit=0", ["limit"]],
		["limit=201", ["limit"]],
		["limit=ten", ["limit"]],
		["limit=10&limit=20", ["limit"]],
		["cursor=abc", ["cursor"]],
		["cursor=", ["cursor"]],
		["cursor=7", ["cursor"]],
		// The cursor of a version list.
		["cursor=WzNd", ["cursor"]],
		["stepId=42", ["stepId"]],
		["stepId=", ["stepId"]],
		[`stepId=${id(1)}&stepId=${id(2)}`, ["stepId"]],
		["level=fatal", ["level"]],
		["level=", ["level"]],
		["level=WARN", ["level"]],
		["level=warn,error", ["level"]],
		["level=warn&level=error", ["level"]],
		["source=node", []],
		["attemptNo=1", []],
		["nodeId=" + id(1), []],
	])("GET /api/runs/:runId/logs?%s is a 400 that names the parameter, before the run is looked up", async (query, path) => {
		const res = await get(`/api/runs/${id(1)}/logs?${query}`);

		expect(res.status).toBe(400);
		expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
		expect(res.body).toMatchObject({ error: "Query string is not valid", code: "VALIDATION_FAILED" });
		expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
	});

	it("GET /api/runs/:runId/logs refuses the cursor of the list of runs", async () => {
		const res = await get(`/api/runs/${id(1)}/logs?cursor=${encodeCursor({ createdAt: "2026-12-03T03:25:28.463401Z", id: id(1) })}`);

		expect(res.status).toBe(400);
		expect(res.body.details).toEqual([{ path: ["cursor"], message: "Cursor is not valid" }]);
	});
});

describe.skipIf(!url)("run inspection routes", { timeout: 30_000 }, () => {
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

	const as = (user: TestUser, method: Method, path: string, body?: unknown) => send(app, user.cookie, method, `/api${path}`, body);

	/** A workflow of this user with the two-branch draft (revision 1). */
	async function create(user: TestUser, name = "Orders"): Promise<string> {
		const res = await as(user, "post", "/workflows", { name, definition: branchDraftOf(id(900)) });
		expect(res.status).toBe(201);
		return res.body.id;
	}

	async function publish(user: TestUser, workflowId: string): Promise<void> {
		expect((await as(user, "post", `/workflows/${workflowId}/publish`)).status).toBe(201);
	}

	/** A workflow of this user with its draft published as version 1. */
	async function published(user: TestUser, name = "Orders"): Promise<string> {
		const workflowId = await create(user, name);
		await publish(user, workflowId);
		return workflowId;
	}

	/** The id of the run a start created. */
	function runIdOf(res: request.Response): string {
		expect(res.status).toBe(202);
		return res.body.runId;
	}

	const start = async (user: TestUser, workflowId: string, body: unknown = { payload: { ok: true, user: "ada" } }) =>
		runIdOf(await as(user, "post", `/workflows/${workflowId}/runs`, body));
	const testRun = async (user: TestUser, workflowId: string, body: unknown = { payload: { ok: true, user: "ada" } }) =>
		runIdOf(await as(user, "post", `/workflows/${workflowId}/draft/runs`, body));
	const rerun = async (user: TestUser, runId: string, body?: unknown) => runIdOf(await as(user, "post", `/runs/${runId}/rerun`, body));

	/** A queued run of version 1 of a new workflow of this user. */
	const newRun = async (user: TestUser, body?: unknown) => start(user, await published(user), body);

	const rows = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await t.pool.query(sql, params)).rows as T[];

	interface RunRow {
		status: string;
		created_at: Date;
		started_at: Date | null;
		finished_at: Date | null;
	}

	interface StepRow {
		id: string;
		node_id: string;
		status: string;
		created_at: Date;
		updated_at: Date;
	}

	const runRow = async (runId: string) => (await rows<RunRow>("SELECT * FROM runs WHERE id = $1", [runId]))[0];
	const stepRow = async (runId: string, n: number) => (await rows<StepRow>("SELECT * FROM step_executions WHERE run_id = $1 AND node_id = $2", [runId, id(n)]))[0];
	const stepIdOf = async (runId: string, n: number) => (await stepRow(runId, n)).id;

	/** Ends a run without a worker: no job left, and a final status. Its steps are left as they are. */
	async function finish(runId: string, status = "succeeded"): Promise<void> {
		await t.pool.query("DELETE FROM jobs WHERE step_execution_id IN (SELECT id FROM step_executions WHERE run_id = $1)", [runId]);
		await t.pool.query("UPDATE runs SET status = $2, started_at = NOW(), finished_at = NOW() WHERE id = $1", [runId, status]);
	}

	/** Lets a real worker process jobs until the run is over, and returns the status the run ended with. */
	async function work(runId: string): Promise<string> {
		// Without this, a worker that is shown no row is waited for until the deadline below.
		await assertWorkerSeesEveryRow(t);
		// `random` is the jitter of a retry: at 0 a step is tried again at once.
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

	/** Makes the `log` node fail with these errors, one per execution, before it works again. */
	function failLogNodeWith(...errors: Error[]): void {
		const logNode = registry.get("log")!;
		const execute = logNode.execute.bind(logNode);
		const remaining = [...errors];
		vi.spyOn(logNode, "execute").mockImplementation(async (...args) => {
			const error = remaining.shift();
			if (error) throw error;
			return execute(...args);
		});
	}

	/** Replaces the definition the run executes: its version, or for a test run its snapshot. */
	async function storeAsDefinition(runId: string, stored: unknown): Promise<void> {
		const json = JSON.stringify(stored);
		await t.pool.query("UPDATE workflow_versions SET definition_json = $2::jsonb WHERE id = (SELECT workflow_version_id FROM runs WHERE id = $1)", [runId, json]);
		await t.pool.query("UPDATE draft_snapshots SET definition_json = $2::jsonb WHERE id = (SELECT draft_snapshot_id FROM runs WHERE id = $1)", [runId, json]);
	}

	/** What no save and no publish would have let in. */
	const NOT_A_DEFINITION = { schemaVersion: 1, nodes: "none" };

	const getRun = (user: TestUser, runId: string) => as(user, "get", `/runs/${runId}`);
	const getSteps = (user: TestUser, runId: string) => as(user, "get", `/runs/${runId}/steps`);
	const getStep = (user: TestUser, runId: string, stepId: string) => as(user, "get", `/runs/${runId}/steps/${stepId}`);

	/** The steps of the run as the API lists them. */
	async function stepsOf(user: TestUser, runId: string): Promise<StepSummary[]> {
		const res = await getSteps(user, runId);
		expect(res.status).toBe(200);
		expect(StepListResponseSchema.strict().safeParse(res.body).success).toBe(true);
		return res.body.steps;
	}

	/** The node number of a step. */
	const numberOf = (step: { nodeId: string }): number => Number(step.nodeId.slice(-12));

	describe("every route that reads one run", () => {
		it.each(routesOfOneRun)("$name answers another user's run exactly like one that does not exist", async ({ path }) => {
			const runId = await newRun(alice);
			// The step route is asked for a step that exists.
			const theirs = path(runId).replace(id(2), await stepIdOf(runId, TRIGGER));

			const foreign = await send(app, bob.cookie, "get", theirs);
			const missing = await send(app, bob.cookie, "get", theirs.replace(runId, UNKNOWN_ID));

			expect(foreign.status).toBe(404);
			expect(foreign.body).toEqual(RUN_NOT_FOUND);
			expect(missing.status).toBe(404);
			expect(missing.body).toEqual(foreign.body);
			// It is there for its owner.
			expect((await send(app, alice.cookie, "get", theirs)).status).toBe(200);
		});
	});

	describe("GET /api/runs", () => {
		const list = async (user: TestUser, query = ""): Promise<RunListResponse> => {
			const res = await as(user, "get", `/runs${query}`);
			expect(res.status).toBe(200);
			expect(RunListResponseSchema.strict().safeParse(res.body).success).toBe(true);
			return res.body;
		};
		const idsOf = async (user: TestUser, query = "") => (await list(user, query)).runs.map((run) => run.id);

		/** Reads page after page and returns the ids of each. */
		async function pages(user: TestUser, query: string): Promise<string[][]> {
			const all: string[][] = [];
			let cursor: string | null = null;
			do {
				const page: RunListResponse = await list(user, `?${query}${cursor ? `&cursor=${cursor}` : ""}`);
				all.push(page.runs.map((run) => run.id));
				cursor = page.nextCursor;
			} while (cursor && all.length < 20);
			return all;
		}

		const createdAt = (runId: string, time: string) => t.pool.query("UPDATE runs SET created_at = $2::timestamptz WHERE id = $1", [runId, time]);
		const statusOf = (runId: string, status: string) => t.pool.query("UPDATE runs SET status = $2 WHERE id = $1", [runId, status]);

		it("is an empty page for a user without runs", async () => {
			await published(alice);

			const res = await as(alice, "get", "/runs");

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ runs: [], nextCursor: null });
		});

		it("describes a run of a published version", async () => {
			const workflowId = await published(alice);
			const runId = await start(alice, workflowId);

			const res = await as(alice, "get", "/runs");

			expect(res.status).toBe(200);
			expect(res.body).toEqual({
				runs: [
					{
						id: runId,
						workflowId,
						workflowName: "Orders",
						version: 1,
						mode: "published",
						status: "queued",
						rerunOfRunId: null,
						createdAt: (await runRow(runId)).created_at.toISOString(),
						startedAt: null,
						finishedAt: null,
						cancellationRequestedAt: null,
					},
				],
				nextCursor: null,
			});
			// The list is a summary: what a run was given and what it produced is read from the run.
			expect(RunListResponseSchema.strict().safeParse(res.body).success).toBe(true);
		});

		it("lists the newest run first, with test runs and reruns", async () => {
			const first = await published(alice, "Orders");
			const second = await published(alice, "Invoices");
			const a = await start(alice, first);
			const b = await testRun(alice, second);
			await finish(a, "failed");
			const c = await rerun(alice, a);

			const { runs } = await list(alice);

			expect(runs.map((run) => [run.id, run.workflowName, run.version, run.mode, run.status, run.rerunOfRunId])).toEqual([
				[c, "Orders", 1, "published", "queued", a],
				[b, "Invoices", null, "test", "queued", null],
				[a, "Orders", 1, "published", "failed", null],
			]);
			const row = await runRow(a);
			expect(runs[2]).toMatchObject({ startedAt: row.started_at!.toISOString(), finishedAt: row.finished_at!.toISOString() });
		});

		it("names the version a run executes and the name the workflow has now", async () => {
			const workflowId = await published(alice);
			await publish(alice, workflowId);
			const old = await start(alice, workflowId, { version: 1 });
			const latest = await start(alice, workflowId);
			await as(alice, "patch", `/workflows/${workflowId}`, { name: "Receipts" });

			const { runs } = await list(alice);

			expect(runs.map((run) => [run.id, run.version, run.workflowName])).toEqual([
				[latest, 2, "Receipts"],
				[old, 1, "Receipts"],
			]);
		});

		it("lists only the user's own runs", async () => {
			const mine = await newRun(alice);
			const theirs = await newRun(bob);

			expect(await idsOf(alice)).toEqual([mine]);
			expect(await idsOf(bob)).toEqual([theirs]);
		});

		it("lists the runs of an archived workflow", async () => {
			const workflowId = await published(alice);
			const runId = await start(alice, workflowId);

			await as(alice, "patch", `/workflows/${workflowId}`, { archived: true });

			expect(await idsOf(alice)).toEqual([runId]);
			expect(await idsOf(alice, `?workflowId=${workflowId}`)).toEqual([runId]);
		});

		describe("filters", () => {
			it("keep what every filter that is given lets through", async () => {
				const A = await published(alice, "A");
				const B = await published(alice, "B");
				const a1 = await start(alice, A);
				const a2 = await testRun(alice, A);
				const b1 = await start(alice, B);
				const b2 = await testRun(alice, B);
				for (const [runId, status, day] of [
					[a1, "succeeded", "01"],
					[a2, "failed", "02"],
					[b1, "failed", "03"],
					[b2, "queued", "04"],
				]) {
					await statusOf(runId, status);
					await createdAt(runId, `2026-03-${day}T10:00:00Z`);
				}

				const cases: [string, string[]][] = [
					["", [b2, b1, a2, a1]],
					[`workflowId=${A}`, [a2, a1]],
					[`workflowId=${B}`, [b2, b1]],
					["status=failed", [b1, a2]],
					["status=queued", [b2]],
					["status=waiting", []],
					["mode=test", [b2, a2]],
					["mode=published", [b1, a1]],
					["createdAfter=2026-03-02T10:00:00Z", [b2, b1, a2]],
					["createdBefore=2026-03-02T10:00:00Z", [a1]],
					["createdAfter=2026-03-02T00:00:00Z&createdBefore=2026-03-04T00:00:00Z", [b1, a2]],
					["createdAfter=2026-03-04T00:00:00Z&createdBefore=2026-03-02T00:00:00Z", []],
					[`workflowId=${A}&status=failed`, [a2]],
					["status=failed&mode=published", [b1]],
					[`workflowId=${B}&mode=test&status=queued&createdAfter=2026-03-04T10:00:00Z&createdBefore=2026-03-04T10:00:00.001Z`, [b2]],
					[`workflowId=${B}&status=succeeded`, []],
					["limit=1&status=failed", [b1]],
				];
				for (const [query, expected] of cases) {
					expect(await idsOf(alice, `?${query}`), query).toEqual(expected);
				}
			});

			it("workflowId of a workflow that does not exist, or of someone else's, is an empty page and not a 404", async () => {
				await newRun(alice);
				const theirs = await published(bob);
				await start(bob, theirs);

				for (const workflowId of [UNKNOWN_ID, theirs]) {
					const res = await as(alice, "get", `/runs?workflowId=${workflowId}`);

					expect(res.status).toBe(200);
					expect(res.body).toEqual({ runs: [], nextCursor: null });
				}
			});

			it("read a time with Z, with a fraction, or with an offset", async () => {
				const runId = await newRun(alice);
				await createdAt(runId, "2026-03-01T10:00:00Z");

				const found: [string, boolean][] = [
					["createdAfter=2026-03-01T10:00:00Z", true],
					["createdAfter=2026-03-01T10:00:00.000Z", true],
					["createdAfter=2026-03-01T10:00:00.001Z", false],
					["createdBefore=2026-03-01T10:00:00.001Z", true],
					// The same moment, written in other time zones. `%2B` is a `+`.
					["createdAfter=2026-03-01T12:00:00%2B02:00", true],
					["createdBefore=2026-03-01T12:00:00%2B02:00", false],
					["createdAfter=2026-03-01T05:00:00-05:00", true],
					["createdAfter=2026-03-01T05:00:01-05:00", false],
					["createdBefore=2026-03-01T05:00:01-05:00", true],
				];
				for (const [query, expected] of found) {
					expect(await idsOf(alice, `?${query}`), query).toEqual(expected ? [runId] : []);
				}
			});

			it("find a run with the creation time it is reported with", async () => {
				const runId = await newRun(alice);
				const [{ createdAt: reported }] = (await list(alice)).runs;

				expect(await idsOf(alice, `?createdAfter=${reported}`)).toEqual([runId]);
				expect(await idsOf(alice, `?createdBefore=${reported}`)).toEqual([]);
			});

			it("take the first and the last year a time can name", async () => {
				const runId = await newRun(alice);

				expect(await idsOf(alice, "?createdAfter=0000-01-01T00:00:00Z&createdBefore=9999-12-31T23:59:59.999Z")).toEqual([runId]);
				expect(await idsOf(alice, "?createdBefore=0000-01-01T00:00:00Z")).toEqual([]);
				expect(await idsOf(alice, "?createdAfter=9999-12-31T23:59:59.999Z")).toEqual([]);
			});
		});

		describe("pages", () => {
			/** `count` runs of one new workflow of this user, the newest first. */
			async function runsOf(user: TestUser, count: number): Promise<string[]> {
				const workflowId = await published(user);
				const runs: string[] = [];
				for (let n = 0; n < count; n++) runs.unshift(await start(user, workflowId));
				return runs;
			}

			it("returns 50 runs unless told otherwise", async () => {
				const runs = await runsOf(alice, 51);

				const first = await list(alice);
				const second = await list(alice, `?cursor=${first.nextCursor}`);

				expect(first.runs.map((run) => run.id)).toEqual(runs.slice(0, 50));
				expect(first.nextCursor).toEqual(expect.any(String));
				expect(second.runs.map((run) => run.id)).toEqual(runs.slice(50));
				expect(second.nextCursor).toBeNull();
			});

			it("reads every run once, page after page", async () => {
				const runs = await runsOf(alice, 5);

				expect(await pages(alice, "limit=2")).toEqual([runs.slice(0, 2), runs.slice(2, 4), runs.slice(4)]);
				expect(await pages(alice, "limit=5")).toEqual([runs]);
				expect(await pages(alice, "limit=200")).toEqual([runs]);
			});

			it("hands out a cursor that goes into a URL as it is", async () => {
				await runsOf(alice, 2);

				const { nextCursor } = await list(alice, "?limit=1");

				expect(nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
			});

			it("neither skips nor repeats runs created at the same moment", async () => {
				const runs = await runsOf(alice, 4);
				for (const runId of runs) await createdAt(runId, "2026-03-01T10:00:00Z");

				const all = (await pages(alice, "limit=1")).flat();

				// Runs of the same moment are sorted by id, the highest first.
				expect(all).toEqual([...runs].sort().reverse());
			});

			it("is not shifted by a run that was started after the first page was read", async () => {
				const runs = await runsOf(alice, 4);
				const first = await list(alice, "?limit=2");

				await newRun(alice);

				expect(await idsOf(alice, `?limit=2&cursor=${first.nextCursor}`)).toEqual(runs.slice(2));
			});

			it("pages through what the filters leave", async () => {
				const workflowId = await published(alice);
				const tests: string[] = [];
				for (let n = 0; n < 3; n++) {
					await start(alice, workflowId);
					tests.unshift(await testRun(alice, workflowId));
				}

				expect(await pages(alice, `limit=2&mode=test&workflowId=${workflowId}`)).toEqual([tests.slice(0, 2), tests.slice(2)]);
			});

			it("treats a cursor as a position only: it opens nobody else's list", async () => {
				await runsOf(alice, 3);
				const older = await newRun(bob);
				await createdAt(older, "2020-01-01T00:00:00Z");
				const { nextCursor } = await list(alice, "?limit=1");

				const page = await list(bob, `?cursor=${nextCursor}`);

				expect(page.runs.map((run) => run.id)).toEqual([older]);
			});
		});
	});

	describe("GET /api/runs/:runId", () => {
		it("describes a queued run: what it was given, no outputs, no failed step", async () => {
			const workflowId = await published(alice);
			const runId = await start(alice, workflowId, { payload: { ok: true, user: "ada" } });

			const res = await getRun(alice, runId);

			expect(res.status).toBe(200);
			expect(res.body).toEqual({
				id: runId,
				workflowId,
				workflowName: "Orders",
				version: 1,
				mode: "published",
				status: "queued",
				rerunOfRunId: null,
				createdAt: (await runRow(runId)).created_at.toISOString(),
				startedAt: null,
				finishedAt: null,
				cancellationRequestedAt: null,
				payload: { ok: true, user: "ada" },
				outputs: [],
				failedStep: null,
			});
			expect(RunResponseSchema.strict().safeParse(res.body).success).toBe(true);
		});

		it("has the same summary as the list", async () => {
			const runId = await newRun(alice);
			await work(runId);

			const { body: run } = await getRun(alice, runId);
			const { body: page } = await as(alice, "get", "/runs");

			expect(run).toMatchObject(page.runs[0]);
		});

		it("shows a run that a worker finished, with the output of its End node", async () => {
			const runId = await newRun(alice, { payload: { ok: true, user: "ada" } });

			expect(await work(runId)).toBe("succeeded");
			const res = await getRun(alice, runId);

			const row = await runRow(runId);
			expect(res.status).toBe(200);
			expect(RunResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toMatchObject({
				status: "succeeded",
				startedAt: row.started_at!.toISOString(),
				finishedAt: row.finished_at!.toISOString(),
				outputs: [{ nodeId: id(DONE), nodeName: "done", output: { answer: "yes", user: "ada" } }],
				failedStep: null,
			});
		});

		it("has null as the name of an End node without one", async () => {
			const runId = await newRun(alice, { payload: { ok: false, user: "ada" } });

			expect(await work(runId)).toBe("succeeded");

			// This End node has no `output` in its config: it ends with what it was given.
			expect((await getRun(alice, runId)).body.outputs).toEqual([{ nodeId: id(OTHER), nodeName: null, output: { ok: false, user: "ada" } }]);
		});

		it("has null as the payload of a run that was started without one", async () => {
			const workflowId = await published(alice);

			for (const body of [undefined, {}, { payload: null }]) {
				const runId = runIdOf(await as(alice, "post", `/workflows/${workflowId}/runs`, body));

				expect((await getRun(alice, runId)).body.payload, JSON.stringify(body)).toBeNull();
			}
		});

		it.each([
			["a list", [1, "two", null]],
			["a text", "plain"],
			["zero", 0],
			["false", false],
		])("returns a payload that is %s as it was sent", async (_label, payload) => {
			const runId = await newRun(alice, { payload });

			expect((await getRun(alice, runId)).body.payload).toEqual(payload);
		});

		it("describes a test run and a rerun of it", async () => {
			const workflowId = await create(alice);
			const original = await testRun(alice, workflowId, { payload: { ok: false } });
			await work(original);
			const again = await rerun(alice, original);

			const first = await getRun(alice, original);
			const second = await getRun(alice, again);

			expect(first.body).toMatchObject({ id: original, workflowId, version: null, mode: "test", status: "succeeded", rerunOfRunId: null, payload: { ok: false } });
			expect(second.body).toMatchObject({ id: again, workflowId, version: null, mode: "test", status: "queued", rerunOfRunId: original, payload: { ok: false }, outputs: [] });
			expect(RunResponseSchema.strict().safeParse(second.body).success).toBe(true);
		});

		it("names the step that failed, with the error that ended the run", async () => {
			const runId = await newRun(alice, { payload: { ok: "maybe" } });

			expect(await work(runId)).toBe("failed");
			const res = await getRun(alice, runId);

			expect(res.status).toBe(200);
			expect(RunResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toMatchObject({ status: "failed", finishedAt: expect.any(String), outputs: [] });
			expect(res.body.failedStep).toEqual({
				id: await stepIdOf(runId, CHECK),
				nodeId: id(CHECK),
				nodeName: null,
				nodeKind: "ifElse",
				errorCode: "EXPR_TYPE_MISMATCH",
				error: "Condition must evaluate to a boolean but got a string",
			});
		});

		it("names the step that failed after it was retried, with the error of its last attempt", async () => {
			const runId = await newRun(alice);
			failLogNodeWith(reset("first"), reset("second"), reset("third"));

			expect(await work(runId)).toBe("failed");

			expect((await getRun(alice, runId)).body.failedStep).toMatchObject({ nodeId: id(YES), nodeName: "yes", nodeKind: "log", errorCode: "ECONNRESET", error: "third" });
		});

		it("names the step that failed with an error its retry policy does not retry", async () => {
			const runId = await newRun(alice);
			failLogNodeWith(new Error("first"));

			expect(await work(runId)).toBe("failed");

			expect((await getRun(alice, runId)).body.failedStep).toMatchObject({ nodeId: id(YES), errorCode: "UNKNOWN_ERROR", error: "first" });
			expect((await stepsOf(alice, runId)).find((entry) => numberOf(entry) === YES)!.attempts).toMatchObject([{ attemptNo: 1, status: "failed_terminal", errorCategory: "unknown", retryAt: null }]);
		});

		it("shows the error as the worker stored it: without the secrets that were in it", async () => {
			const runId = await newRun(alice);
			failLogNodeWith(new TinyFlowError("UPSTREAM_REFUSED", "Login refused for https://ada:s3cret@example.com/ with password=hunter2", { category: "refused" }));

			expect(await work(runId)).toBe("failed");
			const { failedStep } = (await getRun(alice, runId)).body;

			expect(failedStep).toMatchObject({ nodeId: id(YES), errorCode: "UPSTREAM_REFUSED" });
			expect(failedStep.error).toContain("Login refused");
			expect(failedStep.error).not.toContain("s3cret");
			expect(failedStep.error).not.toContain("hunter2");
		});

		it("is waiting, with no failed step, while a step is waiting to be tried again", async () => {
			const runId = await newRun(alice);
			failLogNodeWith(reset("first"));
			// Half of the minute the node's policy allows before its first retry.
			const worker = new WorkflowWorker({ store: t.worker.db, registry, logger: { log: () => {} }, log: () => {}, random: () => 0.5, pollIntervalMs: 5 });
			while (await worker.runOnce());

			const res = await getRun(alice, runId);

			expect(RunResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toMatchObject({ status: "waiting", finishedAt: null, failedStep: null });
			expect((await stepRow(runId, YES)).status).toBe("failed_retryable");
		});

		it("answers for a run whose stored definition cannot be read: without the names of its nodes", async () => {
			const runId = await newRun(alice, { payload: { ok: "maybe" } });
			await work(runId);
			await storeAsDefinition(runId, NOT_A_DEFINITION);

			const res = await getRun(alice, runId);

			expect(res.status).toBe(200);
			expect(RunResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toMatchObject({ status: "failed", version: 1, outputs: [] });
			expect(res.body.failedStep).toMatchObject({ nodeId: id(CHECK), nodeName: null, nodeKind: null, errorCode: "EXPR_TYPE_MISMATCH" });
		});
	});

	describe("GET /api/runs/:runId/steps", () => {
		it("has the trigger step of a queued run: pending, never started, no attempts", async () => {
			const runId = await newRun(alice);

			const res = await getSteps(alice, runId);

			const row = await stepRow(runId, TRIGGER);
			expect(res.status).toBe(200);
			// All the steps at once: there is no cursor. What a step was given and produced is read from the step.
			expect(res.body).toEqual({
				steps: [
					{
						id: row.id,
						nodeId: id(TRIGGER),
						nodeName: "start",
						nodeKind: "manualTrigger",
						status: "pending",
						createdAt: row.created_at.toISOString(),
						startedAt: null,
						finishedAt: null,
						resumeAt: null,
						attempts: [],
					},
				],
			});
			expect(StepListResponseSchema.strict().safeParse(res.body).success).toBe(true);
		});

		it("shows a step that waits, and the time it continues (decision F21)", async () => {
			const draft = definition(
				[node(1, "manualTrigger", { name: "start" }), node(2, "delay", { name: "pause", config: { duration: { amount: 5, unit: "minutes" } } }), node(3, "end", { name: "done" })],
				[edge(1, 1, 2), edge(2, 2, 3)],
			);
			const created = await as(alice, "post", "/workflows", { name: "Reminders", definition: { ...draft, id: id(901) } });
			expect(created.status).toBe(201);
			await publish(alice, created.body.id);
			const runId = await start(alice, created.body.id);
			const worker = new WorkflowWorker({ store: t.worker.db, registry, logger: { log: () => {} }, log: () => {}, pollIntervalMs: 5 });
			while (await worker.runOnce());

			const steps = await stepsOf(alice, runId);
			const run = await getRun(alice, runId);

			expect(steps.map((step) => [numberOf(step), step.nodeKind, step.status])).toEqual([
				[1, "manualTrigger", "succeeded"],
				[2, "delay", "waiting"],
			]);
			const [trigger, pause] = steps;
			expect(trigger.resumeAt).toBeNull();
			// The node ran once and is not run again: its one attempt is over, the step is not.
			expect(pause.attempts).toMatchObject([{ attemptNo: 1, status: "succeeded", retryAt: null }]);
			expect(pause.finishedAt).toBeNull();
			expect(Date.parse(pause.resumeAt!) - Date.parse(pause.attempts[0].finishedAt!)).toBe(300_000);
			expect(run.body).toMatchObject({ status: "waiting", finishedAt: null, failedStep: null });

			// The one step, read on its own, says the same.
			const one = await getStep(alice, runId, pause.id);
			expect(StepResponseSchema.strict().safeParse(one.body).success).toBe(true);
			expect(one.body).toMatchObject({ status: "waiting", resumeAt: pause.resumeAt });
		});

		it("lists the steps of a finished run in the order they were created, the branch that was not taken as skipped", async () => {
			const runId = await newRun(alice, { payload: { ok: true, user: "ada" } });
			await work(runId);

			const steps = await stepsOf(alice, runId);

			expect(steps.map(numberOf).slice(0, 2)).toEqual([TRIGGER, CHECK]);
			const byNode = Object.fromEntries(steps.map((step) => [numberOf(step), step]));
			expect(Object.keys(byNode).map(Number).sort()).toEqual([TRIGGER, CHECK, YES, NO, DONE, OTHER]);
			expect(steps.map((step) => [numberOf(step), step.nodeName, step.nodeKind, step.status]).sort()).toEqual([
				[TRIGGER, "start", "manualTrigger", "succeeded"],
				[CHECK, null, "ifElse", "succeeded"],
				[YES, "yes", "log", "succeeded"],
				[NO, "no", "log", "skipped"],
				[DONE, "done", "end", "succeeded"],
				[OTHER, null, "end", "skipped"],
			]);

			for (const n of [TRIGGER, CHECK, YES, DONE]) {
				const step = byNode[n];
				expect(step.attempts).toEqual([{ attemptNo: 1, status: "succeeded", startedAt: expect.any(String), finishedAt: expect.any(String), errorCode: null, errorCategory: null, error: null, retryAt: null }]);
				expect(step.startedAt).toBe(step.attempts[0].startedAt);
				expect(step.finishedAt).toBe((await stepRow(runId, n)).updated_at.toISOString());
			}
			for (const n of [NO, OTHER]) {
				expect(byNode[n]).toMatchObject({ startedAt: null, finishedAt: (await stepRow(runId, n)).updated_at.toISOString(), attempts: [] });
			}
			// A step comes after the one that led to it.
			const position = (n: number) => steps.findIndex((step) => numberOf(step) === n);
			expect(position(YES)).toBeLessThan(position(DONE));
		});

		it("lists every attempt of a step that was retried, with the error of each, its category, and when the retry was due", async () => {
			const runId = await newRun(alice);
			failLogNodeWith(reset("Connection reset"), new TinyFlowError("HTTP_503", "Service unavailable", { category: "server_error" }));

			expect(await work(runId)).toBe("succeeded");
			const step = (await stepsOf(alice, runId)).find((entry) => numberOf(entry) === YES)!;

			expect(step.status).toBe("succeeded");
			expect(step.attempts).toEqual([
				{ attemptNo: 1, status: "failed_retryable", startedAt: expect.any(String), finishedAt: expect.any(String), errorCode: "ECONNRESET", errorCategory: "network", error: "Connection reset", retryAt: expect.any(String) },
				{ attemptNo: 2, status: "failed_retryable", startedAt: expect.any(String), finishedAt: expect.any(String), errorCode: "HTTP_503", errorCategory: "server_error", error: "Service unavailable", retryAt: expect.any(String) },
				{ attemptNo: 3, status: "succeeded", startedAt: expect.any(String), finishedAt: expect.any(String), errorCode: null, errorCategory: null, error: null, retryAt: null },
			]);
			expect(step.startedAt).toBe(step.attempts[0].startedAt);
		});

		it("gives the time a retry is due as the database set it: the end of the attempt plus the delay", async () => {
			const runId = await newRun(alice);
			failLogNodeWith(reset("Connection reset"));
			const worker = new WorkflowWorker({ store: t.worker.db, registry, logger: { log: () => {} }, log: () => {}, random: () => 0.5, pollIntervalMs: 5 });
			while (await worker.runOnce());

			const [attempt] = (await stepsOf(alice, runId)).find((entry) => numberOf(entry) === YES)!.attempts;

			expect(attempt).toMatchObject({ status: "failed_retryable", errorCategory: "network" });
			expect(Date.parse(attempt.retryAt!) - Date.parse(attempt.finishedAt!)).toBe(30_000);
			const stored = await t.pool.query<{ retry_at: Date }>("SELECT a.retry_at FROM step_attempts a JOIN step_executions s ON s.id = a.step_execution_id WHERE s.run_id = $1 AND a.retry_at IS NOT NULL", [runId]);
			expect(stored.rows.map((row) => row.retry_at.toISOString())).toEqual([attempt.retryAt]);
		});

		it("shows where a failed run stopped", async () => {
			const runId = await newRun(alice, { payload: { ok: 1 } });
			await work(runId);

			const steps = await stepsOf(alice, runId);

			expect(steps.map((step) => [numberOf(step), step.status])).toEqual([
				[TRIGGER, "succeeded"],
				[CHECK, "failed_terminal"],
			]);
			expect(steps[1].finishedAt).toEqual(expect.any(String));
			expect(steps[1].attempts).toEqual([
				{
					attemptNo: 1,
					status: "failed_terminal",
					startedAt: expect.any(String),
					finishedAt: expect.any(String),
					errorCode: "EXPR_TYPE_MISMATCH",
					errorCategory: "validation",
					error: "Condition must evaluate to a boolean but got a number",
					retryAt: null,
				},
			]);
		});

		it("returns all the steps of a run at once, however many there are", async () => {
			const runId = await newRun(alice);
			await t.pool.query("INSERT INTO step_executions (run_id, owner_id, node_id, status) SELECT r.id, r.owner_id, 'extra-' || n, 'skipped' FROM runs r, generate_series(1, 300) AS n WHERE r.id = $1", [runId]);

			const res = await getSteps(alice, runId);

			expect(res.status).toBe(200);
			expect(res.body.steps).toHaveLength(301);
			expect(res.body).not.toHaveProperty("nextCursor");
			// A step whose node is not in the definition has no name and no kind.
			expect(res.body.steps[300]).toMatchObject({ nodeName: null, nodeKind: null, status: "skipped" });
		});

		it("is an empty list for a run without steps", async () => {
			const runId = await newRun(alice);
			await t.pool.query("DELETE FROM step_executions WHERE run_id = $1", [runId]);

			const res = await getSteps(alice, runId);

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ steps: [] });
		});

		it("lists the steps of a test run with the names of the draft as it was run", async () => {
			const workflowId = await create(alice);
			const runId = await testRun(alice, workflowId);
			const renamed = branchDraftOf(workflowId);
			renamed.nodes[0].name = "begin";
			expect((await as(alice, "put", `/workflows/${workflowId}/draft`, { definition: renamed, revision: 1 })).status).toBe(200);

			expect((await stepsOf(alice, runId)).map((step) => step.nodeName)).toEqual(["start"]);
			expect((await stepsOf(alice, await testRun(alice, workflowId))).map((step) => step.nodeName)).toEqual(["begin"]);
		});

		it("answers for a run whose stored definition cannot be read: without names and kinds", async () => {
			const runId = await newRun(alice, { payload: { ok: "maybe" } });
			await work(runId);
			await storeAsDefinition(runId, NOT_A_DEFINITION);

			const steps = await stepsOf(alice, runId);

			expect(steps.map((step) => [numberOf(step), step.nodeName, step.nodeKind, step.status])).toEqual([
				[TRIGGER, null, null, "succeeded"],
				[CHECK, null, null, "failed_terminal"],
			]);
		});
	});

	describe("GET /api/runs/:runId/steps/:stepId", () => {
		it("returns the step as the list has it, with what it was given and what it produced", async () => {
			const runId = await newRun(alice, { payload: { ok: true, user: "ada" } });
			await work(runId);
			const listed = await stepsOf(alice, runId);

			for (const [n, input, output] of [
				[TRIGGER, { ok: true, user: "ada" }, { ok: true, user: "ada" }],
				[DONE, { ok: true, user: "ada" }, { answer: "yes", user: "ada" }],
				[NO, null, null],
			] as const) {
				const res = await getStep(alice, runId, await stepIdOf(runId, n));

				expect(res.status).toBe(200);
				expect(StepResponseSchema.strict().safeParse(res.body).success).toBe(true);
				expect(res.body).toEqual({ ...listed.find((step) => numberOf(step) === n), input, output });
			}
		});

		it("returns the trigger step of a queued run: its input is the payload, and it has no output yet", async () => {
			const runId = await newRun(alice, { payload: { order: 7 } });

			const res = await getStep(alice, runId, await stepIdOf(runId, TRIGGER));

			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({ nodeId: id(TRIGGER), nodeName: "start", nodeKind: "manualTrigger", status: "pending", attempts: [], input: { order: 7 }, output: null });
		});

		it("returns a step that failed with its attempts", async () => {
			const runId = await newRun(alice, { payload: { ok: "maybe" } });
			await work(runId);

			const res = await getStep(alice, runId, await stepIdOf(runId, CHECK));

			expect(res.body).toMatchObject({ status: "failed_terminal", input: { ok: "maybe" }, output: null });
			expect(res.body.attempts).toEqual([expect.objectContaining({ attemptNo: 1, status: "failed_terminal", errorCode: "EXPR_TYPE_MISMATCH" })]);
		});

		it("answers 404 Step not found for a step the run does not have", async () => {
			const workflowId = await published(alice);
			const runId = await start(alice, workflowId);
			const other = await start(alice, workflowId);

			for (const stepId of [UNKNOWN_ID, "42", "not-a-step", await stepIdOf(other, TRIGGER)]) {
				const res = await getStep(alice, runId, stepId);

				expect(res.status, stepId).toBe(404);
				expect(res.body, stepId).toEqual(STEP_NOT_FOUND);
			}
		});

		it("answers 404 Run not found when it is the run that is missing, whatever the step", async () => {
			const runId = await newRun(alice);
			const stepId = await stepIdOf(runId, TRIGGER);

			for (const [user, run, step] of [
				[alice, UNKNOWN_ID, stepId],
				[alice, UNKNOWN_ID, "42"],
				[bob, runId, stepId],
				[bob, runId, UNKNOWN_ID],
				[bob, runId, "42"],
			] as const) {
				const res = await getStep(user, run, step);

				expect(res.status).toBe(404);
				expect(res.body).toEqual(RUN_NOT_FOUND);
			}
		});

		it("does not show another user's step through a run of one's own", async () => {
			const theirs = await stepIdOf(await newRun(alice), TRIGGER);
			const mine = await newRun(bob);

			const res = await getStep(bob, mine, theirs);

			expect(res.status).toBe(404);
			expect(res.body).toEqual(STEP_NOT_FOUND);
		});

		it("answers for a step whose run has a stored definition that cannot be read", async () => {
			const runId = await newRun(alice, { payload: { order: 7 } });
			await storeAsDefinition(runId, NOT_A_DEFINITION);

			const res = await getStep(alice, runId, await stepIdOf(runId, TRIGGER));

			expect(res.status).toBe(200);
			expect(StepResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toMatchObject({ nodeId: id(TRIGGER), nodeName: null, nodeKind: null, input: { order: 7 } });
		});
	});

	describe("GET /api/runs/:runId/logs", () => {
		type Level = "debug" | "info" | "warn" | "error";

		const getLogs = (user: TestUser, runId: string, query = "") => as(user, "get", `/runs/${runId}/logs${query}`);

		/** One page of the log of a run, as the API returns it. */
		async function logsOf(user: TestUser, runId: string, query = ""): Promise<StepLogListResponse> {
			const res = await getLogs(user, runId, query);
			expect(res.status).toBe(200);
			expect(StepLogListResponseSchema.strict().safeParse(res.body).success).toBe(true);
			return res.body;
		}

		const messagesOf = async (user: TestUser, runId: string, query = ""): Promise<string[]> => (await logsOf(user, runId, query)).logs.map((log) => log.message);

		/** Writes records to the log of a step, as the worker does: each is a level and a message. */
		const write = (stepId: string, attemptNo: number, ...records: [Level, string][]) =>
			t.worker.db.appendStepLogs(
				stepId,
				attemptNo,
				records.map(([level, message]) => ({ source: "node" as const, level, message, ageMs: 0 })),
			);

		/** A queued run with a second step, and five records: three of the trigger step, two of the other. */
		async function runWithLogs(user: TestUser): Promise<{ runId: string; first: string; second: string }> {
			const runId = await newRun(user);
			const first = await stepIdOf(runId, TRIGGER);
			const [{ id: second }] = await rows<{ id: string }>("INSERT INTO step_executions (run_id, owner_id, node_id) SELECT id, owner_id, $2 FROM runs WHERE id = $1 RETURNING id", [
				runId,
				id(CHECK),
			]);

			await write(first, 1, ["debug", "one"], ["info", "two"]);
			await write(second, 1, ["warn", "three"]);
			await write(first, 2, ["error", "four"]);
			await write(second, 1, ["info", "five"]);
			return { runId, first, second };
		}

		it("returns what the Log node logged and what the worker decided about the attempts, oldest first", async () => {
			const runId = await newRun(alice, { payload: { ok: true, user: "ada", password: "hunter2" } });
			failLogNodeWith(reset("The connection was reset"));
			expect(await work(runId)).toBe("succeeded");
			const yes = await stepIdOf(runId, YES);

			const page = await logsOf(alice, runId);

			expect(page.nextCursor).toBeNull();
			expect(page.logs).toEqual([
				{
					id: expect.stringMatching(/^\d+$/),
					stepId: yes,
					attemptNo: 1,
					source: "worker",
					level: "warn",
					message: "Step failed; it will be retried",
					data: { errorCode: "ECONNRESET", errorCategory: "network", error: "The connection was reset", retryAt: expect.any(String) },
					createdAt: expect.any(String),
				},
				{
					id: expect.stringMatching(/^\d+$/),
					stepId: yes,
					attemptNo: 2,
					source: "node",
					level: "info",
					message: "",
					// Sanitized as on the worker's output: the step itself was handed the password.
					data: { ok: true, user: "ada", password: "[REDACTED]" },
					createdAt: expect.any(String),
				},
			]);
			expect(BigInt(page.logs[1].id)).toBeGreaterThan(BigInt(page.logs[0].id));
			expect(Date.parse(page.logs[1].createdAt)).toBeGreaterThanOrEqual(Date.parse(page.logs[0].createdAt));
			// The attempts the records name are the ones the step list shows.
			const step = (await stepsOf(alice, runId)).find((listed) => listed.id === yes);
			expect(step?.attempts.map((attempt) => [attempt.attemptNo, attempt.status])).toEqual([
				[1, "failed_retryable"],
				[2, "succeeded"],
			]);
		});

		it("returns the record of a step that failed for good", async () => {
			const runId = await newRun(alice, { payload: { ok: "maybe" } });
			expect(await work(runId)).toBe("failed");

			const page = await logsOf(alice, runId);

			expect(page.logs).toMatchObject([{ stepId: await stepIdOf(runId, CHECK), attemptNo: 1, source: "worker", level: "error", message: "Step failed" }]);
			expect(page.logs[0].data).toMatchObject({ errorCode: expect.any(String), errorCategory: expect.any(String), error: expect.any(String) });
		});

		it("returns every record of the run in the order it was written, with its step and attempt", async () => {
			const { runId, first, second } = await runWithLogs(alice);

			const page = await logsOf(alice, runId);

			expect(page.logs.map((log) => [log.message, log.stepId, log.attemptNo, log.level, log.data])).toEqual([
				["one", first, 1, "debug", null],
				["two", first, 1, "info", null],
				["three", second, 1, "warn", null],
				["four", first, 2, "error", null],
				["five", second, 1, "info", null],
			]);
			expect(page.nextCursor).toBeNull();
		});

		it("returns the records of one step for stepId, and none for a step the run does not have", async () => {
			const { runId, first, second } = await runWithLogs(alice);
			const other = await runWithLogs(alice);

			expect(await messagesOf(alice, runId, `?stepId=${first}`)).toEqual(["one", "two", "four"]);
			expect(await messagesOf(alice, runId, `?stepId=${second}`)).toEqual(["three", "five"]);
			expect(await logsOf(alice, runId, `?stepId=${UNKNOWN_ID}`)).toEqual({ logs: [], nextCursor: null });
			expect(await logsOf(alice, runId, `?stepId=${other.first}`)).toEqual({ logs: [], nextCursor: null });
		});

		it("takes level as the lowest level to show", async () => {
			const { runId, first } = await runWithLogs(alice);

			expect(await messagesOf(alice, runId, "?level=debug")).toEqual(["one", "two", "three", "four", "five"]);
			expect(await messagesOf(alice, runId, "?level=info")).toEqual(["two", "three", "four", "five"]);
			expect(await messagesOf(alice, runId, "?level=warn")).toEqual(["three", "four"]);
			expect(await messagesOf(alice, runId, "?level=error")).toEqual(["four"]);
			expect(await messagesOf(alice, runId, `?level=warn&stepId=${first}`)).toEqual(["four"]);
		});

		it("reads page after page with the cursor of the page before", async () => {
			const { runId } = await runWithLogs(alice);

			const read: string[][] = [];
			let query = "?limit=2";
			for (;;) {
				const page = await logsOf(alice, runId, query);
				read.push(page.logs.map((log) => log.message));
				if (page.nextCursor === null) break;
				expect(page.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
				query = `?limit=2&cursor=${page.nextCursor}`;
			}

			expect(read).toEqual([["one", "two"], ["three", "four"], ["five"]]);
		});

		it("says there is no next page when the last one is full", async () => {
			const { runId } = await runWithLogs(alice);

			const page = await logsOf(alice, runId, "?limit=5");

			expect(page.logs).toHaveLength(5);
			expect(page.nextCursor).toBeNull();
		});

		it("pages through a filter", async () => {
			const { runId, first } = await runWithLogs(alice);

			const one = await logsOf(alice, runId, `?stepId=${first}&level=info&limit=1`);
			const two = await logsOf(alice, runId, `?stepId=${first}&level=info&limit=1&cursor=${one.nextCursor}`);

			expect(one.logs.map((log) => log.message)).toEqual(["two"]);
			expect(two.logs.map((log) => log.message)).toEqual(["four"]);
			expect(two.nextCursor).toBeNull();
		});

		it("reads on from the end of the log once more has been written", async () => {
			const { runId, first } = await runWithLogs(alice);
			const all = await logsOf(alice, runId, "?limit=4");
			const last = await logsOf(alice, runId, `?limit=4&cursor=${all.nextCursor}`);
			expect(last.logs.map((log) => log.message)).toEqual(["five"]);

			await write(first, 2, ["info", "six"]);

			expect(await messagesOf(alice, runId, `?limit=4&cursor=${all.nextCursor}`)).toEqual(["five", "six"]);
		});

		it("answers an empty page for a run that has logged nothing", async () => {
			const runId = await newRun(alice);

			expect(await logsOf(alice, runId)).toEqual({ logs: [], nextCursor: null });
		});

		it("answers 404 Run not found for another user's run, whatever is asked of it", async () => {
			const { runId, first } = await runWithLogs(alice);

			for (const query of ["", `?stepId=${first}`, "?level=error", "?limit=1"]) {
				const res = await getLogs(bob, runId, query);

				expect(res.status).toBe(404);
				expect(res.body).toEqual(RUN_NOT_FOUND);
			}
		});

		it("does not show another user's records through a run of one's own", async () => {
			const theirs = await runWithLogs(alice);
			const mine = await newRun(bob);

			expect(await logsOf(bob, mine, `?stepId=${theirs.first}`)).toEqual({ logs: [], nextCursor: null });
			expect(await logsOf(bob, mine)).toEqual({ logs: [], nextCursor: null });
		});
	});
});
