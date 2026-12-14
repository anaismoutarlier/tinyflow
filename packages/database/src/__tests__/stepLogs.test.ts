import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Lease, StartedRun, StepLogInput } from "../queries.js";
import { createTestDatabase, seedUser, type TestDatabase } from "../testing.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead";
const nodeId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// The database does not read edges: the tests below decide what follows a step.
const NODE = { trigger: nodeId(1), next: nodeId(2) };
const position = { x: 0, y: 0 };

const definition = {
	schemaVersion: 1,
	nodes: [
		{ id: NODE.trigger, name: "start", kind: "manualTrigger", config: {}, position },
		{ id: NODE.next, name: "note", kind: "log", config: {}, position },
	],
	edges: [],
};

const noProblems = (): never[] => [];
const findTrigger = (): string => NODE.trigger;

/** A record as a node writes it, a moment ago. */
const record = (message: string, rest: Partial<StepLogInput> = {}): StepLogInput => ({ source: "node", level: "info", message, ageMs: 0, ...rest });

interface LogRow {
	id: string;
	owner_id: string;
	run_id: string;
	step_execution_id: string;
	attempt_no: number;
	source: string;
	level: string;
	message: string;
	data: unknown;
	created_at: Date;
}

/**
 * Step 4 of Phase 4 (decision F22): the worker writes the log of a step in
 * batches, and the API reads the log of a run, oldest record first.
 */
