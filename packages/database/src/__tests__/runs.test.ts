import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { ErrorCategory } from "@tinyflow/schemas";
import type { Lease, ListRunsParams, PageCursor, RunRecord, StartedRun } from "../queries.js";
import { createTestDatabase, expireLease, seedUser, type TestDatabase } from "../testing.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead";
const nodeId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// The database does not read edges: the tests below decide what follows a step.
const NODE = { trigger: nodeId(1), check: nodeId(2), yes: nodeId(3), no: nodeId(4), done: nodeId(5), other: nodeId(6) };

const position = { x: 0, y: 0 };

/** A definition with named and unnamed nodes: the draft of workflow `id`, or with a number one of its versions. */
const graph = (id: string, version = 0, triggerName = "start") => ({
	schemaVersion: 1,
	id,
	version,
	nodes: [
		{ id: NODE.trigger, name: triggerName, kind: "manualTrigger", config: {}, position },
		{ id: NODE.check, kind: "ifElse", config: { condition: true }, position },
		{ id: NODE.yes, name: "yes", kind: "log", config: {}, position },
		{ id: NODE.no, name: "no", kind: "log", config: {}, position },
		{ id: NODE.done, name: "done", kind: "end", config: {}, position },
		{ id: NODE.other, kind: "end", config: {}, position },
	],
	edges: [],
});

/** What a validator reports. The database only passes it through. */
interface Problem {
	code: string;
}

const noProblems = (): Problem[] => [];
const findTrigger = (): string => NODE.trigger;

/** The run of a start that went through. Fails the test if the start was refused. */
function runOf(result: { status: string; run?: StartedRun }): StartedRun {
	if (result.status !== "started" || !result.run) throw new Error(`Expected a run to be started, got ${result.status}`);
	return result.run;
}

/** A lease with the attempt that was begun under it. */
type Held = Lease & { attemptNo: number };

interface StepRow {
	id: string;
	node_id: string;
	status: string;
	created_at: Date;
	updated_at: Date;
}

interface AttemptRow {
	attempt_no: number;
	status: string;
	error_code: string | null;
	started_at: Date;
	finished_at: Date | null;
	retry_at: Date | null;
}

