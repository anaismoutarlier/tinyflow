import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, afterEach } from "vitest";
import type { Express } from "express";
import request from "supertest";
import { createTestDatabase, type TestDatabase } from "@tinyflow/database/testing";
import type { NodeRegistry } from "@tinyflow/engine";
import { ApiErrorResponseSchema, RunSummarySchema, StepListResponseSchema, TinyFlowError, type NodeExecutionContext, type StepSummary, type WorkflowDefinition } from "@tinyflow/schemas";
import { WorkflowWorker, type WorkerOptions } from "@tinyflow/worker";
import { SESSION, definition, edge, id, makeDatabaseTestApp, makeTestApp, node, type TestUser } from "./test-helpers.js";

// "Retry step" (decisions F3, F34, F54 to F56): a failed run is reopened at a
// step that failed for good. Tested against a real PostgreSQL with real
// workers; skipped unless TEST_DATABASE_URL points at a disposable server.
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = id(404);
const RUN_NOT_FOUND = { error: "Run not found", code: "NOT_FOUND" };
const STEP_NOT_FOUND = { error: "Step not found", code: "NOT_FOUND" };

const TRIGGER = 1;
const CALL = 2;
const AUDIT = 3;
const DONE = 4;
const OTHER = 5;

/**
 * trigger → call (the fake node, kind httpRequest) → done; trigger → audit (log) → other.
 * The fake node has the retry policy of the HTTP Request node: three attempts on a transient error.
 */
function draftOf(workflowId: string): WorkflowDefinition {
	return {
		...definition(
			[node(TRIGGER, "manualTrigger", { name: "start" }), node(CALL, "httpRequest", { name: "call", config: { url: "https://api.example.com/orders" } }), node(AUDIT, "log", { config: { message: "audited" } }), node(DONE, "end", { name: "done", config: { output: { answer: "{{ nodes.call.output.answer }}" } } }), node(OTHER, "end")],
			[edge(1, TRIGGER, CALL), edge(2, CALL, DONE), edge(3, TRIGGER, AUDIT), edge(4, AUDIT, OTHER)],
		),
		id: workflowId,
	};
}