describe.skipIf(!url)("DatabaseClient and the log of a step", () => {
	let t: TestDatabase;
	let alice: string;
	let bob: string;

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		alice = await seedUser(t.pool);
		bob = await seedUser(t.pool);
	});

	afterAll(async () => {
		await t?.destroy();
	});

	beforeEach(async () => {
		await t.pool.query("TRUNCATE workflows CASCADE");
	});

	const logRows = async (): Promise<LogRow[]> => (await t.pool.query<LogRow>("SELECT * FROM step_logs ORDER BY id")).rows;

	function runOf(result: { status: string; run?: StartedRun }): string {
		if (result.status !== "started" || !result.run) throw new Error(`Expected a run to be started, got ${result.status}`);
		return result.run.id;
	}

	/** A queued run of a new workflow of `owner`, with its trigger step. */
	async function newRun(owner = alice): Promise<{ runId: string; stepId: string }> {
		const { id: workflowId } = await t.api.db.createWorkflow(owner, { name: "Invoices", definition });
		await t.api.db.publishDraft(owner, workflowId, { validate: noProblems });
		const runId = runOf(await t.api.db.startRun(owner, workflowId, { payload: { n: 1 }, findTrigger }));
		const step = await t.pool.query<{ id: string }>("SELECT id FROM step_executions WHERE run_id = $1", [runId]);
		return { runId, stepId: step.rows[0].id };
	}

	/** Claims the one job that is due and begins an attempt on it. */
	async function begin(): Promise<Lease & { attemptNo: number }> {
		const job = await t.worker.db.claimJob("w1", 30);
		if (!job) throw new Error("Expected a job to claim");
		const lease: Lease = { jobId: job.id, workerId: "w1", leaseToken: job.lease_token, stepExecutionId: job.step_execution_id };
		const attempt = await t.worker.db.beginAttempt(lease);
		if (!attempt) throw new Error("Expected the attempt to start");
		return { ...lease, attemptNo: attempt.attemptNo };
	}

	/** Gives the run a second step, of the node that follows, the way the worker does when the trigger step has succeeded. */
	async function secondStep(runId: string): Promise<string> {
		const step = await t.worker.pool.query<{ id: string }>("INSERT INTO step_executions (run_id, owner_id, node_id) SELECT id, owner_id, $2 FROM runs WHERE id = $1 RETURNING id", [
			runId,
			NODE.next,
		]);
		return step.rows[0].id;
	}

	describe("appendStepLogs", () => {
		it("stores a batch with the step's owner and run, the attempt, and what each record says", async () => {
			const { runId, stepId } = await newRun();

			await t.worker.db.appendStepLogs(stepId, 2, [
				record("order received", { data: { order: 7, items: ["a", "b"] } }),
				record("Step failed; it will be retried", { source: "worker", level: "warn", data: { errorCode: "NODE_FAILED" } }),
			]);

			expect(await logRows()).toMatchObject([
				{ owner_id: alice, run_id: runId, step_execution_id: stepId, attempt_no: 2, source: "node", level: "info", message: "order received", data: { order: 7, items: ["a", "b"] } },
				{
					owner_id: alice,
					run_id: runId,
					step_execution_id: stepId,
					attempt_no: 2,
					source: "worker",
					level: "warn",
					message: "Step failed; it will be retried",
					data: { errorCode: "NODE_FAILED" },
				},
			]);
		});

		it("numbers the records in the order of the batch, and a later batch after an earlier one", async () => {
			const { stepId } = await newRun();
			const messages = Array.from({ length: 40 }, (_unused, i) => `record ${i}`);

			await t.worker.db.appendStepLogs(
				stepId,
				1,
				messages.slice(0, 30).map((message) => record(message)),
			);
			await t.worker.db.appendStepLogs(
				stepId,
				1,
				messages.slice(30).map((message) => record(message)),
			);

			const stored = await logRows();
			expect(stored.map((row) => row.message)).toEqual(messages);
			expect(stored.map((row) => BigInt(row.id))).toEqual([...stored.map((row) => BigInt(row.id))].sort((a, b) => (a < b ? -1 : 1)));
		});

		it("stores no data for a record without data, and for one whose data is null", async () => {
			const { stepId } = await newRun();

			await t.worker.db.appendStepLogs(stepId, 1, [record("nothing"), record("null", { data: null }), record("zero", { data: 0 }), record("empty", { data: "" }), record("list", { data: [null] })]);

			expect((await logRows()).map((row) => row.data)).toEqual([null, null, 0, "", [null]]);
			expect((await t.pool.query("SELECT count(*)::int AS n FROM step_logs WHERE data IS NULL")).rows).toEqual([{ n: 2 }]);
		});

		it("dates a record by the database's clock and the record's age, and never in the future", async () => {
			const { stepId } = await newRun();

			await t.worker.db.appendStepLogs(stepId, 1, [record("an hour ago", { ageMs: 3_600_000 }), record("now"), record("from a clock that went back", { ageMs: -60_000 })]);

			const ages = await t.pool.query<{ message: string; age: number }>("SELECT message, EXTRACT(EPOCH FROM (NOW() - created_at))::float8 AS age FROM step_logs ORDER BY id");
			const age = (message: string): number => ages.rows.find((row) => row.message === message)?.age ?? Number.NaN;
			expect(age("an hour ago")).toBeGreaterThanOrEqual(3600);
			expect(age("an hour ago")).toBeLessThan(3660);
			expect(age("now")).toBeGreaterThanOrEqual(0);
			expect(age("now")).toBeLessThan(60);
			expect(age("from a clock that went back")).toBeGreaterThanOrEqual(0);
			expect(age("from a clock that went back")).toBeLessThan(60);
		});

		it("asks the database nothing for an empty batch", async () => {
			const { stepId } = await newRun();

			await expect(t.worker.db.appendStepLogs(stepId, 1, [])).resolves.toBeUndefined();
			// Not an ID: a statement would be refused.
			await expect(t.worker.db.appendStepLogs("not-a-uuid", 1, [])).resolves.toBeUndefined();

			expect(await logRows()).toEqual([]);
		});

		it("writes nothing and fails nothing for a step that is gone", async () => {
			await newRun();

			await expect(t.worker.db.appendStepLogs(UNKNOWN_ID, 1, [record("too late")])).resolves.toBeUndefined();

			expect(await logRows()).toEqual([]);
		});

		it("does not ask for the lease: a worker that lost it still writes what it decided", async () => {
			const { stepId } = await newRun();
			const held = await begin();
			await t.worker.db.appendStepLogs(stepId, held.attemptNo, [record("while it held the lease")]);

			// Its job is gone: nothing is left to hold.
			await t.pool.query("DELETE FROM jobs WHERE id = $1", [held.jobId]);
			await t.worker.db.appendStepLogs(stepId, held.attemptNo, [record("The lease was lost", { source: "worker", level: "warn" })]);

			expect((await logRows()).map((row) => row.message)).toEqual(["while it held the lease", "The lease was lost"]);
		});

		it("refuses a batch with a record the table does not take, and stores none of it", async () => {
			const { stepId } = await newRun();

			await expect(t.worker.db.appendStepLogs(stepId, 1, [record("fine"), record("not a level", { level: "fatal" as StepLogInput["level"] })])).rejects.toMatchObject({
				code: "23514",
				constraint: "step_logs_level_check",
			});

			expect(await logRows()).toEqual([]);
		});
	});

	describe("listRunLogs", () => {
		/** A run with two steps and five records: three of the first step, two of the second. */
		async function runWithLogs(owner = alice): Promise<{ runId: string; first: string; second: string }> {
			const { runId, stepId: first } = await newRun(owner);
			const second = await secondStep(runId);

			await t.worker.db.appendStepLogs(first, 1, [record("one", { level: "debug" }), record("two", { data: { n: 2 } })]);
			await t.worker.db.appendStepLogs(second, 1, [record("three", { level: "warn", source: "worker" })]);
			await t.worker.db.appendStepLogs(first, 2, [record("four", { level: "error" })]);
			await t.worker.db.appendStepLogs(second, 1, [record("five")]);
			return { runId, first, second };
		}

		const messages = (page: { logs: { message: string }[] } | null): string[] | undefined => page?.logs.map((log) => log.message);

		it("reads the log of a run, oldest record first, each with its step and attempt", async () => {
			const { runId, first, second } = await runWithLogs();

			const page = await t.api.db.listRunLogs(alice, runId, { limit: 10 });

			expect(page?.next).toBeNull();
			expect(page?.logs).toMatchObject([
				{ stepId: first, attemptNo: 1, source: "node", level: "debug", message: "one", data: null },
				{ stepId: first, attemptNo: 1, source: "node", level: "info", message: "two", data: { n: 2 } },
				{ stepId: second, attemptNo: 1, source: "worker", level: "warn", message: "three", data: null },
				{ stepId: first, attemptNo: 2, source: "node", level: "error", message: "four", data: null },
				{ stepId: second, attemptNo: 1, source: "node", level: "info", message: "five", data: null },
			]);
			for (const log of page?.logs ?? []) {
				expect(log.id).toMatch(/^\d+$/);
				expect(log.createdAt).toBeInstanceOf(Date);
			}
			expect(Object.keys(page?.logs[0] ?? {}).sort()).toEqual(["attemptNo", "createdAt", "data", "id", "level", "message", "source", "stepId"]);
		});

		it("reads the records of one step when it is asked for", async () => {
			const { runId, first, second } = await runWithLogs();

			expect(messages(await t.api.db.listRunLogs(alice, runId, { stepId: first, limit: 10 }))).toEqual(["one", "two", "four"]);
			expect(messages(await t.api.db.listRunLogs(alice, runId, { stepId: second, limit: 10 }))).toEqual(["three", "five"]);
		});

		it("answers an empty page for a step the run does not have", async () => {
			const { runId } = await runWithLogs();
			const other = await runWithLogs();

			expect(await t.api.db.listRunLogs(alice, runId, { stepId: UNKNOWN_ID, limit: 10 })).toEqual({ logs: [], next: null });
			expect(await t.api.db.listRunLogs(alice, runId, { stepId: other.first, limit: 10 })).toEqual({ logs: [], next: null });
		});

		it("takes a level as the lowest one to show", async () => {
			const { runId, first } = await runWithLogs();

			expect(messages(await t.api.db.listRunLogs(alice, runId, { level: "debug", limit: 10 }))).toEqual(["one", "two", "three", "four", "five"]);
			expect(messages(await t.api.db.listRunLogs(alice, runId, { level: "info", limit: 10 }))).toEqual(["two", "three", "four", "five"]);
			expect(messages(await t.api.db.listRunLogs(alice, runId, { level: "warn", limit: 10 }))).toEqual(["three", "four"]);
			expect(messages(await t.api.db.listRunLogs(alice, runId, { level: "error", limit: 10 }))).toEqual(["four"]);
			expect(messages(await t.api.db.listRunLogs(alice, runId, { level: "warn", stepId: first, limit: 10 }))).toEqual(["four"]);
		});

		it("reads page after page, and says when there is no next one", async () => {
			const { runId } = await runWithLogs();

			const one = await t.api.db.listRunLogs(alice, runId, { limit: 2 });
			expect(messages(one)).toEqual(["one", "two"]);
			expect(one?.next).toBe(one?.logs[1].id);

			const two = await t.api.db.listRunLogs(alice, runId, { limit: 2, after: one?.next ?? undefined });
			expect(messages(two)).toEqual(["three", "four"]);
			expect(two?.next).toBe(two?.logs[1].id);

			const three = await t.api.db.listRunLogs(alice, runId, { limit: 2, after: two?.next ?? undefined });
			expect(messages(three)).toEqual(["five"]);
			expect(three?.next).toBeNull();
		});

		it("says there is no next page when the last one is full", async () => {
			const { runId } = await runWithLogs();

			const page = await t.api.db.listRunLogs(alice, runId, { limit: 5 });

			expect(messages(page)).toHaveLength(5);
			expect(page?.next).toBeNull();
		});

		it("pages through a filter", async () => {
			const { runId, first } = await runWithLogs();

			const one = await t.api.db.listRunLogs(alice, runId, { stepId: first, level: "info", limit: 1 });
			expect(messages(one)).toEqual(["two"]);
			const two = await t.api.db.listRunLogs(alice, runId, { stepId: first, level: "info", limit: 1, after: one?.next ?? undefined });
			expect(messages(two)).toEqual(["four"]);
			expect(two?.next).toBeNull();
		});

		it("shows a record written after a page was read on the next page", async () => {
			const { runId, first } = await runWithLogs();
			const all = await t.api.db.listRunLogs(alice, runId, { limit: 5 });
			const last = all?.logs[4].id;

			expect(await t.api.db.listRunLogs(alice, runId, { limit: 5, after: last })).toEqual({ logs: [], next: null });
			await t.worker.db.appendStepLogs(first, 2, [record("six")]);

			expect(messages(await t.api.db.listRunLogs(alice, runId, { limit: 5, after: last }))).toEqual(["six"]);
		});

		it("keeps the records of two runs apart", async () => {
			const one = await runWithLogs();
			const two = await newRun();
			await t.worker.db.appendStepLogs(two.stepId, 1, [record("of the other run")]);

			expect(messages(await t.api.db.listRunLogs(alice, one.runId, { limit: 10 }))).toEqual(["one", "two", "three", "four", "five"]);
			expect(messages(await t.api.db.listRunLogs(alice, two.runId, { limit: 10 }))).toEqual(["of the other run"]);
		});

		it("answers an empty page for a run that has logged nothing", async () => {
			const { runId } = await newRun();

			expect(await t.api.db.listRunLogs(alice, runId, { limit: 10 })).toEqual({ logs: [], next: null });
		});

		it("answers null for a run that does not exist, and for the run of another user", async () => {
			const { runId } = await runWithLogs(bob);

			expect(await t.api.db.listRunLogs(alice, UNKNOWN_ID, { limit: 10 })).toBeNull();
			expect(await t.api.db.listRunLogs(alice, runId, { limit: 10 })).toBeNull();
			expect(messages(await t.api.db.listRunLogs(bob, runId, { limit: 10 }))).toHaveLength(5);
		});

		it("refuses a limit that is not a positive integer", async () => {
			const { runId } = await runWithLogs();

			for (const limit of [0, -1, 1.5, Number.NaN]) {
				await expect(t.api.db.listRunLogs(alice, runId, { limit })).rejects.toThrow(RangeError);
			}
		});
	});
});