describe.skipIf(!url)("DatabaseClient reading runs", () => {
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

	const rows = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await t.pool.query(sql, params)).rows as T[];
	const runRow = async (runId: string) =>
		(await rows<{ status: string; created_at: Date; started_at: Date | null; finished_at: Date | null }>("SELECT * FROM runs WHERE id = $1", [runId]))[0];
	const stepRow = async (runId: string, node: string) => (await rows<StepRow>("SELECT * FROM step_executions WHERE run_id = $1 AND node_id = $2", [runId, node]))[0];
	const stepId = async (runId: string, node: string) => (await stepRow(runId, node)).id;
	const attemptRows = (runId: string, node: string) =>
		rows<AttemptRow>(
			`
			SELECT a.attempt_no, a.status, a.error_code, a.started_at, a.finished_at, a.retry_at
			FROM step_attempts a JOIN step_executions s ON s.id = a.step_execution_id
			WHERE s.run_id = $1 AND s.node_id = $2
			ORDER BY a.attempt_no
			`,
			[runId, node],
		);

	/** A workflow whose draft (revision 1) is `graph(id)`. */
	async function workflowWithDraft(owner = alice, name = "Invoices"): Promise<string> {
		const { id } = await t.api.db.createWorkflow(owner, { name, definition: graph(UNKNOWN_ID) });
		return id;
	}

	async function publish(workflowId: string, owner = alice): Promise<void> {
		const result = await t.api.db.publishDraft<Problem>(owner, workflowId, { validate: noProblems });
		if (result.status !== "published") throw new Error(`Expected the draft to be published, got ${result.status}`);
	}

	/** A workflow with its draft published as version 1. */
	async function publishedWorkflow(owner = alice, name = "Invoices"): Promise<string> {
		const id = await workflowWithDraft(owner, name);
		await publish(id, owner);
		return id;
	}

	const start = async (workflowId: string, params: { version?: number; payload?: unknown } = {}, owner = alice) =>
		runOf(await t.api.db.startRun(owner, workflowId, { payload: { n: 1 }, findTrigger, ...params })).id;
	const testRun = async (workflowId: string, params: { payload?: unknown } = {}, owner = alice) =>
		runOf(await t.api.db.createTestRun<Problem>(owner, workflowId, { payload: { n: 1 }, validate: noProblems, findTrigger, ...params })).id;
	const rerun = async (runId: string, owner = alice) => runOf(await t.api.db.rerunRun(owner, runId, { version: "same", findTrigger })).id;

	/** A queued run of version 1 of a new workflow. */
	const newRun = async (owner = alice) => start(await publishedWorkflow(owner), {}, owner);

	/** Ends a run without a worker: no job left, and a final status. Its steps are left as they are. */
	async function finish(runId: string, status = "succeeded"): Promise<void> {
		await t.pool.query("DELETE FROM jobs WHERE step_execution_id IN (SELECT id FROM step_executions WHERE run_id = $1)", [runId]);
		await t.pool.query("UPDATE runs SET status = $2, started_at = NOW(), finished_at = NOW() WHERE id = $1", [runId, status]);
	}

	/** Replaces the definition the run executes: its version, or for a test run its snapshot. */
	async function storeAsDefinition(runId: string, stored: unknown): Promise<void> {
		const json = JSON.stringify(stored);
		await t.pool.query("UPDATE workflow_versions SET definition_json = $2::jsonb WHERE id = (SELECT workflow_version_id FROM runs WHERE id = $1)", [runId, json]);
		await t.pool.query("UPDATE draft_snapshots SET definition_json = $2::jsonb WHERE id = (SELECT draft_snapshot_id FROM runs WHERE id = $1)", [runId, json]);
	}

	// --- What a worker does, one step at a time ---

	/** Claims the job of one step, as `claimJob` does for the job that is due first. */
	async function claim(runId: string, node: string): Promise<Lease> {
		const [job] = await rows<{ id: string; step_execution_id: string; lease_token: number; claimed_by: string }>(
			`
			UPDATE jobs j
			SET claimed_by = 'worker-' || j.id, lease_expires_at = NOW() + INTERVAL '30 seconds', lease_token = j.lease_token + 1
			FROM step_executions s
			WHERE s.id = j.step_execution_id AND s.run_id = $1 AND s.node_id = $2
			RETURNING j.id, j.step_execution_id, j.lease_token, j.claimed_by
			`,
			[runId, node],
		);
		if (!job) throw new Error(`Node ${node} of run ${runId} has no job`);
		return { jobId: job.id, workerId: job.claimed_by, leaseToken: job.lease_token, stepExecutionId: job.step_execution_id };
	}

	/** Claims the step's job and begins an attempt. */
	async function begin(runId: string, node: string): Promise<Held> {
		const lease = await claim(runId, node);
		const attempt = await t.worker.db.beginAttempt(lease);
		if (!attempt) throw new Error(`Node ${node} of run ${runId} has nothing to execute`);
		return { ...lease, attemptNo: attempt.attemptNo };
	}

	/** Executes a step with success. `next` are the nodes that follow, `skipped` the ones that can no longer run. */
	async function succeed(runId: string, node: string, result: { output?: unknown; next?: string[]; skipped?: string[] } = {}): Promise<void> {
		const held = await begin(runId, node);
		await t.worker.db.completeStep({
			...held,
			output: "output" in result ? result.output : { from: node },
			next: (result.next ?? []).map((next) => ({ nodeId: next, input: { to: next } })),
			skippedNodeIds: result.skipped ?? [],
		});
	}

	/** Executes a step with a failure: one that is retried at once, or without `retry` one that ends the run. */
	async function fail(runId: string, node: string, failure: { code?: string; category?: ErrorCategory; error?: string; retry?: boolean } = {}): Promise<void> {
		const held = await begin(runId, node);
		await t.worker.db.failStep({
			...held,
			error: failure.error ?? "It did not work",
			errorCode: failure.code ?? "NODE_FAILED",
			errorCategory: failure.category ?? "unknown",
			retryDelayMs: failure.retry ? 0 : undefined,
		});
	}

	/** A run whose trigger step succeeded and was followed by these nodes. */
	async function runAfterTrigger(next: string[]): Promise<string> {
		const runId = await newRun();
		await succeed(runId, NODE.trigger, { next });
		return runId;
	}

	describe("listRuns", () => {
		const list = (params: Partial<ListRunsParams> = {}, owner = alice) => t.api.db.listRuns(owner, { limit: 50, ...params });
		const idsOf = async (params: Partial<ListRunsParams> = {}, owner = alice) => (await list(params, owner)).runs.map((run) => run.id);

		/** Moves a run in time. */
		const createdAt = (runId: string, time: string) => t.pool.query("UPDATE runs SET created_at = $2::timestamptz WHERE id = $1", [runId, time]);
		const statusOf = (runId: string, status: string) => t.pool.query("UPDATE runs SET status = $2 WHERE id = $1", [runId, status]);

		/** Newest first, as the list is sorted. Compared as text, UUIDs sort like PostgreSQL sorts them. */
		const newestFirst = (ids: string[]) => [...ids].sort().reverse();

		it("is empty for a user without runs", async () => {
			await workflowWithDraft();

			expect(await list()).toEqual({ runs: [], next: null });
		});

		it("describes a run of a published version", async () => {
			const workflowId = await publishedWorkflow();
			const runId = await start(workflowId);

			const { runs } = await list();

			expect(runs).toEqual([
				{
					id: runId,
					workflowId,
					workflowName: "Invoices",
					version: 1,
					mode: "published",
					status: "queued",
					rerunOfRunId: null,
					createdAt: (await runRow(runId)).created_at,
					startedAt: null,
					finishedAt: null,
					cancellationRequestedAt: null,
				} satisfies RunRecord,
			]);
			expect(runs[0].createdAt).toBeInstanceOf(Date);
		});

		it("names the version the run executes, which need not be the latest", async () => {
			const workflowId = await publishedWorkflow();
			await publish(workflowId);
			await publish(workflowId);
			const second = await start(workflowId, { version: 2 });
			const latest = await start(workflowId);

			const { runs } = await list();

			expect(runs.map((run) => [run.id, run.version])).toEqual([
				[latest, 3],
				[second, 2],
			]);
		});

		it("describes a test run: it has no version", async () => {
			const workflowId = await publishedWorkflow();
			const runId = await testRun(workflowId);

			expect((await list()).runs).toEqual([expect.objectContaining({ id: runId, workflowId, version: null, mode: "test", status: "queued" })]);
		});

		it("names the run a rerun repeats", async () => {
			const workflowId = await workflowWithDraft();
			const original = await testRun(workflowId);
			await finish(original);
			const again = await rerun(original);

			const { runs } = await list();

			expect(runs.map((run) => [run.id, run.rerunOfRunId, run.mode])).toEqual([
				[again, original, "test"],
				[original, null, "test"],
			]);
		});

		it("shows when a run started and when it finished", async () => {
			const runId = await newRun();

			await begin(runId, NODE.trigger);
			const started = (await list()).runs[0];
			await finish(runId, "canceled");
			const finished = (await list()).runs[0];

			const row = await runRow(runId);
			expect(started).toMatchObject({ status: "running", startedAt: expect.any(Date), finishedAt: null });
			expect(finished).toMatchObject({ status: "canceled", startedAt: row.started_at, finishedAt: row.finished_at });
			expect(finished.finishedAt).toBeInstanceOf(Date);
		});

		it("carries the name the workflow has now", async () => {
			const workflowId = await publishedWorkflow();
			await start(workflowId);

			await t.api.db.updateWorkflow(alice, workflowId, { name: "Receipts" });

			expect((await list()).runs[0].workflowName).toBe("Receipts");
		});

		it("lists only the runs of the user's own workflows", async () => {
			const mine = await newRun(alice);
			const theirs = await newRun(bob);

			expect(await idsOf({}, alice)).toEqual([mine]);
			expect(await idsOf({}, bob)).toEqual([theirs]);
		});

		it("lists the runs of an archived workflow", async () => {
			const workflowId = await publishedWorkflow();
			const runId = await start(workflowId);

			await t.api.db.updateWorkflow(alice, workflowId, { archived: true });

			expect(await idsOf()).toEqual([runId]);
			expect(await idsOf({ workflowId })).toEqual([runId]);
		});

		it("lists the newest run first, across workflows", async () => {
			const first = await publishedWorkflow();
			const second = await publishedWorkflow();
			const a = await start(first);
			const b = await start(second);
			const c = await testRun(first);

			expect(await idsOf()).toEqual([c, b, a]);
		});

		it("lists runs created at the same moment by id, the highest first", async () => {
			const workflowId = await publishedWorkflow();
			const runs = [await start(workflowId), await start(workflowId), await start(workflowId)];
			for (const runId of runs) await createdAt(runId, "2026-03-01T10:00:00Z");

			expect(await idsOf()).toEqual(newestFirst(runs));
		});

		describe("filters", () => {
			it("workflowId keeps the runs of one workflow", async () => {
				const first = await publishedWorkflow();
				const second = await publishedWorkflow();
				const a = await start(first);
				const b = await start(second);
				const c = await testRun(first);

				expect(await idsOf({ workflowId: first })).toEqual([c, a]);
				expect(await idsOf({ workflowId: second })).toEqual([b]);
			});

			it("workflowId of a workflow that does not exist, or of someone else's, finds nothing", async () => {
				await newRun(alice);
				const theirs = await publishedWorkflow(bob);
				await start(theirs, {}, bob);

				expect(await list({ workflowId: UNKNOWN_ID })).toEqual({ runs: [], next: null });
				expect(await list({ workflowId: theirs })).toEqual({ runs: [], next: null });
			});

			it.each(["queued", "running", "waiting", "succeeded", "failed", "canceled"] as const)("status %s keeps the runs in that status", async (status) => {
				const workflowId = await publishedWorkflow();
				const wanted = await start(workflowId);
				const other = await start(workflowId);
				await statusOf(wanted, status);
				await statusOf(other, status === "queued" ? "running" : "queued");

				expect(await idsOf({ status })).toEqual([wanted]);
			});

			it("mode tells test runs from runs of a version", async () => {
				const workflowId = await publishedWorkflow();
				const real = await start(workflowId);
				const test = await testRun(workflowId);

				expect(await idsOf({ mode: "published" })).toEqual([real]);
				expect(await idsOf({ mode: "test" })).toEqual([test]);
				expect(await idsOf({})).toEqual([test, real]);
			});

			it("createdAfter includes the run created at that moment, createdBefore does not", async () => {
				const workflowId = await publishedWorkflow();
				const [early, at, late] = [await start(workflowId), await start(workflowId), await start(workflowId)];
				await createdAt(early, "2026-03-01T09:59:59.999Z");
				await createdAt(at, "2026-03-01T10:00:00.000Z");
				await createdAt(late, "2026-03-01T10:00:00.001Z");
				const moment = new Date("2026-03-01T10:00:00.000Z");

				expect(await idsOf({ createdAfter: moment })).toEqual([late, at]);
				expect(await idsOf({ createdBefore: moment })).toEqual([early]);
				expect(await idsOf({ createdAfter: moment, createdBefore: new Date("2026-03-01T10:00:00.001Z") })).toEqual([at]);
			});

			it("a run is found with the creation time it is reported with, although the column is finer", async () => {
				const runId = await newRun();
				await createdAt(runId, "2026-03-01 10:00:00.000400+00");
				const reported = (await list()).runs[0].createdAt;

				expect(reported.toISOString()).toBe("2026-03-01T10:00:00.000Z");
				expect(await idsOf({ createdAfter: reported })).toEqual([runId]);
				expect(await idsOf({ createdBefore: reported })).toEqual([]);
				expect(await idsOf({ createdBefore: new Date(reported.getTime() + 1) })).toEqual([runId]);
			});

			it("a time range that ends before it begins finds nothing", async () => {
				await newRun();

				expect(await list({ createdAfter: new Date("2030-01-01T00:00:00Z"), createdBefore: new Date("2020-01-01T00:00:00Z") })).toEqual({ runs: [], next: null });
			});

			it("applies every combination of the five filters", async () => {
				const first = await publishedWorkflow();
				const second = await publishedWorkflow();
				const times = ["2026-03-01T10:00:00.000Z", "2026-03-02T10:00:00.000Z", "2026-03-03T10:00:00.000Z"];
				const statuses = ["queued", "succeeded", "failed"] as const;

				const fixture: { id: string; workflowId: string; mode: "published" | "test"; status: string; time: number }[] = [];
				for (const workflowId of [first, second]) {
					for (const mode of ["published", "test"] as const) {
						for (const status of statuses) {
							for (const time of times) {
								const id = mode === "test" ? await testRun(workflowId) : await start(workflowId);
								await t.pool.query("UPDATE runs SET status = $2, created_at = $3::timestamptz WHERE id = $1", [id, status, time]);
								fixture.push({ id, workflowId, mode, status, time: Date.parse(time) });
							}
						}
					}
				}

				const choices = {
					workflowId: [undefined, second],
					status: [undefined, "failed" as const],
					mode: [undefined, "test" as const],
					createdAfter: [undefined, new Date(times[1])],
					createdBefore: [undefined, new Date(times[2])],
				};

				for (let combination = 0; combination < 32; combination++) {
					const pick = <T>(options: T[], bit: number): T => options[(combination >> bit) & 1];
					const filters = {
						workflowId: pick(choices.workflowId, 0),
						status: pick(choices.status, 1),
						mode: pick(choices.mode, 2),
						createdAfter: pick(choices.createdAfter, 3),
						createdBefore: pick(choices.createdBefore, 4),
					};

					const expected = fixture
						.filter(
							(run) =>
								(filters.workflowId === undefined || run.workflowId === filters.workflowId) &&
								(filters.status === undefined || run.status === filters.status) &&
								(filters.mode === undefined || run.mode === filters.mode) &&
								(filters.createdAfter === undefined || run.time >= filters.createdAfter.getTime()) &&
								(filters.createdBefore === undefined || run.time < filters.createdBefore.getTime()),
						)
						.sort((a, b) => b.time - a.time || (a.id < b.id ? 1 : -1))
						.map((run) => run.id);

					expect(await idsOf({ ...filters, limit: 200 }), JSON.stringify(filters)).toEqual(expected);
				}
				// The combination with all five leaves the failed test runs of the second workflow on the second day.
				expect(await idsOf({ workflowId: second, status: "failed", mode: "test", createdAfter: new Date(times[1]), createdBefore: new Date(times[2]) })).toHaveLength(1);
			});
		});

		describe("pages", () => {
			/** Reads page after page and returns the ids of each. */
			async function pagesOf(params: Partial<ListRunsParams>): Promise<string[][]> {
				const pages: string[][] = [];
				let after: PageCursor | undefined;
				do {
					const page = await list({ ...params, after });
					pages.push(page.runs.map((run) => run.id));
					after = page.next ?? undefined;
				} while (after && pages.length < 20);
				return pages;
			}

			/** `count` runs of one workflow, the newest first. */
			async function runsOfOneWorkflow(count: number): Promise<string[]> {
				const workflowId = await publishedWorkflow();
				const runs: string[] = [];
				for (let n = 0; n < count; n++) runs.unshift(await start(workflowId));
				return runs;
			}

			it("returns at most `limit` runs and where the page ended", async () => {
				const [e, d] = await runsOfOneWorkflow(5);

				const page = await list({ limit: 2 });

				expect(page.runs.map((run) => run.id)).toEqual([e, d]);
				const [last] = await rows<{ created_at: string }>("SELECT created_at::text FROM runs WHERE id = $1", [d]);
				// The time is text with the six digits the column holds.
				expect(page.next).toEqual({ createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/), id: d });
				expect(new Date(page.next!.createdAt).getTime()).toBe(new Date(last.created_at).getTime());
			});

			it("reads every run once, page after page", async () => {
				const runs = await runsOfOneWorkflow(5);

				expect(await pagesOf({ limit: 2 })).toEqual([runs.slice(0, 2), runs.slice(2, 4), runs.slice(4)]);
			});

			it("has no next page when the last page is full", async () => {
				const runs = await runsOfOneWorkflow(4);

				expect(await pagesOf({ limit: 2 })).toEqual([runs.slice(0, 2), runs.slice(2)]);
				expect((await list({ limit: 4 })).next).toBeNull();
			});

			it("neither skips nor repeats runs that are microseconds apart", async () => {
				const runs = await runsOfOneWorkflow(4);
				for (const [n, runId] of runs.entries()) await createdAt(runId, `2026-03-01 10:00:00.00000${4 - n}+00`);

				expect(await pagesOf({ limit: 1 })).toEqual(runs.map((runId) => [runId]));
			});

			it("neither skips nor repeats runs created at the same moment", async () => {
				const runs = await runsOfOneWorkflow(4);
				for (const runId of runs) await createdAt(runId, "2026-03-01T10:00:00Z");

				expect(await pagesOf({ limit: 1 })).toEqual(newestFirst(runs).map((runId) => [runId]));
			});

			it("is not shifted by a run created after the first page was read", async () => {
				const runs = await runsOfOneWorkflow(4);
				const first = await list({ limit: 2 });

				await newRun();
				const second = await list({ limit: 2, after: first.next! });

				expect(second.runs.map((run) => run.id)).toEqual(runs.slice(2));
			});

			it("pages through what the filters leave", async () => {
				const workflowId = await publishedWorkflow();
				const tests: string[] = [];
				for (let n = 0; n < 3; n++) {
					await start(workflowId);
					tests.unshift(await testRun(workflowId));
				}

				expect(await pagesOf({ limit: 2, mode: "test", workflowId })).toEqual([tests.slice(0, 2), tests.slice(2)]);
			});

			it("is empty after the last run", async () => {
				const runId = await newRun();
				const { created_at } = await runRow(runId);

				expect(await list({ after: { createdAt: created_at.toISOString().replace("Z", "000Z"), id: "00000000-0000-0000-0000-000000000000" } })).toEqual({ runs: [], next: null });
			});

			it.each([0, -1, 1.5, Number.NaN])("refuses a limit of %s", async (limit) => {
				await expect(list({ limit })).rejects.toThrow(RangeError);
			});
		});
	});

	describe("getRun", () => {
		it("returns null for a run that does not exist and for one of someone else's workflow", async () => {
			const runId = await newRun(alice);

			expect(await t.api.db.getRun(alice, UNKNOWN_ID)).toBeNull();
			expect(await t.api.db.getRun(bob, runId)).toBeNull();
		});

		it("describes a queued run as the list does, with its payload, no outputs, and no failed step", async () => {
			const workflowId = await publishedWorkflow();
			const runId = await start(workflowId, { payload: { order: 7 } });

			const run = await t.api.db.getRun(alice, runId);

			const [listed] = (await t.api.db.listRuns(alice, { limit: 50 })).runs;
			expect(run).toEqual({ ...listed, payload: { order: 7 }, outputs: [], failedStep: null });
			expect(run).toMatchObject({ id: runId, workflowId, workflowName: "Invoices", version: 1, mode: "published", status: "queued" });
		});

		it("describes a test run and a rerun", async () => {
			const workflowId = await workflowWithDraft();
			const original = await testRun(workflowId, { payload: [1, 2] });
			await finish(original, "failed");
			const again = await rerun(original);

			expect(await t.api.db.getRun(alice, original)).toMatchObject({ version: null, mode: "test", status: "failed", rerunOfRunId: null, payload: [1, 2] });
			expect(await t.api.db.getRun(alice, again)).toMatchObject({ version: null, mode: "test", status: "queued", rerunOfRunId: original, payload: [1, 2] });
		});

		it.each([
			["an object", { a: { b: [1, "two", null] } }],
			["an array", [1, 2]],
			["a string", "text"],
			["zero", 0],
			["false", false],
		])("returns a payload that is %s as it was sent", async (_label, payload) => {
			const runId = await start(await publishedWorkflow(), { payload });

			expect((await t.api.db.getRun(alice, runId))?.payload).toEqual(payload);
		});

		it("returns null as the payload of a run that has none", async () => {
			const workflowId = await publishedWorkflow();
			const none = await start(workflowId, { payload: undefined });
			const jsonNull = await start(workflowId, { payload: null });

			expect((await t.api.db.getRun(alice, none))?.payload).toBeNull();
			expect((await t.api.db.getRun(alice, jsonNull))?.payload).toBeNull();
		});

		describe("outputs", () => {
			it("has the output of the End step that succeeded, with the node's name", async () => {
				const runId = await runAfterTrigger([NODE.done]);
				await succeed(runId, NODE.done, { output: { total: 3 } });

				const run = await t.api.db.getRun(alice, runId);

				expect(run?.status).toBe("succeeded");
				expect(run?.outputs).toEqual([{ nodeId: NODE.done, nodeName: "done", output: { total: 3 } }]);
			});

			it("has one entry per End step, in the order the steps were created; an End node without a name has none", async () => {
				const runId = await runAfterTrigger([NODE.other, NODE.check]);
				await succeed(runId, NODE.check, { next: [NODE.done] });
				await succeed(runId, NODE.done, { output: "late" });
				await succeed(runId, NODE.other, { output: ["early"] });

				expect((await t.api.db.getRun(alice, runId))?.outputs).toEqual([
					{ nodeId: NODE.other, nodeName: null, output: ["early"] },
					{ nodeId: NODE.done, nodeName: "done", output: "late" },
				]);
			});

			it("leaves out the steps that are not End nodes", async () => {
				const runId = await runAfterTrigger([NODE.yes]);
				await succeed(runId, NODE.yes, { output: { logged: true } });

				const run = await t.api.db.getRun(alice, runId);

				expect(run?.status).toBe("succeeded");
				expect(run?.outputs).toEqual([]);
			});

			it("has the outputs so far while the run is running", async () => {
				const runId = await runAfterTrigger([NODE.done, NODE.other]);
				await succeed(runId, NODE.done, { output: 1 });

				const run = await t.api.db.getRun(alice, runId);

				expect(run?.status).toBe("running");
				expect(run?.outputs).toEqual([{ nodeId: NODE.done, nodeName: "done", output: 1 }]);
			});

			it("leaves out an End step that was skipped or failed, and keeps the others in a failed run", async () => {
				const runId = await runAfterTrigger([NODE.done, NODE.other, NODE.check]);
				await succeed(runId, NODE.done, { output: { kept: true } });
				await fail(runId, NODE.other);

				const run = await t.api.db.getRun(alice, runId);

				expect(run?.status).toBe("failed");
				expect(run?.outputs).toEqual([{ nodeId: NODE.done, nodeName: "done", output: { kept: true } }]);
			});

			it("has null as the output of an End step that produced none", async () => {
				const runId = await runAfterTrigger([NODE.done, NODE.other]);
				await succeed(runId, NODE.done, { output: null });
				await succeed(runId, NODE.other, { output: undefined });

				expect((await t.api.db.getRun(alice, runId))?.outputs.map((entry) => entry.output)).toEqual([null, null]);
			});

			it("takes names from what the run executed, not from the draft or a later version", async () => {
				const workflowId = await publishedWorkflow();
				const real = await start(workflowId);
				const test = await testRun(workflowId);
				// The End node "done" is renamed after both runs were started.
				const renamed = graph(workflowId);
				renamed.nodes[4].name = "finished";
				await t.api.db.saveDraft(alice, workflowId, { definition: renamed, revision: 1 });
				await publish(workflowId);
				const later = await start(workflowId);

				for (const runId of [real, test, later]) {
					await succeed(runId, NODE.trigger, { next: [NODE.done] });
					await succeed(runId, NODE.done);
				}

				expect((await t.api.db.getRun(alice, real))?.outputs[0].nodeName).toBe("done");
				expect((await t.api.db.getRun(alice, test))?.outputs[0].nodeName).toBe("done");
				expect((await t.api.db.getRun(alice, later))?.outputs[0].nodeName).toBe("finished");
			});
		});

		describe("failedStep", () => {
			const failedStepOf = async (runId: string) => (await t.api.db.getRun(alice, runId))?.failedStep;

			it("is the step that failed, with its node and the error of its last attempt", async () => {
				const runId = await runAfterTrigger([NODE.check]);
				await fail(runId, NODE.check, { code: "EXPR_TYPE_MISMATCH", error: "Condition must evaluate to a boolean but got string" });

				const run = await t.api.db.getRun(alice, runId);

				expect(run?.status).toBe("failed");
				expect(run?.failedStep).toEqual({
					id: await stepId(runId, NODE.check),
					nodeId: NODE.check,
					nodeName: null,
					nodeKind: "ifElse",
					errorCode: "EXPR_TYPE_MISMATCH",
					error: "Condition must evaluate to a boolean but got string",
				});
			});

			it("carries the error of the attempt that ended the run, not of the ones before it", async () => {
				const runId = await runAfterTrigger([NODE.yes]);
				await fail(runId, NODE.yes, { code: "UNKNOWN_ERROR", error: "first", retry: true });
				await fail(runId, NODE.yes, { code: "UNKNOWN_ERROR", error: "second", retry: true });
				await fail(runId, NODE.yes, { code: "MAX_ATTEMPTS_EXCEEDED", error: "third" });

				expect(await failedStepOf(runId)).toMatchObject({ nodeId: NODE.yes, nodeName: "yes", nodeKind: "log", errorCode: "MAX_ATTEMPTS_EXCEEDED", error: "third" });
			});

			it.each([
				["yes", "no"],
				["no", "yes"],
			] as const)("is the step that ended the run, not %s, which was waiting for a retry then", async (waiting, ending) => {
				const runId = await runAfterTrigger([NODE.yes, NODE.no]);
				await fail(runId, NODE[waiting], { code: "FLAKY", error: "try again", retry: true });
				await fail(runId, NODE[ending], { code: "BROKEN", error: "for good" });

				// Both steps are failed now, and the one that was waiting failed first.
				expect((await stepRow(runId, NODE[waiting])).status).toBe("failed_terminal");
				expect((await stepRow(runId, NODE[ending])).status).toBe("failed_terminal");
				const [waited] = await attemptRows(runId, NODE[waiting]);
				const [ended] = await attemptRows(runId, NODE[ending]);
				expect(waited.finished_at!.getTime()).toBeLessThanOrEqual(ended.finished_at!.getTime());

				expect(await failedStepOf(runId)).toMatchObject({ nodeId: NODE[ending], nodeName: ending, errorCode: "BROKEN", error: "for good" });
			});

			it.each([
				["yes", "no"],
				["no", "yes"],
			] as const)("is the step that ended the run, not %s, which a dead worker had left running", async (abandoned, ending) => {
				const runId = await runAfterTrigger([NODE.yes, NODE.no]);
				const dead = await begin(runId, NODE[abandoned]);
				await expireLease(t.pool, dead.jobId);
				await fail(runId, NODE[ending], { code: "BROKEN", error: "for good" });

				// The abandoned attempt was closed by the failure that ended the run, at the same moment.
				const [left] = await attemptRows(runId, NODE[abandoned]);
				const [ended] = await attemptRows(runId, NODE[ending]);
				expect(left).toMatchObject({ status: "failed_terminal", error_code: "ATTEMPT_ABANDONED" });
				expect(left.finished_at).toEqual(ended.finished_at);
				expect((await stepRow(runId, NODE[abandoned])).status).toBe("failed_terminal");

				expect(await failedStepOf(runId)).toMatchObject({ nodeId: NODE[ending], errorCode: "BROKEN", error: "for good" });
			});

			it("stays the step that ended the run when a step that was still executing fails afterwards", async () => {
				const runId = await runAfterTrigger([NODE.yes, NODE.no]);
				const inFlight = await begin(runId, NODE.yes);
				await fail(runId, NODE.no, { code: "BROKEN", error: "for good" });
				const before = await failedStepOf(runId);

				await t.worker.db.failStep({ ...inFlight, error: "too late", errorCode: "LATE", errorCategory: "unknown", retryDelayMs: 0 });

				expect((await stepRow(runId, NODE.yes)).status).toBe("failed_terminal");
				expect(before).toMatchObject({ nodeId: NODE.no, errorCode: "BROKEN" });
				expect(await failedStepOf(runId)).toEqual(before);
			});

			it("is null while a step is waiting for a retry: the run has not failed", async () => {
				const runId = await runAfterTrigger([NODE.yes]);
				await fail(runId, NODE.yes, { retry: true });

				const run = await t.api.db.getRun(alice, runId);

				expect(run?.status).toBe("running");
				expect(run?.failedStep).toBeNull();
			});

			it("is null for a run that succeeded", async () => {
				const runId = await runAfterTrigger([NODE.done]);
				await succeed(runId, NODE.done);

				expect(await failedStepOf(runId)).toBeNull();
			});

			it("is null for a failed run that has no failed step", async () => {
				const runId = await newRun();
				await finish(runId, "failed");

				expect(await failedStepOf(runId)).toBeNull();
			});

			it("is null for a run that is not failed, even with a failed step in it", async () => {
				const runId = await runAfterTrigger([NODE.yes]);
				await fail(runId, NODE.yes);
				await t.pool.query("UPDATE runs SET status = 'canceled' WHERE id = $1", [runId]);

				expect(await failedStepOf(runId)).toBeNull();
			});

			describe("with rows a worker would not have written", () => {
				/** Records an attempt of a step as it is given. */
				const attemptOf = async (runId: string, node: string, status: string, finishedAt: string, code: string) =>
					t.pool.query(
						"INSERT INTO step_attempts (step_execution_id, owner_id, attempt_no, status, error, error_code, started_at, finished_at) VALUES ($1, (SELECT owner_id FROM step_executions WHERE id = $1), 1, $2, $3, $4, $5::timestamptz, $5::timestamptz)",
						[await stepId(runId, node), status, `error of ${code}`, code, finishedAt],
					);

				/** A failed run with the two branch steps set to failed by hand. */
				async function failedByHand(): Promise<string> {
					const runId = await runAfterTrigger([NODE.yes, NODE.no]);
					await t.pool.query("UPDATE step_executions SET status = 'failed_terminal' WHERE run_id = $1 AND node_id IN ($2, $3)", [runId, NODE.yes, NODE.no]);
					await finish(runId, "failed");
					return runId;
				}

				it("names a failed step that has no attempt, without an error", async () => {
					const runId = await newRun();
					await t.pool.query("UPDATE step_executions SET status = 'failed_terminal' WHERE run_id = $1", [runId]);
					await finish(runId, "failed");

					expect(await failedStepOf(runId)).toEqual({
						id: await stepId(runId, NODE.trigger),
						nodeId: NODE.trigger,
						nodeName: "start",
						nodeKind: "manualTrigger",
						errorCode: null,
						error: null,
					});
				});

				it.each([
					["yes", "no"],
					["no", "yes"],
				] as const)("prefers %s, whose last attempt failed for good, over a step whose last attempt was to be retried", async (terminal, retryable) => {
					const runId = await failedByHand();
					await attemptOf(runId, NODE[retryable], "failed_retryable", "2026-03-01T10:00:00Z", "RETRYABLE");
					await attemptOf(runId, NODE[terminal], "failed_terminal", "2026-03-01T11:00:00Z", "TERMINAL");

					expect(await failedStepOf(runId)).toMatchObject({ nodeId: NODE[terminal], errorCode: "TERMINAL", error: "error of TERMINAL" });
				});

				it.each([
					["yes", "no"],
					["no", "yes"],
				] as const)("prefers %s, whose attempt failed first, when none failed at the moment the run ended", async (first, second) => {
					const runId = await failedByHand();
					await attemptOf(runId, NODE[second], "failed_terminal", "2026-03-01T11:00:00Z", "SECOND");
					await attemptOf(runId, NODE[first], "failed_terminal", "2026-03-01T10:00:00Z", "FIRST");

					expect(await failedStepOf(runId)).toMatchObject({ nodeId: NODE[first], errorCode: "FIRST" });
				});
			});
		});

		describe("with a stored definition that cannot be read", () => {
			it.each([
				["has no nodes", {}],
				["has nodes that are not a list", { schemaVersion: 1, nodes: "none" }],
				["is not an object", "text"],
				["is a list", [{ id: NODE.done, kind: "end" }]],
				["has nodes that are not objects", { nodes: [1, "two", null, [NODE.done]] }],
				["has nodes without a usable id", { nodes: [{ kind: "end" }, { id: 5, kind: "end" }, { id: null, kind: "end" }] }],
			])("answers without node names when it %s", async (_label, stored) => {
				const runId = await runAfterTrigger([NODE.done, NODE.check]);
				await succeed(runId, NODE.done, { output: 1 });
				await fail(runId, NODE.check, { code: "WORKFLOW_INVALID", error: "The stored definition is not valid" });
				await storeAsDefinition(runId, stored);

				const run = await t.api.db.getRun(alice, runId);

				expect(run).toMatchObject({ id: runId, status: "failed", version: 1 });
				// Which steps are End steps is not known without the definition.
				expect(run?.outputs).toEqual([]);
				expect(run?.failedStep).toEqual({
					id: await stepId(runId, NODE.check),
					nodeId: NODE.check,
					nodeName: null,
					nodeKind: null,
					errorCode: "WORKFLOW_INVALID",
					error: "The stored definition is not valid",
				});
			});

			it("uses what it can read of a node: a name or a kind that is not text counts as missing", async () => {
				const runId = await runAfterTrigger([NODE.done, NODE.other, NODE.check]);
				await succeed(runId, NODE.done, { output: 1 });
				await succeed(runId, NODE.other, { output: 2 });
				await fail(runId, NODE.check);
				await storeAsDefinition(runId, {
					nodes: [
						{ id: NODE.done, name: { not: "text" }, kind: "end" },
						{ id: NODE.other, name: "other", kind: ["end"] },
						{ id: NODE.check, name: 7, kind: "somethingNew" },
					],
				});

				const run = await t.api.db.getRun(alice, runId);

				expect(run?.outputs).toEqual([{ nodeId: NODE.done, nodeName: null, output: 1 }]);
				expect(run?.failedStep).toMatchObject({ nodeId: NODE.check, nodeName: null, nodeKind: "somethingNew" });
			});

			it("answers for a test run whose snapshot cannot be read", async () => {
				const runId = await testRun(await workflowWithDraft());
				await storeAsDefinition(runId, { nodes: "none" });

				expect(await t.api.db.getRun(alice, runId)).toMatchObject({ id: runId, mode: "test", outputs: [], failedStep: null });
			});
		});
	});

	describe("listSteps", () => {
		const nodesOf = async (runId: string) => ((await t.api.db.listSteps(alice, runId)) ?? []).map((step) => step.nodeId);

		/** The steps of the run by node id. */
		async function stepsByNode(runId: string) {
			const steps = await t.api.db.listSteps(alice, runId);
			if (!steps) throw new Error(`Run ${runId} was not found`);
			return Object.fromEntries(steps.map((step) => [step.nodeId, step]));
		}

		it("returns null for a run that does not exist and for one of someone else's workflow", async () => {
			const runId = await newRun(alice);

			expect(await t.api.db.listSteps(alice, UNKNOWN_ID)).toBeNull();
			expect(await t.api.db.listSteps(bob, runId)).toBeNull();
		});

		it("has the trigger step of a queued run: pending, never started, no attempts", async () => {
			const runId = await newRun();

			const steps = await t.api.db.listSteps(alice, runId);

			const row = await stepRow(runId, NODE.trigger);
			expect(steps).toEqual([
				{
					id: row.id,
					nodeId: NODE.trigger,
					nodeName: "start",
					nodeKind: "manualTrigger",
					status: "pending",
					createdAt: row.created_at,
					startedAt: null,
					finishedAt: null,
					resumeAt: null,
					attempts: [],
				},
			]);
			expect(steps![0].createdAt).toBeInstanceOf(Date);
			// Inputs and outputs are read one step at a time.
			expect(steps![0]).not.toHaveProperty("input");
			expect(steps![0]).not.toHaveProperty("output");
		});

		it("is an empty list for a run without steps", async () => {
			const runId = await newRun();
			await t.pool.query("DELETE FROM step_executions WHERE run_id = $1", [runId]);

			expect(await t.api.db.listSteps(alice, runId)).toEqual([]);
		});

		it("lists the steps in the order they were created", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			await succeed(runId, NODE.check, { next: [NODE.yes] });
			await succeed(runId, NODE.yes, { next: [NODE.done] });
			await succeed(runId, NODE.done);

			expect(await nodesOf(runId)).toEqual([NODE.trigger, NODE.check, NODE.yes, NODE.done]);
		});

		it("lists steps that were created together in an order that stays the same", async () => {
			const runId = await runAfterTrigger([NODE.yes, NODE.no, NODE.done, NODE.other]);

			const first = await nodesOf(runId);
			await succeed(runId, NODE.no);
			await fail(runId, NODE.done, { retry: true });

			expect(first[0]).toBe(NODE.trigger);
			expect([...first.slice(1)].sort()).toEqual([NODE.yes, NODE.no, NODE.done, NODE.other]);
			expect(await nodesOf(runId)).toEqual(first);
		});

		it("has the steps of the branch that was not taken, skipped and without attempts", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			await succeed(runId, NODE.check, { next: [NODE.yes], skipped: [NODE.no, NODE.other] });
			await succeed(runId, NODE.yes, { next: [NODE.done] });
			await succeed(runId, NODE.done);

			const steps = await stepsByNode(runId);

			expect(Object.keys(steps).sort()).toEqual([NODE.trigger, NODE.check, NODE.yes, NODE.no, NODE.done, NODE.other]);
			for (const node of [NODE.no, NODE.other]) {
				const row = await stepRow(runId, node);
				expect(steps[node]).toMatchObject({ status: "skipped", startedAt: null, finishedAt: row.updated_at, attempts: [] });
			}
			expect(steps[NODE.no]).toMatchObject({ nodeName: "no", nodeKind: "log" });
			expect(steps[NODE.other]).toMatchObject({ nodeName: null, nodeKind: "end" });
			for (const node of [NODE.trigger, NODE.check, NODE.yes, NODE.done]) expect(steps[node].status).toBe("succeeded");
		});

		it("gives each step the name and the kind of its node", async () => {
			const runId = await runAfterTrigger([NODE.check, NODE.done]);

			const steps = await stepsByNode(runId);

			expect(steps[NODE.trigger]).toMatchObject({ nodeName: "start", nodeKind: "manualTrigger" });
			expect(steps[NODE.check]).toMatchObject({ nodeName: null, nodeKind: "ifElse" });
			expect(steps[NODE.done]).toMatchObject({ nodeName: "done", nodeKind: "end" });
		});

		it("lists the attempts of a step that was retried in order, each with its error", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			await fail(runId, NODE.yes, { code: "ECONNRESET", category: "network", error: "Connection reset", retry: true });
			await fail(runId, NODE.yes, { code: "HTTP_503", category: "server_error", error: "Service unavailable", retry: true });
			const waiting = (await stepsByNode(runId))[NODE.yes];
			await succeed(runId, NODE.yes);

			const step = (await stepsByNode(runId))[NODE.yes];

			const stored = await attemptRows(runId, NODE.yes);
			expect(step.attempts).toEqual([
				{ attemptNo: 1, status: "failed_retryable", startedAt: stored[0].started_at, finishedAt: stored[0].finished_at, errorCode: "ECONNRESET", errorCategory: "network", error: "Connection reset", retryAt: stored[0].retry_at },
				{ attemptNo: 2, status: "failed_retryable", startedAt: stored[1].started_at, finishedAt: stored[1].finished_at, errorCode: "HTTP_503", errorCategory: "server_error", error: "Service unavailable", retryAt: stored[1].retry_at },
				{ attemptNo: 3, status: "succeeded", startedAt: stored[2].started_at, finishedAt: stored[2].finished_at, errorCode: null, errorCategory: null, error: null, retryAt: null },
			]);
			expect(step.attempts[0].retryAt).toBeInstanceOf(Date);
			expect(step.attempts[0].startedAt).toBeInstanceOf(Date);
			expect(step.attempts[0].finishedAt).toBeInstanceOf(Date);
			// The step started with its first attempt and finished when it reached its last status.
			expect(step).toMatchObject({ status: "succeeded", startedAt: stored[0].started_at, finishedAt: (await stepRow(runId, NODE.yes)).updated_at });
			// Between two attempts it had not finished.
			expect(waiting).toMatchObject({ status: "failed_retryable", startedAt: stored[0].started_at, finishedAt: null });
			expect(waiting.attempts.map((attempt) => attempt.attemptNo)).toEqual([1, 2]);
		});

		it("shows when a step is tried again, and the run as waiting until then (decisions F16 and F19)", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			const held = await begin(runId, NODE.yes);
			const { retryAt } = await t.worker.db.failStep({ ...held, error: "Too many requests", errorCode: "HTTP_429", errorCategory: "rate_limited", retryDelayMs: 60_000 });

			const step = (await stepsByNode(runId))[NODE.yes];

			expect(step.attempts).toEqual([
				{ attemptNo: 1, status: "failed_retryable", startedAt: expect.any(Date), finishedAt: expect.any(Date), errorCode: "HTTP_429", errorCategory: "rate_limited", error: "Too many requests", retryAt },
			]);
			expect((retryAt as Date).getTime() - (step.attempts[0].finishedAt as Date).getTime()).toBe(60_000);
			expect(await t.api.db.getRun(alice, runId)).toMatchObject({ status: "waiting", finishedAt: null, failedStep: null });
			expect((await t.api.db.listRuns(alice, { limit: 10, status: "waiting" })).runs.map((run) => run.id)).toEqual([runId]);
			expect((await t.api.db.listRuns(alice, { limit: 10, status: "running" })).runs).toEqual([]);
		});

		it("shows a step that waits, the time it continues, and the run as waiting until then (decisions F16 and F21)", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			const held = await begin(runId, NODE.yes);
			const parked = await t.worker.db.parkStep({ ...held, output: { kept: true }, delayMs: 60_000 });
			if (parked.status !== "waiting") throw new Error(`Expected the step to wait, got ${parked.status}`);

			const step = (await stepsByNode(runId))[NODE.yes];

			// It has not finished: the one attempt it has went well, and the step goes on at `resumeAt`.
			expect(step).toMatchObject({ status: "waiting", startedAt: expect.any(Date), finishedAt: null, resumeAt: parked.resumeAt });
			expect(step.attempts).toEqual([{ attemptNo: 1, status: "succeeded", startedAt: step.startedAt, finishedAt: expect.any(Date), errorCode: null, errorCategory: null, error: null, retryAt: null }]);
			expect(parked.resumeAt.getTime() - (step.attempts[0].finishedAt as Date).getTime()).toBe(60_000);
			expect((await stepsByNode(runId))[NODE.trigger].resumeAt).toBeNull();
			expect(await t.api.db.getRun(alice, runId)).toMatchObject({ status: "waiting", finishedAt: null, failedStep: null });
			expect((await t.api.db.listRuns(alice, { limit: 10, status: "waiting" })).runs.map((run) => run.id)).toEqual([runId]);
		});

		it("keeps the time a step waited until once the step has continued", async () => {
			const runId = await runAfterTrigger([NODE.yes]);
			const parked = await t.worker.db.parkStep({ ...(await begin(runId, NODE.yes)), output: { kept: true }, delayMs: 0 });
			if (parked.status !== "waiting") throw new Error(`Expected the step to wait, got ${parked.status}`);
			await t.worker.db.completeStep({ ...(await begin(runId, NODE.yes)), output: { kept: true }, next: [], skippedNodeIds: [] });

			const step = (await stepsByNode(runId))[NODE.yes];

			expect(step).toMatchObject({ status: "succeeded", resumeAt: parked.resumeAt, finishedAt: (await stepRow(runId, NODE.yes)).updated_at });
			// The wait is between the end of the attempt and the end of the step: waking up added no attempt.
			expect(step.attempts.map((attempt) => [attempt.attemptNo, attempt.status])).toEqual([[1, "succeeded"]]);
			expect((await t.api.db.getRun(alice, runId))?.status).toBe("succeeded");
		});

		it("shows an attempt that is running, and the one a dead worker left behind", async () => {
			const runId = await newRun();
			const dead = await begin(runId, NODE.trigger);
			const first = (await stepsByNode(runId))[NODE.trigger];
			await expireLease(t.pool, dead.jobId);
			await begin(runId, NODE.trigger);

			const step = (await stepsByNode(runId))[NODE.trigger];

			expect(first).toMatchObject({ status: "running", startedAt: expect.any(Date), finishedAt: null });
			expect(first.attempts).toEqual([{ attemptNo: 1, status: "running", startedAt: first.startedAt, finishedAt: null, errorCode: null, errorCategory: null, error: null, retryAt: null }]);
			expect(step).toMatchObject({ status: "running", startedAt: first.startedAt, finishedAt: null });
			expect(step.attempts).toEqual([
				{ attemptNo: 1, status: "failed_retryable", startedAt: first.startedAt, finishedAt: expect.any(Date), errorCode: "ATTEMPT_ABANDONED", errorCategory: "abandoned", error: expect.stringContaining("lease expired"), retryAt: null },
				{ attemptNo: 2, status: "running", startedAt: expect.any(Date), finishedAt: null, errorCode: null, errorCategory: null, error: null, retryAt: null },
			]);
		});

		it("shows the steps of a failed run: the one that failed, and the ones that were closed with the run", async () => {
			const runId = await runAfterTrigger([NODE.yes, NODE.no, NODE.done]);
			await fail(runId, NODE.yes, { code: "FLAKY", retry: true });
			await fail(runId, NODE.no, { code: "BROKEN", error: "for good" });

			const steps = await stepsByNode(runId);

			expect(steps[NODE.no]).toMatchObject({ status: "failed_terminal", finishedAt: expect.any(Date) });
			expect(steps[NODE.no].attempts).toEqual([expect.objectContaining({ attemptNo: 1, status: "failed_terminal", errorCode: "BROKEN", errorCategory: "unknown", error: "for good", retryAt: null })]);
			// It was waiting for a retry that will not come.
			expect(steps[NODE.yes]).toMatchObject({ status: "failed_terminal", finishedAt: expect.any(Date) });
			expect(steps[NODE.yes].attempts).toEqual([expect.objectContaining({ attemptNo: 1, status: "failed_retryable", errorCode: "FLAKY" })]);
			// It never ran.
			expect(steps[NODE.done]).toMatchObject({ status: "skipped", startedAt: null, finishedAt: expect.any(Date), attempts: [] });
		});

		it("takes names from what the run executed, not from the draft or a later version", async () => {
			const workflowId = await publishedWorkflow();
			const real = await start(workflowId);
			const test = await testRun(workflowId);

			await t.api.db.saveDraft(alice, workflowId, { definition: graph(workflowId, 0, "begin"), revision: 1 });
			await publish(workflowId);
			const later = await start(workflowId);
			const laterTest = await testRun(workflowId);

			expect((await stepsByNode(real))[NODE.trigger].nodeName).toBe("start");
			expect((await stepsByNode(test))[NODE.trigger].nodeName).toBe("start");
			expect((await stepsByNode(later))[NODE.trigger].nodeName).toBe("begin");
			expect((await stepsByNode(laterTest))[NODE.trigger].nodeName).toBe("begin");
		});

		describe("with a stored definition that does not have what the steps need", () => {
			it("has no name and no kind for a step whose node is not in the definition", async () => {
				const runId = await runAfterTrigger([nodeId(77)]);

				const steps = await stepsByNode(runId);

				expect(steps[nodeId(77)]).toMatchObject({ nodeId: nodeId(77), nodeName: null, nodeKind: null, status: "pending" });
				expect(steps[NODE.trigger]).toMatchObject({ nodeName: "start", nodeKind: "manualTrigger" });
			});

			it.each([
				["has no nodes", {}],
				["has nodes that are not a list", { schemaVersion: 1, nodes: "none" }],
				["is not an object", 7],
				["has nodes that are not objects", { nodes: [1, "two", null, [NODE.trigger]] }],
			])("lists the steps without names and kinds when it %s", async (_label, stored) => {
				const runId = await runAfterTrigger([NODE.check]);
				await storeAsDefinition(runId, stored);

				const steps = await t.api.db.listSteps(alice, runId);

				expect(steps?.map((step) => [step.nodeId, step.nodeName, step.nodeKind, step.status])).toEqual([
					[NODE.trigger, null, null, "succeeded"],
					[NODE.check, null, null, "pending"],
				]);
			});

			it("lists a step once when two nodes of the definition carry its id, with what the first of them says", async () => {
				const runId = await newRun();
				await storeAsDefinition(runId, {
					nodes: [
						{ id: NODE.trigger, name: "first", kind: "manualTrigger" },
						{ id: NODE.trigger, name: "second", kind: "log" },
					],
				});

				const steps = await t.api.db.listSteps(alice, runId);

				expect(steps?.map((step) => [step.nodeId, step.nodeName, step.nodeKind])).toEqual([[NODE.trigger, "first", "manualTrigger"]]);
			});
		});

		it("lists the steps of a run that has many attempts once each", async () => {
			const runId = await runAfterTrigger([NODE.yes, NODE.no]);
			for (let n = 0; n < 3; n++) await fail(runId, NODE.yes, { retry: true });
			for (let n = 0; n < 2; n++) await fail(runId, NODE.no, { retry: true });

			const steps = await stepsByNode(runId);

			expect(await nodesOf(runId)).toHaveLength(3);
			expect(steps[NODE.trigger].attempts.map((attempt) => attempt.attemptNo)).toEqual([1]);
			expect(steps[NODE.yes].attempts.map((attempt) => attempt.attemptNo)).toEqual([1, 2, 3]);
			expect(steps[NODE.no].attempts.map((attempt) => attempt.attemptNo)).toEqual([1, 2]);
		});
	});

	describe("getStep", () => {
		it("returns the step as the list has it, with its input and its output", async () => {
			const runId = await runAfterTrigger([NODE.check]);
			await fail(runId, NODE.check, { retry: true });
			await succeed(runId, NODE.check, { output: { branch: "yes" }, next: [NODE.yes] });
			const listed = (await t.api.db.listSteps(alice, runId))!;

			const step = await t.api.db.getStep(alice, runId, await stepId(runId, NODE.check));

			expect(step).toEqual({ ...listed[1], input: { to: NODE.check }, output: { branch: "yes" } });
			expect(step?.attempts.map((attempt) => [attempt.attemptNo, attempt.status])).toEqual([
				[1, "failed_retryable"],
				[2, "succeeded"],
			]);
		});

		it("returns the payload as the input of the trigger step", async () => {
			const runId = await start(await publishedWorkflow(), { payload: { order: 7 } });

			const step = await t.api.db.getStep(alice, runId, await stepId(runId, NODE.trigger));

			expect(step).toMatchObject({ nodeId: NODE.trigger, nodeName: "start", status: "pending", input: { order: 7 }, output: null, attempts: [] });
		});

		it("returns null as the input and the output of a step that has none", async () => {
			const runId = await start(await publishedWorkflow(), { payload: undefined });
			await succeed(runId, NODE.trigger, { next: [NODE.check], skipped: [NODE.no] });

			const skipped = await t.api.db.getStep(alice, runId, await stepId(runId, NODE.no));
			const trigger = await t.api.db.getStep(alice, runId, await stepId(runId, NODE.trigger));

			expect(skipped).toMatchObject({ status: "skipped", input: null, output: null });
			expect(trigger).toMatchObject({ status: "succeeded", input: null, output: { from: NODE.trigger } });
		});

		it("returns null for a step that does not exist", async () => {
			const runId = await newRun();

			expect(await t.api.db.getStep(alice, runId, UNKNOWN_ID)).toBeNull();
		});

		it("returns null for a step of another run, also of the same workflow", async () => {
			const workflowId = await publishedWorkflow();
			const one = await start(workflowId);
			const two = await start(workflowId);

			expect(await t.api.db.getStep(alice, one, await stepId(two, NODE.trigger))).toBeNull();
			expect(await t.api.db.getStep(alice, two, await stepId(two, NODE.trigger))).not.toBeNull();
		});

		it("returns null for a run that does not exist and for one of someone else's workflow", async () => {
			const runId = await newRun(alice);
			const step = await stepId(runId, NODE.trigger);

			expect(await t.api.db.getStep(alice, UNKNOWN_ID, step)).toBeNull();
			expect(await t.api.db.getStep(bob, runId, step)).toBeNull();
			// Not through a run of their own either.
			expect(await t.api.db.getStep(bob, await newRun(bob), step)).toBeNull();
		});

		it("answers for a step whose run has a definition that cannot be read", async () => {
			const runId = await newRun();
			await storeAsDefinition(runId, "text");

			expect(await t.api.db.getStep(alice, runId, await stepId(runId, NODE.trigger))).toMatchObject({ nodeId: NODE.trigger, nodeName: null, nodeKind: null });
		});
	});
});
