import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { CreateTestRunResult, RerunRunResult, StartRunResult, StartedRun } from "../queries.js";
import { createTestDatabase, seedRun, seedUser, type TestDatabase } from "../testing.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead";
const NODE = { trigger: "00000000-0000-4000-8000-000000000001", log: "00000000-0000-4000-8000-000000000002" };

/** A definition with content: the draft of workflow `id`, or with a number one of its versions. `message` tells two of them apart. */
const graph = (id: string, version = 0, message = "first") => ({
	schemaVersion: 1,
	id,
	version,
	nodes: [
		{ id: NODE.trigger, kind: "manualTrigger", config: {}, position: { x: 0, y: 0 } },
		{ id: NODE.log, kind: "log", config: { message, data: { list: [1, "two", null] } }, position: { x: 200, y: 0 } },
	],
	edges: [{ id: "00000000-0000-4000-8000-000000000501", from: { nodeId: NODE.trigger, port: "default" }, to: { nodeId: NODE.log, port: "default" } }],
});

/** What a validator reports. The database only passes it through. */
interface Problem {
	code: string;
}

const noProblems = (): Problem[] => [];
const mustNotValidate = (): Problem[] => {
	throw new Error("The validator must not be asked about a draft that is not going to be run");
};

const findTrigger = (): string => NODE.trigger;
const mustNotLookForTrigger = (): string => {
	throw new Error("The trigger must not be looked for in a definition that is not going to be run");
};

/** Whether the promise settles within `ms`. */
const settlesWithin = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
	Promise.race([promise.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), ms))]);

/** The run of a start that went through. Fails the test if the start was refused. */
function runOf(result: { status: string; run?: StartedRun }): StartedRun {
	if (result.status !== "started" || !result.run) throw new Error(`Expected a run to be started, got ${result.status}`);
	return result.run;
}

interface RunRow {
	id: string;
	workflow_id: string;
	workflow_version_id: string | null;
	draft_snapshot_id: string | null;
	rerun_of_run_id: string | null;
	status: string;
	trigger_payload_json: unknown;
	created_at: Date;
	started_at: Date | null;
	finished_at: Date | null;
}