function post(app: Express, cookie: string | null, path: string, body?: unknown): request.Test {
	const req = request(app).post(path);
	if (cookie !== null) req.set("Cookie", cookie);
	return body === undefined ? req : req.send(body as object);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("POST /api/runs/:runId/steps/:stepId/retry, before the database", () => {
	const app = makeTestApp().app;

	it("requires a session", async () => {
		const res = await post(app, null, `/api/runs/${id(1)}/steps/${id(2)}/retry`);

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Authentication required", code: "UNAUTHENTICATED" });
	});

	it("answers a run id that is not a UUID like a run that does not exist, and a step id like a step that does not exist", async () => {
		expect((await post(app, SESSION, `/api/runs/42/steps/${id(2)}/retry`)).body).toEqual(RUN_NOT_FOUND);
		const res = await post(app, SESSION, `/api/runs/${id(1)}/steps/42/retry`);
		expect(res.status).toBe(404);
		expect(res.body).toEqual(STEP_NOT_FOUND);
	});

	it("takes no body", async () => {
		const res = await post(app, SESSION, `/api/runs/${id(1)}/steps/${id(2)}/retry`, { attempts: 1 });

		expect(res.status).toBe(400);
		expect(res.body.code).toBe("VALIDATION_FAILED");
	});
});

describe.skipIf(!url)("POST /api/runs/:runId/steps/:stepId/retry", { timeout: 30_000 }, () => {
	let t: TestDatabase;
	let app: Express;
	let registry: NodeRegistry;
	let alice: TestUser;
	let bob: TestUser;

	/** What the fake node does with the next executions, in order; the last answer stays. */
	let answers: Array<"fail" | "transient" | "succeed">;
	/** The context of every execution of the fake node. */
	let seen: NodeExecutionContext[];

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		({ app, registry, alice, bob } = await makeDatabaseTestApp(t));
	});

	afterAll(async () => {
		await t?.destroy();
	});

	beforeEach(async () => {
		await t.pool.query("TRUNCATE workflows CASCADE");
		answers = ["fail"];
		seen = [];
		const target = registry.get("httpRequest")!;
		vi.spyOn(target, "execute").mockImplementation(async (_config, _input, context) => {
			seen.push(context);
			const answer = answers.length > 1 ? answers.shift()! : answers[0];
			if (answer === "fail") throw new TinyFlowError("HTTP_ERROR_STATUS", "POST api.example.com answered 400", { category: "client_error" });
			if (answer === "transient") throw new TinyFlowError("HTTP_NETWORK_ERROR", "POST api.example.com failed: the connection was closed", { category: "network" });
			return { type: "success", output: { answer: 42 }, selectedPort: "default" };
		});
	});

	const as = (user: TestUser, method: "get" | "post", path: string, body?: unknown) => {
		const req = request(app)[method](`/api${path}`).set("Cookie", user.cookie);
		return body === undefined ? req : req.send(body as object);
	};

	async function published(user: TestUser): Promise<string> {
		const created = await as(user, "post", "/workflows", { name: "Orders", definition: draftOf(id(900)) });
		expect(created.status, created.text).toBe(201);
		expect((await as(user, "post", `/workflows/${created.body.id}/publish`)).status).toBe(201);
		return created.body.id;
	}

	const newWorker = (options: Partial<WorkerOptions> = {}) =>
		new WorkflowWorker({ store: t.worker.db, registry, logger: { log: () => {} }, log: () => {}, random: () => 0, pollIntervalMs: 5, ...options });

	async function workAll(): Promise<void> {
		const worker = newWorker();
		while (await worker.runOnce());
	}

	const getRun = async (user: TestUser, runId: string) => (await as(user, "get", `/runs/${runId}`)).body;
	async function stepsOf(user: TestUser, runId: string): Promise<StepSummary[]> {
		const res = await as(user, "get", `/runs/${runId}/steps`);
		expect(StepListResponseSchema.strict().safeParse(res.body).success).toBe(true);
		return res.body.steps;
	}
	const numberOf = (step: { nodeId: string }): number => Number(step.nodeId.slice(-12));
	const stepOf = async (user: TestUser, runId: string, n: number) => (await stepsOf(user, runId)).find((step) => numberOf(step) === n)!;
	const statusesOf = async (user: TestUser, runId: string) => Object.fromEntries((await stepsOf(user, runId)).map((step) => [numberOf(step), step.status]));

	/** A run of a new workflow of the user that failed at the call node, worked to its end. */
	async function failedRun(user = alice): Promise<{ runId: string; callStepId: string }> {
		const workflowId = await published(user);
		const started = await as(user, "post", `/workflows/${workflowId}/runs`, { payload: { n: 1 } });
		expect(started.status).toBe(202);
		await workAll();
		const run = await getRun(user, started.body.runId);
		expect(run.status).toBe("failed");
		return { runId: run.id, callStepId: (await stepOf(user, run.id, CALL)).id };
	}

	const retry = (user: TestUser, runId: string, stepId: string) => as(user, "post", `/runs/${runId}/steps/${stepId}/retry`);

	it("reopens the run and answers 202 with the run, running again, with no failed step any more", async () => {
		const { runId, callStepId } = await failedRun();

		const res = await retry(alice, runId, callStepId);

		expect(res.status).toBe(202);
		const run = RunSummarySchema.strict().parse(res.body);
		expect(run).toMatchObject({ id: runId, status: "running", finishedAt: null });
		expect(await getRun(alice, runId)).toMatchObject({ status: "running", failedStep: null });
		// The branch below the failed step was never planned. The other branch ran to its end, or was closed by
		// the failure and is pending again: the workers take the two jobs in either order.
		const statuses = await statusesOf(alice, runId);
		expect(statuses).toMatchObject({ [TRIGGER]: "succeeded", [CALL]: "pending" });
		expect(Object.values(statuses)).not.toContain("failed_terminal");
		expect(Object.values(statuses)).not.toContain("skipped");
		expect((await stepOf(alice, runId, CALL))).toMatchObject({ status: "pending", finishedAt: null });
	});

	it("runs the step again in the same trace, with the same idempotency key, and the run succeeds with the branch the failure had closed", async () => {
		const { runId, callStepId } = await failedRun();
		answers = ["succeed"];

		expect((await retry(alice, runId, callStepId)).status).toBe(202);
		await workAll();

		const run = await getRun(alice, runId);
		expect(run).toMatchObject({ status: "succeeded", failedStep: null });
		expect(run.outputs).toEqual(expect.arrayContaining([{ nodeId: id(DONE), nodeName: "done", output: { answer: 42 } }]));
		const call = await stepOf(alice, runId, CALL);
		expect(call.status).toBe("succeeded");
		expect(call.attempts.map((attempt) => [attempt.attemptNo, attempt.status])).toEqual([
			[1, "failed_terminal"],
			[2, "succeeded"],
		]);
		expect(seen.map((context) => context.attempt)).toEqual([1, 2]);
		expect(new Set(seen.map((context) => context.idempotencyKey)).size).toBe(1);
		expect(seen[0].idempotencyKey).toBe(`${runId}:${id(CALL)}`);
		expect(await statusesOf(alice, runId)).toMatchObject({ [DONE]: "succeeded" });
	});

	it("gives a rerun another idempotency key, as a new run", async () => {
		const { runId } = await failedRun();
		answers = ["succeed"];

		const rerun = await as(alice, "post", `/runs/${runId}/rerun`, {});
		expect(rerun.status).toBe(202);
		await workAll();

		expect(seen[1].idempotencyKey).toBe(`${rerun.body.runId}:${id(CALL)}`);
		expect(seen[1].idempotencyKey).not.toBe(seen[0].idempotencyKey);
	});

	it("counts the retry policy from the retry: a step with three failed attempts gets three again", async () => {
		const workflowId = await published(alice);
		answers = ["transient", "transient", "transient", "fail"];
		const started = await as(alice, "post", `/workflows/${workflowId}/runs`, { payload: {} });
		await workAll();
		expect((await getRun(alice, started.body.runId)).status).toBe("failed");
		expect((await stepOf(alice, started.body.runId, CALL)).attempts).toHaveLength(3);
		answers = ["transient", "transient", "succeed"];

		expect((await retry(alice, started.body.runId, (await stepOf(alice, started.body.runId, CALL)).id)).status).toBe(202);
		await workAll();

		expect((await getRun(alice, started.body.runId)).status).toBe("succeeded");
		expect((await stepOf(alice, started.body.runId, CALL)).attempts.map((attempt) => attempt.status)).toEqual(["failed_retryable", "failed_retryable", "failed_terminal", "failed_retryable", "failed_retryable", "succeeded"]);
	});

	it("fails the run again when the step fails again, and names the new failure", async () => {
		const { runId, callStepId } = await failedRun();

		expect((await retry(alice, runId, callStepId)).status).toBe(202);
		await workAll();

		const run = await getRun(alice, runId);
		expect(run.status).toBe("failed");
		expect(run.failedStep).toMatchObject({ id: callStepId, nodeId: id(CALL), errorCode: "HTTP_ERROR_STATUS" });
		expect((await stepOf(alice, runId, CALL)).attempts).toHaveLength(2);
		expect((await retry(alice, runId, callStepId)).status).toBe(202);
	});

	describe("refusals", () => {
		it("answers 404 for a run that does not exist or is another user's", async () => {
			const { runId, callStepId } = await failedRun();

			expect((await retry(alice, UNKNOWN_ID, callStepId)).body).toEqual(RUN_NOT_FOUND);
			const res = await retry(bob, runId, callStepId);
			expect(res.status).toBe(404);
			expect(res.body).toEqual(RUN_NOT_FOUND);
			expect((await getRun(alice, runId)).status).toBe("failed");
		});

		it("answers 404 for a step that is not the run's", async () => {
			const { runId } = await failedRun();
			const other = await failedRun();

			const res = await retry(alice, runId, other.callStepId);

			expect(res.status).toBe(404);
			expect(res.body).toEqual(STEP_NOT_FOUND);
		});

		it("answers 409 RUN_NOT_FAILED for a run that runs, succeeded, or was canceled", async () => {
			const { runId, callStepId } = await failedRun();
			expect((await retry(alice, runId, callStepId)).status).toBe(202);

			const running = await retry(alice, runId, callStepId);
			expect(running.status).toBe(409);
			expect(ApiErrorResponseSchema.strict().safeParse(running.body).success).toBe(true);
			expect(running.body).toMatchObject({ code: "RUN_NOT_FAILED", error: expect.stringContaining("running") });

			answers = ["succeed"];
			await workAll();
			expect((await retry(alice, runId, callStepId)).body).toMatchObject({ code: "RUN_NOT_FAILED", error: expect.stringContaining("succeeded") });

			answers = ["fail"];
			const canceled = await failedRun();
			await t.pool.query("UPDATE runs SET status = 'canceled', cancellation_requested_at = NOW() WHERE id = $1", [canceled.runId]);
			expect((await retry(alice, canceled.runId, canceled.callStepId)).body).toMatchObject({ code: "RUN_NOT_FAILED", error: expect.stringContaining("canceled") });
		});

		it("answers 409 STEP_NOT_FAILED for a step that succeeded or was skipped", async () => {
			const { runId } = await failedRun();

			const succeeded = await retry(alice, runId, (await stepOf(alice, runId, TRIGGER)).id);
			expect(succeeded.status).toBe(409);
			expect(succeeded.body).toMatchObject({ code: "STEP_NOT_FAILED", error: expect.stringContaining("succeeded") });
			// A skipped step, as a Filter leaves one: the audit step, set so by hand.
			const audit = await stepOf(alice, runId, AUDIT);
			await t.pool.query("UPDATE step_executions SET status = 'skipped' WHERE id = $1", [audit.id]);
			const skipped = await retry(alice, runId, audit.id);
			expect(skipped.body).toMatchObject({ code: "STEP_NOT_FAILED", error: expect.stringContaining("skipped") });
			expect((await getRun(alice, runId)).status).toBe("failed");
		});

		it("gives six retries at the same moment one reopening", async () => {
			const { runId, callStepId } = await failedRun();

			const results = await Promise.all(Array.from({ length: 6 }, () => retry(alice, runId, callStepId)));

			expect(results.filter((res) => res.status === 202)).toHaveLength(1);
			expect(results.filter((res) => res.status === 409)).toHaveLength(5);
			expect((await t.pool.query("SELECT count(*)::int AS n FROM jobs WHERE step_execution_id = $1", [callStepId])).rows[0].n).toBe(1);
		});
	});
});
