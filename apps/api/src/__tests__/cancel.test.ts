import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, afterEach } from "vitest";
import type { Express } from "express";
import request from "supertest";
import { createTestDatabase, expireLease, type TestDatabase } from "@tinyflow/database/testing";
import type { NodeRegistry } from "@tinyflow/engine";
import { ApiErrorResponseSchema, RunSummarySchema, StepListResponseSchema, TinyFlowError, type NodeKind, type StepSummary, type WorkflowDefinition } from "@tinyflow/schemas";
import { WorkflowWorker, type WorkerOptions } from "@tinyflow/worker";
import { SESSION, definition, edge, id, makeDatabaseTestApp, makeTestApp, node, type TestUser } from "./test-helpers.js";

// The route is tested against a real PostgreSQL (decision P1), with real
// workers. Those tests are skipped unless TEST_DATABASE_URL points at a
// disposable server.
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = id(404);
const RUN_NOT_FOUND = { error: "Run not found", code: "NOT_FOUND" };

// The nodes of the workflow these tests run, by the number of their id.
const TRIGGER = 1;
const CHECK = 2;
const YES = 3;
const NO = 4;
const DONE = 5;
const OTHER = 6;

/**
 * A draft with two branches: `trigger.ok` decides which one is taken. With
 * `ok: true` a run executes the trigger, the `ifElse` node, the `log` node
 * "yes", and the End node "done", in that order. The `log` node "yes" states
 * a retry policy of its own: three attempts, the first retry up to a minute
 * later.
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
const reset = () => new TinyFlowError("ECONNRESET", "Connection reset", { category: "network" });

function post(app: Express, cookie: string | null, path: string, body?: unknown): request.Test {
	const req = request(app).post(path);
	if (cookie !== null) req.set("Cookie", cookie);
	return body === undefined ? req : req.send(body as object);
}

afterEach(() => {
	vi.restoreAllMocks();
});

// What is decided before a run is looked up. The store of this app is an
// empty object: a request that reached it would be answered with a 500.
describe("POST /api/runs/:runId/cancel, before the database", () => {
	const app = makeTestApp().app;

	it("requires a session", async () => {
		const res = await post(app, null, `/api/runs/${id(1)}/cancel`);

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Authentication required", code: "UNAUTHENTICATED" });
	});

	it("answers an id that is not a UUID like a run that does not exist", async () => {
		const res = await post(app, SESSION, "/api/runs/42/cancel");

		expect(res.status).toBe(404);
		expect(res.body).toEqual(RUN_NOT_FOUND);
	});

	it.each([
		["a key", { reason: "No longer needed" }, "reason"],
		["a key of another route", { version: "same" }, "version"],
		["a list", [], "object"],
	])("refuses a body with %s", async (_label, body, named) => {
		const res = await post(app, SESSION, `/api/runs/${id(1)}/cancel`, body);

		expect(res.status).toBe(400);
		expect(res.body.code).toBe("VALIDATION_FAILED");
		expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
		expect(res.body.details).toEqual([{ path: [], message: expect.stringContaining(named) }]);
	});

	it("refuses a body that is not JSON", async () => {
		const res = await request(app).post(`/api/runs/${id(1)}/cancel`).set("Cookie", SESSION).set("Content-Type", "text/plain").send("force=1");

		expect(res.status).toBe(415);
		expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
	});

	it("is not a route for GET", async () => {
		const res = await request(app).get(`/api/runs/${id(1)}/cancel`).set("Cookie", SESSION);

		expect(res.status).toBe(404);
	});
});

describe.skipIf(!url)("POST /api/runs/:runId/cancel", { timeout: 30_000 }, () => {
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

	const as = (user: TestUser, method: "get" | "post" | "patch", path: string, body?: unknown) => {
		const req = request(app)[method](`/api${path}`).set("Cookie", user.cookie);
		return body === undefined ? req : req.send(body as object);
	};

	/** A workflow of this user with the two-branch draft (revision 1). */
	async function create(user: TestUser): Promise<string> {
		const res = await as(user, "post", "/workflows", { name: "Orders", definition: branchDraftOf(id(900)) });
		expect(res.status).toBe(201);
		return res.body.id;
	}

	/** A workflow of this user with its draft published as version 1. */
	async function published(user: TestUser): Promise<string> {
		const workflowId = await create(user);
		expect((await as(user, "post", `/workflows/${workflowId}/publish`)).status).toBe(201);
		return workflowId;
	}

	/** The id of the run a start created. */
	function runIdOf(res: request.Response): string {
		expect(res.status).toBe(202);
		return res.body.runId;
	}

	const start = async (user: TestUser, workflowId: string, body: unknown = { payload: { ok: true, user: "ada" } }) =>
		runIdOf(await as(user, "post", `/workflows/${workflowId}/runs`, body));

	/** A queued run of version 1 of a new workflow of this user. It takes the `true` branch. */
	const newRun = async (user: TestUser) => start(user, await published(user));

	const cancel = (user: TestUser, runId: string, body?: unknown) => as(user, "post", `/runs/${runId}/cancel`, body);
	const getRun = async (user: TestUser, runId: string) => (await as(user, "get", `/runs/${runId}`)).body;

	/** The steps of the run as the API lists them. */
	async function stepsOf(user: TestUser, runId: string): Promise<StepSummary[]> {
		const res = await as(user, "get", `/runs/${runId}/steps`);
		expect(res.status).toBe(200);
		expect(StepListResponseSchema.strict().safeParse(res.body).success).toBe(true);
		return res.body.steps;
	}

	/** The node number of a step. */
	const numberOf = (step: { nodeId: string }): number => Number(step.nodeId.slice(-12));

	/** The status of every step the run has, by the number of its node. */
	const statusesOf = async (user: TestUser, runId: string): Promise<Record<number, string>> =>
		Object.fromEntries((await stepsOf(user, runId)).map((step) => [numberOf(step), step.status]));

	const stepOf = async (user: TestUser, runId: string, n: number) => (await stepsOf(user, runId)).find((step) => numberOf(step) === n)!;

	const jobCount = async (): Promise<number> => (await t.pool.query<{ count: number }>("SELECT COUNT(*)::int AS count FROM jobs")).rows[0].count;

	/** Ends a run without a worker: no job left, and a final status. */
	async function finish(runId: string, status: string): Promise<void> {
		await t.pool.query("DELETE FROM jobs WHERE step_execution_id IN (SELECT id FROM step_executions WHERE run_id = $1)", [runId]);
		await t.pool.query("UPDATE runs SET status = $2, started_at = NOW(), finished_at = NOW() WHERE id = $1", [runId, status]);
	}

	// --- Workers ---

	// `random` is the jitter of a retry: at 0 a step is tried again at once.
	const newWorker = (options: Partial<WorkerOptions> = {}) =>
		new WorkflowWorker({ store: t.worker.db, registry, logger: { log: () => {} }, log: () => {}, random: () => 0, pollIntervalMs: 5, ...options });

	/** Lets a worker process every job that is due. */
	async function workAll(worker = newWorker()): Promise<void> {
		while (await worker.runOnce());
	}

	interface Held {
		/** Resolves when a node of the kind is being executed and waits. */
		entered: Promise<void>;
		/** Lets the node go on: it returns its result, or throws the error it was given. */
		release: () => void;
	}

	/** Makes the nodes of this kind wait in the middle of their execution until they are released. */
	function hold(kind: NodeKind, failure?: Error): Held {
		const target = registry.get(kind)!;
		const execute = target.execute.bind(target);
		let release!: () => void;
		let enter!: () => void;
		const released = new Promise<void>((resolve) => (release = resolve));
		const entered = new Promise<void>((resolve) => (enter = resolve));
		vi.spyOn(target, "execute").mockImplementation(async (...args) => {
			enter();
			await released;
			if (failure) throw failure;
			return execute(...args);
		});
		return { entered, release };
	}

	/**
	 * Lets the worker process jobs until it is executing the node that is held.
	 * `recorded` resolves once the node was released and the worker has
	 * recorded the result of the step.
	 */
	async function workUntilHeld(worker: WorkflowWorker, held: Held): Promise<{ recorded: Promise<boolean> }> {
		for (;;) {
			const step = worker.runOnce();
			const state = await Promise.race([held.entered.then(() => "held"), step.then((worked) => (worked ? "done" : "idle"))]);
			if (state === "held") return { recorded: step };
			if (state === "idle") throw new Error("The queue is empty and the held node was not reached");
		}
	}

	describe("a run nobody is working on", () => {
		it("cancels a queued run: 200 with the run, whose trigger step never runs", async () => {
			const workflowId = await published(alice);
			const runId = await start(alice, workflowId);

			const res = await cancel(alice, runId);

			expect(res.status).toBe(200);
			expect(res.body).toEqual({
				id: runId,
				workflowId,
				workflowName: "Orders",
				version: 1,
				mode: "published",
				status: "canceled",
				rerunOfRunId: null,
				createdAt: expect.any(String),
				startedAt: null,
				finishedAt: expect.any(String),
				cancellationRequestedAt: expect.any(String),
			});
			expect(RunSummarySchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body.finishedAt).toBe(res.body.cancellationRequestedAt);
			expect(await statusesOf(alice, runId)).toEqual({ [TRIGGER]: "skipped" });
			expect((await stepOf(alice, runId, TRIGGER)).attempts).toEqual([]);
			// Nothing is left for a worker.
			expect(await newWorker().runOnce()).toBe(false);
			expect(await getRun(alice, runId)).toMatchObject({ status: "canceled", startedAt: null, outputs: [], failedStep: null });
		});

		it("answers with the run as the run list and the run itself show it", async () => {
			const runId = await newRun(alice);

			const res = await cancel(alice, runId);

			expect((await as(alice, "get", "/runs")).body.runs).toEqual([res.body]);
			expect((await as(alice, "get", "/runs?status=canceled")).body.runs).toEqual([res.body]);
			expect(await getRun(alice, runId)).toEqual({ ...res.body, payload: { ok: true, user: "ada" }, outputs: [], failedStep: null });
		});

		it("cancels a run between two steps: what ran is kept, the next step is skipped", async () => {
			const runId = await newRun(alice);
			const worker = newWorker();
			await worker.runOnce();
			const before = await getRun(alice, runId);

			const res = await cancel(alice, runId);

			expect(before.status).toBe("running");
			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({ status: "canceled", startedAt: before.startedAt, finishedAt: expect.any(String) });
			expect(await statusesOf(alice, runId)).toEqual({ [TRIGGER]: "succeeded", [CHECK]: "skipped" });
			expect(await worker.runOnce()).toBe(false);
			expect(await getRun(alice, runId)).toMatchObject({ status: "canceled", outputs: [], failedStep: null });
		});

		it("cancels a run whose step waits for a retry: the step has failed for good and is not tried again", async () => {
			const runId = await newRun(alice);
			hold("log", reset()).release();
			// Half of the minute the node's policy allows before its first retry.
			await workAll(newWorker({ random: () => 0.5 }));
			const before = await getRun(alice, runId);
			const waiting = await stepOf(alice, runId, YES);

			const res = await cancel(alice, runId);

			expect(before.status).toBe("waiting");
			expect(waiting.status).toBe("failed_retryable");
			expect(res.status).toBe(200);
			expect(res.body.status).toBe("canceled");
			const step = await stepOf(alice, runId, YES);
			expect(step).toMatchObject({ status: "failed_terminal", finishedAt: expect.any(String) });
			expect(step.attempts).toEqual([
				{ attemptNo: 1, status: "failed_retryable", startedAt: expect.any(String), finishedAt: expect.any(String), errorCode: "ECONNRESET", errorCategory: "network", error: "Connection reset", retryAt: expect.any(String) },
			]);
			expect(await jobCount()).toBe(0);
			// The error is in the step list. The run names no failed step: that failure did not end it.
			expect((await getRun(alice, runId)).failedStep).toBeNull();
		});

		it("cancels a test run", async () => {
			const workflowId = await create(alice);
			const runId = runIdOf(await as(alice, "post", `/workflows/${workflowId}/draft/runs`, {}));

			const res = await cancel(alice, runId);

			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({ status: "canceled", mode: "test", version: null });
		});

		it("cancels a run of an archived workflow", async () => {
			const workflowId = await published(alice);
			const runId = await start(alice, workflowId);
			expect((await as(alice, "patch", `/workflows/${workflowId}`, { archived: true })).status).toBe(200);

			const res = await cancel(alice, runId);

			expect(res.status).toBe(200);
			expect(res.body.status).toBe("canceled");
		});

		it("leaves a run that was canceled ready for a rerun", async () => {
			const runId = await newRun(alice);
			await cancel(alice, runId);

			const res = await as(alice, "post", `/runs/${runId}/rerun`);

			expect(res.status).toBe(202);
			expect(await getRun(alice, res.body.runId)).toMatchObject({ status: "queued", rerunOfRunId: runId, cancellationRequestedAt: null });
		});
	});

	describe("a run with a step that is executing", () => {
		it("answers 202 and lets the step finish: its result is kept, nothing after it starts, and the run ends canceled", async () => {
			const runId = await newRun(alice);
			const held = hold("log");
			const worker = newWorker();
			const inFlight = await workUntilHeld(worker, held);

			const res = await cancel(alice, runId);
			const whileExecuting = await statusesOf(alice, runId);
			held.release();
			await inFlight.recorded;

			expect(res.status).toBe(202);
			expect(res.body).toMatchObject({ id: runId, status: "running", finishedAt: null, cancellationRequestedAt: expect.any(String) });
			expect(RunSummarySchema.strict().safeParse(res.body).success).toBe(true);
			expect(whileExecuting).toEqual({ [TRIGGER]: "succeeded", [CHECK]: "succeeded", [YES]: "running", [NO]: "skipped", [OTHER]: "skipped" });

			const run = await getRun(alice, runId);
			expect(run).toMatchObject({ status: "canceled", cancellationRequestedAt: res.body.cancellationRequestedAt, outputs: [], failedStep: null });
			expect(Date.parse(run.finishedAt)).toBeGreaterThanOrEqual(Date.parse(run.cancellationRequestedAt));
			// The step list ends where the run stopped: the End node after the step has no row.
			expect(await statusesOf(alice, runId)).toEqual({ [TRIGGER]: "succeeded", [CHECK]: "succeeded", [YES]: "succeeded", [NO]: "skipped", [OTHER]: "skipped" });
			const step = await as(alice, "get", `/runs/${runId}/steps/${(await stepOf(alice, runId, YES)).id}`);
			expect(step.body.attempts).toEqual([expect.objectContaining({ attemptNo: 1, status: "succeeded" })]);
			expect(step.body.output).toEqual({ ok: true, user: "ada" });
			expect(await worker.runOnce()).toBe(false);
		});

		it("ends canceled, not succeeded, when the step that was executing was the last one: its output is in the run", async () => {
			const runId = await newRun(alice);
			const held = hold("end");
			const inFlight = await workUntilHeld(newWorker(), held);

			const res = await cancel(alice, runId);
			held.release();
			await inFlight.recorded;

			expect(res.status).toBe(202);
			expect(await getRun(alice, runId)).toMatchObject({
				status: "canceled",
				finishedAt: expect.any(String),
				outputs: [{ nodeId: id(DONE), nodeName: "done", output: { answer: "yes", user: "ada" } }],
				failedStep: null,
			});
			expect((await statusesOf(alice, runId))[DONE]).toBe("succeeded");
		});

		it("does not retry a step that fails after the cancel: the step has its error, the run is canceled and names no failed step", async () => {
			const runId = await newRun(alice);
			// Without a cancel this error is retried: see the run inspection tests.
			const held = hold("log", reset());
			const worker = newWorker();
			const inFlight = await workUntilHeld(worker, held);

			const res = await cancel(alice, runId);
			held.release();
			await inFlight.recorded;

			expect(res.status).toBe(202);
			const step = await stepOf(alice, runId, YES);
			expect(step.status).toBe("failed_terminal");
			expect(step.attempts).toEqual([
				{ attemptNo: 1, status: "failed_terminal", startedAt: expect.any(String), finishedAt: expect.any(String), errorCode: "ECONNRESET", errorCategory: "network", error: "Connection reset", retryAt: null },
			]);
			expect(await getRun(alice, runId)).toMatchObject({ status: "canceled", finishedAt: expect.any(String), outputs: [], failedStep: null });
			expect(await worker.runOnce()).toBe(false);
			expect(await jobCount()).toBe(0);
		});

		it("skips a step whose job a worker had taken but not begun when the cancel arrived", async () => {
			const runId = await newRun(alice);
			const beginAttempt = t.worker.db.beginAttempt.bind(t.worker.db);
			let res: request.Response | undefined;
			// The cancel arrives between the worker's claim and its first write.
			vi.spyOn(t.worker.db, "beginAttempt").mockImplementationOnce(async (lease, options) => {
				res = await cancel(alice, runId);
				return beginAttempt(lease, options);
			});

			expect(await newWorker().runOnce()).toBe(true);

			expect(res!.status).toBe(202);
			expect(res!.body).toMatchObject({ status: "queued", startedAt: null, finishedAt: null, cancellationRequestedAt: expect.any(String) });
			expect(await getRun(alice, runId)).toMatchObject({ status: "canceled", startedAt: null, finishedAt: expect.any(String) });
			expect(await statusesOf(alice, runId)).toEqual({ [TRIGGER]: "skipped" });
			expect((await stepOf(alice, runId, TRIGGER)).attempts).toEqual([]);
			expect(await jobCount()).toBe(0);
		});

		it("is not finished for a rerun while the step executes", async () => {
			const runId = await newRun(alice);
			const held = hold("log");
			const inFlight = await workUntilHeld(newWorker(), held);
			await cancel(alice, runId);

			const whileExecuting = await as(alice, "post", `/runs/${runId}/rerun`);
			held.release();
			await inFlight.recorded;
			const afterwards = await as(alice, "post", `/runs/${runId}/rerun`);

			expect(whileExecuting.status).toBe(409);
			expect(whileExecuting.body.code).toBe("RUN_NOT_FINISHED");
			expect(afterwards.status).toBe(202);
		});

		it("is canceled by a second request once the lease of a worker that died has ended", async () => {
			const runId = await newRun(alice);
			// A worker that takes the trigger step and is never heard of again.
			const job = (await t.worker.db.claimJob("dead-worker", 30))!;
			await t.worker.db.beginAttempt({ jobId: job.id, workerId: "dead-worker", leaseToken: job.lease_token, stepExecutionId: job.step_execution_id });

			const first = await cancel(alice, runId);
			await expireLease(t.pool, job.id);
			const second = await cancel(alice, runId);

			expect(first.status).toBe(202);
			expect(first.body.status).toBe("running");
			expect(second.status).toBe(200);
			expect(second.body).toMatchObject({ status: "canceled", cancellationRequestedAt: first.body.cancellationRequestedAt, finishedAt: expect.any(String) });
			const step = await stepOf(alice, runId, TRIGGER);
			expect(step.status).toBe("failed_terminal");
			expect(step.attempts).toEqual([expect.objectContaining({ attemptNo: 1, status: "failed_terminal", errorCode: "ATTEMPT_ABANDONED" })]);
			expect(await jobCount()).toBe(0);
		});
	});

	describe("a cancel that is repeated", () => {
		it("answers 202 again while the step executes, with the time of the first request", async () => {
			const runId = await newRun(alice);
			const held = hold("log");
			const inFlight = await workUntilHeld(newWorker(), held);

			const first = await cancel(alice, runId);
			await new Promise((resolve) => setTimeout(resolve, 20));
			const second = await cancel(alice, runId);
			held.release();
			await inFlight.recorded;
			const third = await cancel(alice, runId);

			expect(first.status).toBe(202);
			expect(second.status).toBe(202);
			expect(second.body).toEqual(first.body);
			expect(third.status).toBe(200);
			expect(third.body).toEqual({ ...first.body, status: "canceled", finishedAt: expect.any(String) });
		});

		it("answers 200 with the same run once it is canceled, and changes nothing", async () => {
			const runId = await newRun(alice);

			const first = await cancel(alice, runId);
			await new Promise((resolve) => setTimeout(resolve, 20));
			const second = await cancel(alice, runId, {});

			expect(first.status).toBe(200);
			expect(second.status).toBe(200);
			expect(second.body).toEqual(first.body);
		});
	});

	describe("the request", () => {
		it.each([
			["no body", undefined],
			["an empty object", {}],
		])("takes %s", async (_label, body) => {
			const runId = await newRun(alice);

			const res = await cancel(alice, runId, body);

			expect(res.status).toBe(200);
			expect(res.body.status).toBe("canceled");
		});

		it("refuses a body with a key, and does not cancel", async () => {
			const runId = await newRun(alice);

			const res = await cancel(alice, runId, { reason: "No longer needed" });

			expect(res.status).toBe(400);
			expect(res.body.code).toBe("VALIDATION_FAILED");
			expect(await getRun(alice, runId)).toMatchObject({ status: "queued", cancellationRequestedAt: null });
			expect(await jobCount()).toBe(1);
		});

		it("refuses a body with a key before it says whether the run exists", async () => {
			const runId = await newRun(alice);

			const foreign = await cancel(bob, runId, { reason: "No longer needed" });
			const missing = await cancel(bob, UNKNOWN_ID, { reason: "No longer needed" });

			expect(foreign.status).toBe(400);
			expect(missing.status).toBe(400);
			expect(missing.body).toEqual(foreign.body);
		});

		it("does not read an Idempotency-Key header: not one a start would refuse, and not one a start has used", async () => {
			const workflowId = await published(alice);
			const started = await as(alice, "post", `/workflows/${workflowId}/runs`, {}).set("Idempotency-Key", "order-7");
			const runId = runIdOf(started);
			const other = await start(alice, workflowId);

			const first = await cancel(alice, runId).set("Idempotency-Key", "k".repeat(300));
			const second = await cancel(alice, other).set("Idempotency-Key", "order-7");

			expect(first.status).toBe(200);
			expect(first.body).toMatchObject({ id: runId, status: "canceled" });
			expect(second.status).toBe(200);
			expect(second.body).toMatchObject({ id: other, status: "canceled" });
		});
	});

	describe("refusals", () => {
		it("answers another user's run exactly like one that does not exist, and leaves it alone", async () => {
			const runId = await newRun(alice);

			const foreign = await cancel(bob, runId);
			const missing = await cancel(bob, UNKNOWN_ID);

			expect(foreign.status).toBe(404);
			expect(foreign.body).toEqual(RUN_NOT_FOUND);
			expect(missing.status).toBe(404);
			expect(missing.body).toEqual(foreign.body);
			expect(await getRun(alice, runId)).toMatchObject({ status: "queued", cancellationRequestedAt: null, finishedAt: null });
			expect(await statusesOf(alice, runId)).toEqual({ [TRIGGER]: "pending" });
			expect(await jobCount()).toBe(1);
		});

		it("refuses a run that a worker finished: 409 RUN_FINISHED", async () => {
			const runId = await newRun(alice);
			await workAll();
			const before = await getRun(alice, runId);

			const res = await cancel(alice, runId);

			expect(before.status).toBe("succeeded");
			expect(res.status).toBe(409);
			expect(res.body).toEqual({ error: "Run has already succeeded and cannot be canceled", code: "RUN_FINISHED" });
			expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(await getRun(alice, runId)).toEqual(before);
		});

		it("refuses a run that failed, and names that status", async () => {
			const workflowId = await published(alice);
			const runId = await start(alice, workflowId, { payload: { ok: "maybe" } });
			await workAll();
			const before = await getRun(alice, runId);

			const res = await cancel(alice, runId);

			expect(before.status).toBe("failed");
			expect(res.status).toBe(409);
			expect(res.body).toEqual({ error: "Run has already failed and cannot be canceled", code: "RUN_FINISHED" });
			expect(await getRun(alice, runId)).toEqual(before);
		});

		it("tells only the owner that the run is finished", async () => {
			const runId = await newRun(alice);
			await finish(runId, "succeeded");

			const res = await cancel(bob, runId);

			expect(res.status).toBe(404);
			expect(res.body).toEqual(RUN_NOT_FOUND);
		});

		it("refuses a body with a key before it says that the run is finished", async () => {
			const runId = await newRun(alice);
			await finish(runId, "failed");

			const res = await cancel(alice, runId, { reason: "No longer needed" });

			expect(res.status).toBe(400);
			expect(res.body.code).toBe("VALIDATION_FAILED");
		});
	});
});