describe.skipIf(!url)("DatabaseClient starting runs", () => {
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
	const count = async (table: string) => (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))[0].n;
	const runRow = async (runId: string) => (await rows<RunRow>("SELECT * FROM runs WHERE id = $1", [runId]))[0];
	const stepRows = (runId: string) =>
		rows<{ id: string; node_id: string; status: string; input_json: unknown; output_json: unknown }>(
			"SELECT id, node_id, status, input_json, output_json FROM step_executions WHERE run_id = $1",
			[runId],
		);
	const jobRows = (runId: string) =>
		rows<{ step_execution_id: string; claimed_by: string | null }>(
			"SELECT j.step_execution_id, j.claimed_by FROM jobs j JOIN step_executions s ON s.id = j.step_execution_id WHERE s.run_id = $1",
			[runId],
		);
	const deliveryRows = () =>
		rows<{ workflow_id: string; source: string; delivery_id: string; run_id: string | null }>(
			"SELECT workflow_id, source, delivery_id, run_id FROM trigger_deliveries ORDER BY created_at, delivery_id",
		);
	const snapshotRows = (workflowId: string) =>
		rows<{ id: string; definition_json: unknown }>("SELECT id, definition_json FROM draft_snapshots WHERE workflow_id = $1 ORDER BY created_at, id", [workflowId]);
	const versionId = async (workflowId: string, version: number) =>
		(await rows<{ id: string }>("SELECT id FROM workflow_versions WHERE workflow_id = $1 AND version = $2", [workflowId, version]))[0].id;
	/** Whether the stored payload is SQL NULL, which a JSON null read through the driver cannot be told from. */
	const payloadIsSqlNull = async (runId: string) =>
		(await rows<{ run: boolean; step: boolean }>(
			"SELECT r.trigger_payload_json IS NULL AS run, s.input_json IS NULL AS step FROM runs r JOIN step_executions s ON s.run_id = r.id WHERE r.id = $1",
			[runId],
		))[0];

	/** Everything a start writes, to compare before and after a start that must write nothing. */
	const written = async () => ({
		runs: await count("runs"),
		steps: await count("step_executions"),
		jobs: await count("jobs"),
		snapshots: await count("draft_snapshots"),
		deliveries: await count("trigger_deliveries"),
	});
	const NOTHING = { runs: 0, steps: 0, jobs: 0, snapshots: 0, deliveries: 0 };

	/** A workflow whose draft (revision 1) is `graph(id)`. */
	async function workflowWithDraft(owner = alice): Promise<string> {
		const { id } = await t.api.db.createWorkflow(owner, { name: "Invoices", definition: graph(UNKNOWN_ID) });
		return id;
	}

	async function publish(workflowId: string, owner = alice): Promise<void> {
		const result = await t.api.db.publishDraft<Problem>(owner, workflowId, { validate: noProblems });
		if (result.status !== "published") throw new Error(`Expected the draft to be published, got ${result.status}`);
	}

	/** A workflow with `versions` published versions. Version n logs the message `v<n>`; the draft is left as the last of them. */
	async function publishedWorkflow(versions = 1, owner = alice): Promise<string> {
		const id = await workflowWithDraft(owner);
		for (let n = 1; n <= versions; n++) {
			await t.api.db.saveDraft(owner, id, { definition: graph(id, 0, `v${n}`), revision: n });
			await publish(id, owner);
		}
		return id;
	}

	const archive = (workflowId: string, archived = true) => t.api.db.updateWorkflow(alice, workflowId, { archived });

	/** Ends a run the way a worker would have: no job left, and a final status. */
	async function finish(runId: string, status = "succeeded"): Promise<void> {
		await t.pool.query("DELETE FROM jobs WHERE step_execution_id IN (SELECT id FROM step_executions WHERE run_id = $1)", [runId]);
		await t.pool.query("UPDATE step_executions SET status = 'succeeded', output_json = '{\"done\": true}'::jsonb WHERE run_id = $1", [runId]);
		await t.pool.query("UPDATE runs SET status = $2, started_at = NOW(), finished_at = NOW() WHERE id = $1", [runId, status]);
	}

	const start = (workflowId: string, params: { version?: number; payload?: unknown; idempotencyKey?: string } = {}, owner = alice) =>
		t.api.db.startRun(owner, workflowId, { payload: { n: 1 }, findTrigger, ...params });

	const testRun = (workflowId: string, params: { revision?: number; payload?: unknown; idempotencyKey?: string } = {}, owner = alice) =>
		t.api.db.createTestRun<Problem>(owner, workflowId, { payload: { n: 1 }, validate: noProblems, findTrigger, ...params });

	const rerun = (runId: string, params: { version?: "same" | "latest"; idempotencyKey?: string } = {}, owner = alice) =>
		t.api.db.rerunRun(owner, runId, { version: "same", findTrigger, ...params });

	/** A finished run of version 1 of a new workflow. */
	async function finishedRun(payload: unknown = { n: 1 }): Promise<{ workflowId: string; runId: string }> {
		const workflowId = await publishedWorkflow();
		const runId = runOf(await start(workflowId, { payload })).id;
		await finish(runId);
		return { workflowId, runId };
	}

	/** Holds a lock in a transaction of its own while `during` runs, then commits. */
	async function whileHolding(
		lock: string,
		params: unknown[],
		during: (holder: { query(sql: string, params?: unknown[]): Promise<unknown> }) => Promise<void>,
	): Promise<void> {
		const holder = await t.pool.connect();
		try {
			await holder.query("BEGIN");
			await holder.query(lock, params);
			await during(holder);
			await holder.query("COMMIT");
		} finally {
			// Only does something when `during` failed before the commit.
			await holder.query("ROLLBACK").catch(() => undefined);
			holder.release();
		}
	}

	describe("startRun", () => {
		it("creates a queued run of the latest version, with the step for its trigger node and a job for that step", async () => {
			const id = await publishedWorkflow();

			const result = await start(id, { payload: { order: 7 } });

			expect(result).toEqual({ status: "started", run: { id: expect.any(String), status: "queued", mode: "published" } });
			const { id: runId } = runOf(result);
			expect(await runRow(runId)).toMatchObject({
				workflow_id: id,
				workflow_version_id: await versionId(id, 1),
				draft_snapshot_id: null,
				rerun_of_run_id: null,
				status: "queued",
				trigger_payload_json: { order: 7 },
				started_at: null,
				finished_at: null,
			});
			const steps = await stepRows(runId);
			expect(steps).toEqual([{ id: expect.any(String), node_id: NODE.trigger, status: "pending", input_json: { order: 7 }, output_json: null }]);
			expect(await jobRows(runId)).toEqual([{ step_execution_id: steps[0].id, claimed_by: null }]);
			expect(await written()).toEqual({ ...NOTHING, runs: 1, steps: 1, jobs: 1 });
		});

		it("runs the latest of several versions when none is named", async () => {
			const id = await publishedWorkflow(3);

			const { id: runId } = runOf(await start(id));

			expect((await runRow(runId)).workflow_version_id).toBe(await versionId(id, 3));
		});

		it("runs the version that is named", async () => {
			const id = await publishedWorkflow(3);

			const { id: runId } = runOf(await start(id, { version: 2 }));

			expect((await runRow(runId)).workflow_version_id).toBe(await versionId(id, 2));
		});

		it("runs the latest version, not the draft that was saved after it", async () => {
			const id = await publishedWorkflow();
			await t.api.db.saveDraft(alice, id, { definition: graph(id, 0, "not published"), revision: 2 });
			const seen: unknown[] = [];

			await t.api.db.startRun(alice, id, {
				findTrigger: (definition) => {
					seen.push(definition);
					return NODE.trigger;
				},
			});

			expect(seen).toEqual([graph(id, 1, "v1")]);
		});

		it("starts the run at the node the trigger lookup names, and hands that lookup the stored definition of the version, once", async () => {
			const id = await publishedWorkflow(2);
			const seen: unknown[] = [];

			const result = await t.api.db.startRun(alice, id, {
				version: 1,
				findTrigger: (definition) => {
					seen.push(definition);
					return NODE.log;
				},
			});

			expect(seen).toEqual([graph(id, 1, "v1")]);
			expect((await stepRows(runOf(result).id)).map((step) => step.node_id)).toEqual([NODE.log]);
		});

		it("stores no payload as SQL NULL, on the run and on the trigger step", async () => {
			const id = await publishedWorkflow();

			const { id: runId } = runOf(await t.api.db.startRun(alice, id, { findTrigger }));

			expect(await payloadIsSqlNull(runId)).toEqual({ run: true, step: true });
		});

		it.each([
			["an object", { order: { id: 7, tags: ["a", "b"] } }],
			["an array", [1, "two", null]],
			["text", "hello"],
			["zero", 0],
			["false", false],
			["an empty object", {}],
		])("stores %s as the payload and as the input of the trigger step", async (_label, payload) => {
			const id = await publishedWorkflow();

			const { id: runId } = runOf(await start(id, { payload }));

			expect((await runRow(runId)).trigger_payload_json).toEqual(payload);
			expect((await stepRows(runId))[0].input_json).toEqual(payload);
			expect(await payloadIsSqlNull(runId)).toEqual({ run: false, step: false });
		});

		it("starts as many runs as it is asked for", async () => {
			const id = await publishedWorkflow();

			const first = runOf(await start(id));
			const second = runOf(await start(id));

			expect(second.id).not.toBe(first.id);
			expect(await written()).toEqual({ ...NOTHING, runs: 2, steps: 2, jobs: 2 });
		});

		describe("refusals", () => {
			it("reports not_found for a workflow that does not exist", async () => {
				expect(await start(UNKNOWN_ID)).toEqual({ status: "not_found" });
			});

			it("reports not_found for another user's workflow, and starts nothing", async () => {
				const id = await publishedWorkflow();

				expect(await start(id, {}, bob)).toEqual({ status: "not_found" });
				expect(await written()).toEqual(NOTHING);
			});

			it("reports archived for an archived workflow, and starts it again once it is restored", async () => {
				const id = await publishedWorkflow();
				await archive(id);

				expect(await start(id)).toEqual({ status: "archived" });
				expect(await written()).toEqual(NOTHING);

				await archive(id, false);
				expect((await start(id)).status).toBe("started");
			});

			it("reports not_published for a workflow that was never published, also when a version is named", async () => {
				const id = await workflowWithDraft();

				expect(await start(id)).toEqual({ status: "not_published" });
				expect(await start(id, { version: 1 })).toEqual({ status: "not_published" });
				expect(await written()).toEqual(NOTHING);
			});

			it("reports version_not_found for a version the workflow does not have", async () => {
				const id = await publishedWorkflow(2);

				expect(await start(id, { version: 3 })).toEqual({ status: "version_not_found" });
				expect(await written()).toEqual(NOTHING);
			});

			it("does not run the version of another workflow that has the number", async () => {
				const id = await publishedWorkflow(1);
				await publishedWorkflow(2);

				expect(await start(id, { version: 2 })).toEqual({ status: "version_not_found" });
			});

			it("reports trigger_refused when the trigger lookup returns null, and starts nothing", async () => {
				const id = await publishedWorkflow();

				const result = await t.api.db.startRun(alice, id, { payload: {}, idempotencyKey: "k", findTrigger: () => null });

				expect(result).toEqual({ status: "trigger_refused" });
				expect(await written()).toEqual(NOTHING);
			});

			it("starts nothing and passes the error on when the trigger lookup throws", async () => {
				const id = await publishedWorkflow();
				const broken = new Error("Version has no trigger node");

				const starting = t.api.db.startRun(alice, id, {
					idempotencyKey: "k",
					findTrigger: () => {
						throw broken;
					},
				});

				await expect(starting).rejects.toBe(broken);
				expect(await written()).toEqual(NOTHING);
			});

			it("checks in this order: the workflow, the archive, a published version, the named version", async () => {
				const unpublished = await workflowWithDraft();
				await archive(unpublished);
				const published = await publishedWorkflow();

				// Archived comes before never published.
				expect(await start(unpublished, { version: 9 })).toEqual({ status: "archived" });
				// Another user's workflow is not_found whatever else is wrong with the request.
				expect(await start(published, { version: 9 }, bob)).toEqual({ status: "not_found" });
				// The trigger is not looked for in a workflow that is refused before.
				for (const [id, params] of [
					[unpublished, {}],
					[published, { version: 9 }],
					[UNKNOWN_ID, {}],
				] as const) {
					const result = await t.api.db.startRun(alice, id, { ...params, findTrigger: mustNotLookForTrigger });
					expect(result.status).not.toBe("started");
				}
			});
		});

		describe("with an idempotency key", () => {
			it("records the key with the run it started", async () => {
				const id = await publishedWorkflow();

				const run = runOf(await start(id, { idempotencyKey: "order-7" }));

				expect(await deliveryRows()).toEqual([{ workflow_id: id, source: "api", delivery_id: "order-7", run_id: run.id }]);
			});

			it("returns the first run for the same key instead of starting another", async () => {
				const id = await publishedWorkflow();
				const first = runOf(await start(id, { idempotencyKey: "order-7" }));

				const second = await start(id, { idempotencyKey: "order-7", payload: { other: true } });

				expect(second).toEqual({ status: "repeated", run: { id: first.id, status: "queued", mode: "published" } });
				expect(await written()).toEqual({ ...NOTHING, runs: 1, steps: 1, jobs: 1, deliveries: 1 });
				// The first run keeps its own payload.
				expect((await runRow(first.id)).trigger_payload_json).toEqual({ n: 1 });
			});

			it("reports the status the first run has by now", async () => {
				const id = await publishedWorkflow();
				const first = runOf(await start(id, { idempotencyKey: "order-7" }));
				await finish(first.id, "failed");

				expect(await start(id, { idempotencyKey: "order-7" })).toEqual({ status: "repeated", run: { id: first.id, status: "failed", mode: "published" } });
			});

			it("starts a run per key", async () => {
				const id = await publishedWorkflow();

				const first = runOf(await start(id, { idempotencyKey: "a" }));
				const second = runOf(await start(id, { idempotencyKey: "b" }));

				expect(second.id).not.toBe(first.id);
				expect((await deliveryRows()).map((row) => row.delivery_id).sort()).toEqual(["a", "b"]);
			});

			it("records nothing for a start without a key", async () => {
				const id = await publishedWorkflow();

				await start(id);

				expect(await deliveryRows()).toEqual([]);
			});

			it("keeps the keys of each workflow apart", async () => {
				const one = await publishedWorkflow();
				const other = await publishedWorkflow();

				const first = runOf(await start(one, { idempotencyKey: "same" }));
				const second = runOf(await start(other, { idempotencyKey: "same" }));

				expect(second.id).not.toBe(first.id);
				expect(await count("runs")).toBe(2);
			});

			it("accepts a key of 255 characters and tells it from one that differs in the last", async () => {
				const id = await publishedWorkflow();
				const key = "k".repeat(254);

				const first = runOf(await start(id, { idempotencyKey: `${key}a` }));
				const second = runOf(await start(id, { idempotencyKey: `${key}b` }));

				expect(second.id).not.toBe(first.id);
				expect(await start(id, { idempotencyKey: `${key}a` })).toMatchObject({ status: "repeated", run: { id: first.id } });
			});

			it("answers a repeated key before it looks at the state of the workflow", async () => {
				const id = await publishedWorkflow();
				const first = runOf(await start(id, { idempotencyKey: "order-7" }));
				await archive(id);

				const repeated = await t.api.db.startRun(alice, id, { version: 9, idempotencyKey: "order-7", findTrigger: mustNotLookForTrigger });

				expect(repeated).toMatchObject({ status: "repeated", run: { id: first.id } });
				// A key that is new is refused like any start of an archived workflow.
				expect(await start(id, { idempotencyKey: "order-8" })).toEqual({ status: "archived" });
			});

			it("does not tell another user that a key was used", async () => {
				const id = await publishedWorkflow();
				await start(id, { idempotencyKey: "order-7" });

				expect(await start(id, { idempotencyKey: "order-7" }, bob)).toEqual({ status: "not_found" });
			});

			it("does not keep the key of a start that was refused", async () => {
				const id = await workflowWithDraft();
				expect(await start(id, { idempotencyKey: "order-7" })).toEqual({ status: "not_published" });
				expect(await deliveryRows()).toEqual([]);

				await publish(id);

				expect((await start(id, { idempotencyKey: "order-7" })).status).toBe("started");
			});

			it("starts one run when the same key arrives several times at once", async () => {
				const id = await publishedWorkflow();

				const results = await Promise.all(Array.from({ length: 8 }, () => start(id, { idempotencyKey: "order-7" })));

				expect(results.filter((result) => result.status === "started")).toHaveLength(1);
				expect(results.filter((result) => result.status === "repeated")).toHaveLength(7);
				const runIds = new Set(results.map((result) => (result as Extract<StartRunResult, { run: StartedRun }>).run.id));
				expect(runIds.size).toBe(1);
				expect(await written()).toEqual({ ...NOTHING, runs: 1, steps: 1, jobs: 1, deliveries: 1 });
			});

			it("starts a run per request when different keys arrive at once", async () => {
				const id = await publishedWorkflow();

				const results = await Promise.all(Array.from({ length: 6 }, (_, n) => start(id, { idempotencyKey: `order-${n}` })));

				expect(results.map((result) => result.status)).toEqual(Array(6).fill("started"));
				expect(await count("runs")).toBe(6);
			});
		});

		describe("next to an archive, a publish, or a save", () => {
			it("waits for an archive that is in progress, and is then refused", async () => {
				const id = await publishedWorkflow();
				let starting: Promise<StartRunResult> | undefined;

				await whileHolding("UPDATE workflows SET archived_at = NOW() WHERE id = $1", [id], async () => {
					starting = start(id);
					expect(await settlesWithin(starting, 300)).toBe(false);
				});

				expect(await starting).toEqual({ status: "archived" });
				expect(await written()).toEqual(NOTHING);
			});

			it("waits for a publish that is in progress, and then runs the version it published", async () => {
				const id = await publishedWorkflow();
				let starting: Promise<StartRunResult> | undefined;

				// What `publishDraft` holds until it commits, and the version it writes.
				await whileHolding("SELECT 1 FROM workflows WHERE id = $1 FOR NO KEY UPDATE", [id], async (publishing) => {
					await publishing.query(
						`
						INSERT INTO workflow_versions (workflow_id, owner_id, version, definition_json)
						SELECT workflow_id, owner_id, 2, definition_json || jsonb_build_object('version', 2) FROM workflow_drafts WHERE workflow_id = $1
						`,
						[id],
					);
					starting = start(id);
					expect(await settlesWithin(starting, 300)).toBe(false);
				});

				const run = runOf((await starting) as StartRunResult);
				expect((await runRow(run.id)).workflow_version_id).toBe(await versionId(id, 2));
			});

			it("does not wait for a save or for another start that is in progress", async () => {
				const id = await publishedWorkflow();

				// What a save and a start hold on the workflow.
				await whileHolding("SELECT 1 FROM workflows WHERE id = $1 FOR SHARE", [id], async () => {
					const starting = start(id);
					expect(await settlesWithin(starting, 2000)).toBe(true);
					expect((await starting).status).toBe("started");
				});
			});
		});
	});

	describe("createTestRun", () => {
		it("copies the draft into a snapshot and creates a queued run of that snapshot", async () => {
			const id = await workflowWithDraft();

			const result = await testRun(id, { payload: { order: 7 } });

			expect(result).toEqual({ status: "started", run: { id: expect.any(String), status: "queued", mode: "test" } });
			const { id: runId } = runOf(result);
			const snapshots = await snapshotRows(id);
			expect(snapshots).toEqual([{ id: expect.any(String), definition_json: graph(id, 0) }]);
			expect(await runRow(runId)).toMatchObject({
				workflow_id: id,
				workflow_version_id: null,
				draft_snapshot_id: snapshots[0].id,
				rerun_of_run_id: null,
				status: "queued",
				trigger_payload_json: { order: 7 },
			});
			const steps = await stepRows(runId);
			expect(steps).toEqual([{ id: expect.any(String), node_id: NODE.trigger, status: "pending", input_json: { order: 7 }, output_json: null }]);
			expect(await jobRows(runId)).toEqual([{ step_execution_id: steps[0].id, claimed_by: null }]);
		});

		it("runs a draft that was never published, and publishes nothing", async () => {
			const id = await workflowWithDraft();

			expect((await testRun(id)).status).toBe("started");

			expect(await count("workflow_versions")).toBe(0);
			expect(await t.api.db.getWorkflow(alice, id)).toMatchObject({ latestVersion: null, draftRevision: 1 });
		});

		it("runs the draft, not the version that was published before it was changed", async () => {
			const id = await publishedWorkflow();
			await t.api.db.saveDraft(alice, id, { definition: graph(id, 0, "not published"), revision: 2 });

			const { id: runId } = runOf(await testRun(id));

			const snapshots = await snapshotRows(id);
			expect(snapshots.map((row) => row.definition_json)).toEqual([graph(id, 0, "not published")]);
			expect(await runRow(runId)).toMatchObject({ workflow_version_id: null, draft_snapshot_id: snapshots[0].id });
		});

		it("keeps the snapshot as it was when the draft is saved again", async () => {
			const id = await workflowWithDraft();
			const { id: runId } = runOf(await testRun(id));

			await t.api.db.saveDraft(alice, id, { definition: graph(id, 0, "second"), revision: 1 });

			expect((await snapshotRows(id)).map((row) => row.definition_json)).toEqual([graph(id, 0, "first")]);
			// What a worker would load for the run is still the first draft.
			const step = (await stepRows(runId))[0];
			expect((await t.worker.db.loadStepContext(step.id)).definition).toEqual(graph(id, 0, "first"));
		});

		it("takes a snapshot per test run", async () => {
			const id = await workflowWithDraft();

			const first = runOf(await testRun(id));
			await t.api.db.saveDraft(alice, id, { definition: graph(id, 0, "second"), revision: 1 });
			const second = runOf(await testRun(id));

			expect((await snapshotRows(id)).map((row) => row.definition_json)).toEqual([graph(id, 0, "first"), graph(id, 0, "second")]);
			expect((await runRow(first.id)).draft_snapshot_id).not.toBe((await runRow(second.id)).draft_snapshot_id);
		});

		it("does not change the draft or the workflow", async () => {
			const id = await workflowWithDraft();
			const draft = await rows("SELECT * FROM workflow_drafts WHERE workflow_id = $1", [id]);
			const workflow = await rows("SELECT * FROM workflows WHERE id = $1", [id]);

			await testRun(id);

			expect(await rows("SELECT * FROM workflow_drafts WHERE workflow_id = $1", [id])).toEqual(draft);
			expect(await rows("SELECT * FROM workflows WHERE id = $1", [id])).toEqual(workflow);
		});

		it("stores no payload as SQL NULL", async () => {
			const id = await workflowWithDraft();

			const { id: runId } = runOf(await t.api.db.createTestRun<Problem>(alice, id, { validate: noProblems, findTrigger }));

			expect(await payloadIsSqlNull(runId)).toEqual({ run: true, step: true });
		});

		describe("the validator and the trigger lookup", () => {
			it("are each handed the stored draft, once, the validator first", async () => {
				const id = await workflowWithDraft();
				const calls: [string, unknown][] = [];

				const result = await t.api.db.createTestRun<Problem>(alice, id, {
					validate: (definition) => {
						calls.push(["validate", definition]);
						return [];
					},
					findTrigger: (definition) => {
						calls.push(["findTrigger", definition]);
						return NODE.log;
					},
				});

				expect(calls).toEqual([
					["validate", graph(id, 0)],
					["findTrigger", graph(id, 0)],
				]);
				expect((await stepRows(runOf(result).id)).map((step) => step.node_id)).toEqual([NODE.log]);
			});

			// Decision F29: as for a publish, the credentials the draft names are taken FOR SHARE.
			it("hand the validator a way to lock the user's credentials by name, and wait for an answer that comes later", async () => {
				const id = await workflowWithDraft();
				await t.api.db.createCredential(alice, { id: crypto.randomUUID(), name: "stripe_live", kind: "apiKey", allowedHosts: ["api.example.com"], keyId: "k", encryptedSecret: Buffer.from("x") });
				const seen: string[][] = [];

				const result = await t.api.db.createTestRun<Problem>(alice, id, {
					validate: async (_definition, lockCredentials) => {
						seen.push((await lockCredentials(["stripe_live", "missing"])).map((credential) => credential.name));
						await new Promise((resolve) => setTimeout(resolve, 20));
						return [];
					},
					findTrigger,
				});

				expect(result).toMatchObject({ status: "started" });
				expect(seen).toEqual([["stripe_live"]]);
				await t.pool.query("DELETE FROM credentials");
			});

			it("keep the draft from being run when the validator reports problems, which are returned", async () => {
				const id = await workflowWithDraft();
				const problems = [{ code: "NO_TRIGGER" }, { code: "UNREACHABLE_NODE" }];

				const result = await t.api.db.createTestRun<Problem>(alice, id, { idempotencyKey: "k", validate: () => problems, findTrigger: mustNotLookForTrigger });

				expect(result).toEqual({ status: "invalid", errors: problems });
				expect(await written()).toEqual(NOTHING);
			});

			it.each([
				["the validator", { validate: mustNotValidate, findTrigger }],
				["the trigger lookup", { validate: noProblems, findTrigger: mustNotLookForTrigger }],
			])("keep the draft from being run when %s throws, and the error is passed on", async (_label, callbacks) => {
				const id = await workflowWithDraft();

				await expect(t.api.db.createTestRun<Problem>(alice, id, { idempotencyKey: "k", ...callbacks })).rejects.toThrow(/must not/);
				expect(await written()).toEqual(NOTHING);
			});
		});

		describe("refusals", () => {
			it("reports not_found for a workflow that does not exist, and for another user's", async () => {
				const id = await workflowWithDraft();

				expect(await testRun(UNKNOWN_ID)).toEqual({ status: "not_found" });
				expect(await testRun(id, {}, bob)).toEqual({ status: "not_found" });
				expect(await written()).toEqual(NOTHING);
			});

			it("reports archived for an archived workflow, and runs it again once it is restored", async () => {
				const id = await workflowWithDraft();
				await archive(id);

				expect(await testRun(id)).toEqual({ status: "archived" });
				expect(await written()).toEqual(NOTHING);

				await archive(id, false);
				expect((await testRun(id)).status).toBe("started");
			});

			it("runs the draft when it is at the revision that is named", async () => {
				const id = await workflowWithDraft();
				await t.api.db.saveDraft(alice, id, { definition: graph(id, 0, "second"), revision: 1 });

				expect((await testRun(id, { revision: 2 })).status).toBe("started");
			});

			it("reports a conflict with the current revision when the draft is not at the revision that is named", async () => {
				const id = await workflowWithDraft();
				await t.api.db.saveDraft(alice, id, { definition: graph(id, 0, "second"), revision: 1 });

				expect(await testRun(id, { revision: 1 })).toEqual({ status: "conflict", currentRevision: 2 });
				expect(await testRun(id, { revision: 3 })).toEqual({ status: "conflict", currentRevision: 2 });
				expect(await written()).toEqual(NOTHING);
			});

			it("checks in this order: the workflow, the archive, the revision, the validator", async () => {
				const id = await workflowWithDraft();
				const invalid = (params: { revision?: number } = {}, owner = alice) =>
					t.api.db.createTestRun<Problem>(owner, id, { ...params, validate: () => [{ code: "NO_TRIGGER" }], findTrigger: mustNotLookForTrigger });
				const unasked = (params: { revision?: number } = {}, owner = alice) =>
					t.api.db.createTestRun<Problem>(owner, id, { ...params, validate: mustNotValidate, findTrigger: mustNotLookForTrigger });

				expect((await invalid()).status).toBe("invalid");
				// A stale revision comes before an invalid draft, and the validator is not asked.
				expect(await unasked({ revision: 5 })).toEqual({ status: "conflict", currentRevision: 1 });
				// Archived comes before both.
				await archive(id);
				expect(await unasked({ revision: 5 })).toEqual({ status: "archived" });
				expect(await unasked({ revision: 5 }, bob)).toEqual({ status: "not_found" });
			});
		});

		describe("with an idempotency key", () => {
			it("returns the first test run for the same key, and takes no second snapshot", async () => {
				const id = await workflowWithDraft();
				const first = runOf(await testRun(id, { idempotencyKey: "try-1" }));

				const second = await testRun(id, { idempotencyKey: "try-1" });

				expect(second).toEqual({ status: "repeated", run: { id: first.id, status: "queued", mode: "test" } });
				expect(await written()).toEqual({ runs: 1, steps: 1, jobs: 1, snapshots: 1, deliveries: 1 });
				expect(await deliveryRows()).toEqual([{ workflow_id: id, source: "api", delivery_id: "try-1", run_id: first.id }]);
			});

			it("answers a repeated key before it looks at the draft", async () => {
				const id = await workflowWithDraft();
				const first = runOf(await testRun(id, { idempotencyKey: "try-1" }));
				await archive(id);

				const repeated = await t.api.db.createTestRun<Problem>(alice, id, {
					revision: 9,
					idempotencyKey: "try-1",
					validate: mustNotValidate,
					findTrigger: mustNotLookForTrigger,
				});

				expect(repeated).toMatchObject({ status: "repeated", run: { id: first.id } });
			});

			it("shares its keys with the other starts of the workflow: a key a manual start used returns that run", async () => {
				const id = await publishedWorkflow();
				const manual = runOf(await start(id, { idempotencyKey: "shared" }));

				const repeated = await testRun(id, { idempotencyKey: "shared" });

				expect(repeated).toEqual({ status: "repeated", run: { id: manual.id, status: "queued", mode: "published" } });
				expect(await count("draft_snapshots")).toBe(0);
			});

			it("does not keep the key of a test run that was refused", async () => {
				const id = await workflowWithDraft();
				const refused = await t.api.db.createTestRun<Problem>(alice, id, { idempotencyKey: "try-1", validate: () => [{ code: "NO_TRIGGER" }], findTrigger });
				expect(refused.status).toBe("invalid");

				expect((await testRun(id, { idempotencyKey: "try-1" })).status).toBe("started");
			});

			it("starts one test run when the same key arrives several times at once", async () => {
				const id = await workflowWithDraft();

				const results = await Promise.all(Array.from({ length: 8 }, () => testRun(id, { idempotencyKey: "try-1" })));

				expect(results.filter((result) => result.status === "started")).toHaveLength(1);
				expect(results.filter((result) => result.status === "repeated")).toHaveLength(7);
				expect(await written()).toEqual({ runs: 1, steps: 1, jobs: 1, snapshots: 1, deliveries: 1 });
			});
		});

		describe("next to a save or an archive", () => {
			it("waits for a save that is in progress, and then runs what was saved", async () => {
				const id = await workflowWithDraft();
				let running: Promise<CreateTestRunResult<Problem>> | undefined;

				// What `saveDraft` holds until it commits: the workflow shared, and the draft row it rewrote.
				const saving = await t.pool.connect();
				try {
					await saving.query("BEGIN");
					await saving.query("SELECT 1 FROM workflows WHERE id = $1 FOR SHARE", [id]);
					await saving.query("UPDATE workflow_drafts SET definition_json = $2::jsonb, revision = revision + 1 WHERE workflow_id = $1", [
						id,
						JSON.stringify(graph(id, 0, "second")),
					]);

					running = testRun(id, { revision: 2 });
					// The test run must be waiting for the save, not have copied the draft from before it.
					expect(await settlesWithin(running, 300)).toBe(false);

					await saving.query("COMMIT");
				} finally {
					await saving.query("ROLLBACK").catch(() => undefined);
					saving.release();
				}

				expect((await running)?.status).toBe("started");
				expect((await snapshotRows(id)).map((row) => row.definition_json)).toEqual([graph(id, 0, "second")]);
			});

			it("makes a save wait until the draft it validated is copied", async () => {
				const id = await workflowWithDraft();
				let saving: Promise<unknown> | undefined;

				// What a test run holds between reading the draft and committing.
				await whileHolding("SELECT 1 FROM workflow_drafts WHERE workflow_id = $1 FOR SHARE", [id], async () => {
					saving = t.api.db.saveDraft(alice, id, { definition: graph(id, 0, "second"), revision: 1 });
					expect(await settlesWithin(saving, 300)).toBe(false);
					// Another test run does not wait.
					expect(await settlesWithin(testRun(id), 2000)).toBe(true);
				});

				expect(await saving).toMatchObject({ status: "saved", revision: 2 });
				expect((await snapshotRows(id)).map((row) => row.definition_json)).toEqual([graph(id, 0, "first")]);
			});

			it("waits for an archive that is in progress, and is then refused", async () => {
				const id = await workflowWithDraft();
				let running: Promise<CreateTestRunResult<Problem>> | undefined;

				await whileHolding("UPDATE workflows SET archived_at = NOW() WHERE id = $1", [id], async () => {
					running = testRun(id);
					expect(await settlesWithin(running, 300)).toBe(false);
				});

				expect(await running).toEqual({ status: "archived" });
				expect(await written()).toEqual(NOTHING);
			});
		});
	});

	describe("rerunRun", () => {
		it("creates a queued run of the same version with the same payload, linked to the run it repeats", async () => {
			const { workflowId, runId } = await finishedRun({ order: 7 });

			const result = await rerun(runId);

			expect(result).toEqual({ status: "started", run: { id: expect.any(String), status: "queued", mode: "published" } });
			const again = runOf(result);
			expect(again.id).not.toBe(runId);
			expect(await runRow(again.id)).toMatchObject({
				workflow_id: workflowId,
				workflow_version_id: await versionId(workflowId, 1),
				draft_snapshot_id: null,
				rerun_of_run_id: runId,
				status: "queued",
				trigger_payload_json: { order: 7 },
				started_at: null,
				finished_at: null,
			});
			const steps = await stepRows(again.id);
			expect(steps).toEqual([{ id: expect.any(String), node_id: NODE.trigger, status: "pending", input_json: { order: 7 }, output_json: null }]);
			expect(await jobRows(again.id)).toEqual([{ step_execution_id: steps[0].id, claimed_by: null }]);
		});

		it("leaves the run it repeats as it is", async () => {
			const { runId } = await finishedRun();
			const run = await runRow(runId);
			const steps = await stepRows(runId);

			await rerun(runId);

			expect(await runRow(runId)).toEqual(run);
			expect(await stepRows(runId)).toEqual(steps);
			expect(await jobRows(runId)).toEqual([]);
		});

		it.each(["succeeded", "failed", "canceled"])("reruns a run that %s", async (status) => {
			const workflowId = await publishedWorkflow();
			const runId = runOf(await start(workflowId)).id;
			await finish(runId, status);

			expect((await rerun(runId)).status).toBe("started");
		});

		it("reruns the version the run executed, not a newer one, unless the latest is asked for", async () => {
			const workflowId = await publishedWorkflow(2);
			const runId = runOf(await start(workflowId, { version: 1 })).id;
			await finish(runId);
			await t.api.db.saveDraft(alice, workflowId, { definition: graph(workflowId, 0, "v3"), revision: 3 });
			await publish(workflowId);

			const same = runOf(await rerun(runId));
			const latest = runOf(await rerun(runId, { version: "latest" }));

			expect((await runRow(same.id)).workflow_version_id).toBe(await versionId(workflowId, 1));
			expect(await runRow(latest.id)).toMatchObject({ workflow_version_id: await versionId(workflowId, 3), rerun_of_run_id: runId, trigger_payload_json: { n: 1 } });
			expect(latest.mode).toBe("published");
		});

		it("reruns a test run on its snapshot, as a test run again, whatever the draft is now", async () => {
			const workflowId = await workflowWithDraft();
			const runId = runOf(await testRun(workflowId, { payload: ["a"] })).id;
			await finish(runId);
			await t.api.db.saveDraft(alice, workflowId, { definition: graph(workflowId, 0, "second"), revision: 1 });
			const seen: unknown[] = [];

			const result = await t.api.db.rerunRun(alice, runId, {
				version: "same",
				findTrigger: (definition) => {
					seen.push(definition);
					return NODE.trigger;
				},
			});

			expect(result).toEqual({ status: "started", run: { id: expect.any(String), status: "queued", mode: "test" } });
			const snapshots = await snapshotRows(workflowId);
			expect(snapshots).toHaveLength(1);
			expect(await runRow(runOf(result).id)).toMatchObject({
				workflow_version_id: null,
				draft_snapshot_id: snapshots[0].id,
				rerun_of_run_id: runId,
				trigger_payload_json: ["a"],
			});
			expect(seen).toEqual([graph(workflowId, 0, "first")]);
		});

		it("reruns a test run on the latest published version when that is asked for", async () => {
			const workflowId = await publishedWorkflow(2);
			const runId = runOf(await testRun(workflowId)).id;
			await finish(runId);

			const result = await rerun(runId, { version: "latest" });

			expect(result).toMatchObject({ status: "started", run: { mode: "published" } });
			expect(await runRow(runOf(result).id)).toMatchObject({
				workflow_version_id: await versionId(workflowId, 2),
				draft_snapshot_id: null,
				rerun_of_run_id: runId,
			});
		});

		it("hands the trigger lookup the stored definition it is about to run, once", async () => {
			const workflowId = await publishedWorkflow(2);
			const runId = runOf(await start(workflowId, { version: 1 })).id;
			await finish(runId);
			const seen: unknown[] = [];
			const lookup = (definition: unknown) => {
				seen.push(definition);
				return NODE.log;
			};

			const same = await t.api.db.rerunRun(alice, runId, { version: "same", findTrigger: lookup });
			await t.api.db.rerunRun(alice, runId, { version: "latest", findTrigger: lookup });

			expect(seen).toEqual([graph(workflowId, 1, "v1"), graph(workflowId, 2, "v2")]);
			expect((await stepRows(runOf(same).id)).map((step) => step.node_id)).toEqual([NODE.log]);
		});

		it("repeats a run that had no payload without one", async () => {
			const workflowId = await publishedWorkflow();
			const runId = runOf(await t.api.db.startRun(alice, workflowId, { findTrigger })).id;
			await finish(runId);

			const again = runOf(await rerun(runId));

			expect(await payloadIsSqlNull(again.id)).toEqual({ run: true, step: true });
		});

		it("links a rerun of a rerun to the run it was asked to repeat", async () => {
			const { runId: first } = await finishedRun();
			const second = runOf(await rerun(first)).id;
			await finish(second);

			const third = runOf(await rerun(second)).id;

			expect((await runRow(third)).rerun_of_run_id).toBe(second);
			expect((await runRow(second)).rerun_of_run_id).toBe(first);
		});

		describe("refusals", () => {
			it("reports not_found for a run that does not exist, and for another user's", async () => {
				const { runId } = await finishedRun();

				expect(await rerun(UNKNOWN_ID)).toEqual({ status: "not_found" });
				expect(await rerun(runId, {}, bob)).toEqual({ status: "not_found" });
				expect(await count("runs")).toBe(1);
			});

			it.each(["queued", "running", "waiting"])("reports not_finished for a run that is %s", async (status) => {
				const workflowId = await publishedWorkflow();
				const runId = runOf(await start(workflowId)).id;
				await t.pool.query("UPDATE runs SET status = $2 WHERE id = $1", [runId, status]);

				expect(await rerun(runId)).toEqual({ status: "not_finished" });
				expect(await rerun(runId, { version: "latest" })).toEqual({ status: "not_finished" });
				expect(await count("runs")).toBe(1);
			});

			it("reports archived for a run of an archived workflow, and reruns it once the workflow is restored", async () => {
				const { workflowId, runId } = await finishedRun();
				await archive(workflowId);

				expect(await rerun(runId)).toEqual({ status: "archived" });
				expect(await rerun(runId, { version: "latest" })).toEqual({ status: "archived" });
				expect(await count("runs")).toBe(1);

				await archive(workflowId, false);
				expect((await rerun(runId)).status).toBe("started");
			});

			it("reports not_published when the latest version is asked for and the workflow has none", async () => {
				const workflowId = await workflowWithDraft();
				const runId = runOf(await testRun(workflowId)).id;
				await finish(runId);

				expect(await rerun(runId, { version: "latest" })).toEqual({ status: "not_published" });
				expect(await count("runs")).toBe(1);
				// The snapshot can still be run again.
				expect((await rerun(runId)).status).toBe("started");
			});

			it("checks in this order: the run, the archive, whether it is finished, a published version", async () => {
				const workflowId = await workflowWithDraft();
				const runId = runOf(await testRun(workflowId)).id;
				const unasked = (owner = alice) => t.api.db.rerunRun(owner, runId, { version: "latest", findTrigger: mustNotLookForTrigger });

				// Not finished comes before never published.
				expect(await unasked()).toEqual({ status: "not_finished" });
				// Archived comes before both.
				await archive(workflowId);
				expect(await unasked()).toEqual({ status: "archived" });
				expect(await unasked(bob)).toEqual({ status: "not_found" });
			});

			it("starts nothing and passes the error on when the trigger lookup throws", async () => {
				const { runId } = await finishedRun();

				await expect(t.api.db.rerunRun(alice, runId, { version: "same", idempotencyKey: "k", findTrigger: mustNotLookForTrigger })).rejects.toThrow(/must not/);
				expect(await written()).toEqual({ ...NOTHING, runs: 1, steps: 1 });
			});
		});

		describe("with an idempotency key", () => {
			it("returns the first rerun for the same key instead of starting another", async () => {
				const { workflowId, runId } = await finishedRun();
				const first = runOf(await rerun(runId, { idempotencyKey: "again-1" }));

				const second = await rerun(runId, { idempotencyKey: "again-1", version: "latest" });

				expect(second).toEqual({ status: "repeated", run: { id: first.id, status: "queued", mode: "published" } });
				expect(await count("runs")).toBe(2);
				expect(await deliveryRows()).toEqual([{ workflow_id: workflowId, source: "api", delivery_id: "again-1", run_id: first.id }]);
			});

			it("keeps its keys per workflow: a key the start of the run used returns that run", async () => {
				const workflowId = await publishedWorkflow();
				const runId = runOf(await start(workflowId, { idempotencyKey: "shared" })).id;
				await finish(runId);

				expect(await rerun(runId, { idempotencyKey: "shared" })).toEqual({ status: "repeated", run: { id: runId, status: "succeeded", mode: "published" } });
				expect(await count("runs")).toBe(1);
			});

			it("answers a repeated key before it looks at the state of the run or the workflow", async () => {
				const { workflowId, runId } = await finishedRun();
				const first = runOf(await rerun(runId, { idempotencyKey: "again-1" }));
				await archive(workflowId);

				// The rerun itself is still queued, and rerunning it with the key that created it returns it.
				const repeated = await t.api.db.rerunRun(alice, first.id, { version: "same", idempotencyKey: "again-1", findTrigger: mustNotLookForTrigger });

				expect(repeated).toMatchObject({ status: "repeated", run: { id: first.id } });
				expect(await rerun(runId, { idempotencyKey: "again-1" }, bob)).toEqual({ status: "not_found" });
			});

			it("does not keep the key of a rerun that was refused", async () => {
				const workflowId = await publishedWorkflow();
				const runId = runOf(await start(workflowId)).id;
				expect(await rerun(runId, { idempotencyKey: "again-1" })).toEqual({ status: "not_finished" });
				expect(await deliveryRows()).toEqual([]);

				await finish(runId);

				expect((await rerun(runId, { idempotencyKey: "again-1" })).status).toBe("started");
			});

			it("starts one rerun when the same key arrives several times at once", async () => {
				const { runId } = await finishedRun();

				const results: RerunRunResult[] = await Promise.all(Array.from({ length: 8 }, () => rerun(runId, { idempotencyKey: "again-1" })));

				expect(results.filter((result) => result.status === "started")).toHaveLength(1);
				expect(results.filter((result) => result.status === "repeated")).toHaveLength(7);
				expect(await count("runs")).toBe(2);
			});
		});

		it("waits for an archive that is in progress, and is then refused", async () => {
			const { workflowId, runId } = await finishedRun();
			let rerunning: Promise<RerunRunResult> | undefined;

			await whileHolding("UPDATE workflows SET archived_at = NOW() WHERE id = $1", [workflowId], async () => {
				rerunning = rerun(runId);
				expect(await settlesWithin(rerunning, 300)).toBe(false);
			});

			expect(await rerunning).toEqual({ status: "archived" });
			expect(await count("runs")).toBe(1);
		});
	});

	describe("seedRun", () => {
		it("still creates a run of a version by its id, as the queue tests use it", async () => {
			const id = await publishedWorkflow();

			const { runId, stepExecutionId } = await seedRun(t.pool, { workflowVersionId: await versionId(id, 1), triggerNodeId: NODE.trigger, triggerPayload: { n: 1 } });

			expect(await runRow(runId)).toMatchObject({ workflow_id: id, draft_snapshot_id: null, rerun_of_run_id: null, status: "queued", trigger_payload_json: { n: 1 } });
			expect((await stepRows(runId)).map((step) => step.id)).toEqual([stepExecutionId]);
			expect(await jobRows(runId)).toEqual([{ step_execution_id: stepExecutionId, claimed_by: null }]);
		});
	});
});
