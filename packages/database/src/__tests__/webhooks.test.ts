import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { DatabaseClient, type StartWebhookRunResult, type WebhookStartPlan } from "../queries.js";
import { createTestDatabase, seedUser, type TestDatabase } from "../testing.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead";
const NODE = { trigger: "00000000-0000-4000-8000-000000000001", end: "00000000-0000-4000-8000-000000000002" };

/** A hash as the API stores one: 64 hex characters. */
const hashOf = (n: number): string => n.toString(16).padStart(64, "0");

/** A definition whose trigger is a webhook. The database does not read it; the test's `prepare` does. */
const graph = (id: string) => ({
	schemaVersion: 1,
	id,
	version: 0,
	nodes: [
		{ id: NODE.trigger, kind: "webhookTrigger", config: {}, position: { x: 0, y: 0 } },
		{ id: NODE.end, kind: "end", config: {}, position: { x: 200, y: 0 } },
	],
	edges: [{ id: "00000000-0000-4000-8000-000000000501", from: { nodeId: NODE.trigger, port: "default" }, to: { nodeId: NODE.end, port: "default" } }],
});

const LIMITS = { runsPerMinute: 60, maxUnfinishedRuns: 100 };

/** What the receiver decides from the version: a start of the trigger node with this payload and delivery ID. */
const accept = (payload: unknown = { body: { n: 1 } }, deliveryId?: string): WebhookStartPlan => ({ triggerNodeId: NODE.trigger, payload, deliveryId });
const mustNotPrepare = (): WebhookStartPlan => {
	throw new Error("The receiver must not be asked about a version that is not going to run");
};

/**
 * Step 8 of Phase 4 (decisions F31 to F33): the token and the secret of a
 * webhook, the lookup without a user, the switch on the workflow, and the
 * start of a run by a webhook request with its deduplication and its limits.
 */
describe.skipIf(!url)("DatabaseClient and webhooks", () => {
	let t: TestDatabase;
	let alice: string;
	let bob: string;

	const rows = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await t.pool.query(sql, params)).rows as T[];
	const webhookRow = async (workflowId: string) => (await rows<{ token_hash: string; signing_secret: string | null; secret_set_at: Date | null; created_at: Date; rotated_at: Date }>("SELECT * FROM webhooks WHERE workflow_id = $1", [workflowId]))[0];
	const runRows = (workflowId: string) => rows<{ id: string; trigger_source: string; status: string; trigger_payload_json: unknown }>("SELECT id, trigger_source, status, trigger_payload_json FROM runs WHERE workflow_id = $1 ORDER BY created_at, id", [workflowId]);
	const deliveryRows = (workflowId: string) => rows<{ source: string; delivery_id: string; run_id: string | null }>("SELECT source, delivery_id, run_id FROM trigger_deliveries WHERE workflow_id = $1 ORDER BY created_at", [workflowId]);

	/** A workflow of the user, published once with a webhook trigger. */
	async function published(owner = alice, name = "Orders"): Promise<string> {
		const { id } = await t.api.db.createWorkflow(owner, { name, definition: graph(UNKNOWN_ID) });
		const result = await t.api.db.publishDraft<string>(owner, id, { validate: () => [] });
		if (result.status !== "published") throw new Error(`Expected the draft to be published, got ${result.status}`);
		return id;
	}

	const start = (workflowId: string, plan: (definition: unknown) => WebhookStartPlan = () => accept(), limits = LIMITS, owner = alice): Promise<StartWebhookRunResult> =>
		t.api.db.startWebhookRun(owner, workflowId, { limits, prepare: plan });

	function runOf(result: StartWebhookRunResult): string {
		if (result.status !== "started" && result.status !== "repeated") throw new Error(`Expected a run, got ${result.status}`);
		return result.run.id;
	}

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

	describe("setWebhookToken", () => {
		it("makes the webhook of a workflow: the hash is stored, the token is not, and the times are the same", async () => {
			const id = await published();

			const made = await t.api.db.setWebhookToken(alice, id, hashOf(1));

			expect(made).toEqual({ createdAt: expect.any(Date), rotatedAt: made?.createdAt });
			expect(await webhookRow(id)).toMatchObject({ token_hash: hashOf(1), signing_secret: null, secret_set_at: null });
		});

		it("replaces the token of a webhook that exists, keeps its secret and its first time, and dates the change", async () => {
			const id = await published();
			const made = await t.api.db.setWebhookToken(alice, id, hashOf(1));
			await t.api.db.setWebhookSecret(alice, id, "a secret of sixteen");
			await t.pool.query("UPDATE webhooks SET created_at = created_at - interval '1 day', rotated_at = rotated_at - interval '1 day' WHERE workflow_id = $1", [id]);

			const rotated = await t.api.db.setWebhookToken(alice, id, hashOf(2));

			expect(rotated?.createdAt.getTime()).toBeLessThan(made!.createdAt.getTime());
			expect(rotated?.rotatedAt.getTime()).toBeGreaterThan(rotated!.createdAt.getTime());
			expect(await webhookRow(id)).toMatchObject({ token_hash: hashOf(2), signing_secret: "a secret of sixteen" });
			expect(await t.api.db.lookupWebhook(hashOf(1))).toBeNull();
		});

		it("answers null for a workflow the user does not have", async () => {
			const ofBob = await published(bob);

			expect(await t.api.db.setWebhookToken(alice, ofBob, hashOf(1))).toBeNull();
			expect(await t.api.db.setWebhookToken(alice, UNKNOWN_ID, hashOf(1))).toBeNull();
			expect(await webhookRow(ofBob)).toBeUndefined();
		});

		it("is seen on the workflow's record, without the token", async () => {
			const id = await published();
			expect((await t.api.db.getWorkflow(alice, id))?.webhook).toBeNull();

			const made = await t.api.db.setWebhookToken(alice, id, hashOf(1));

			const record = await t.api.db.getWorkflow(alice, id);
			expect(record?.webhook).toEqual({ createdAt: made?.createdAt, rotatedAt: made?.rotatedAt, hasSecret: false });
			expect(JSON.stringify(record)).not.toContain(hashOf(1));
		});
	});

	describe("setWebhookSecret and clearWebhookSecret", () => {
		it("needs a webhook first", async () => {
			const id = await published();

			expect(await t.api.db.setWebhookSecret(alice, id, "a secret of sixteen")).toEqual({ status: "no_webhook" });
			expect(await t.api.db.setWebhookSecret(alice, UNKNOWN_ID, "a secret of sixteen")).toEqual({ status: "not_found" });
			expect(await t.api.db.setWebhookSecret(bob, id, "a secret of sixteen")).toEqual({ status: "not_found" });
		});

		it("stores the secret with its time, replaces it, and shows on the record that there is one", async () => {
			const id = await published();
			await t.api.db.setWebhookToken(alice, id, hashOf(1));

			const set = await t.api.db.setWebhookSecret(alice, id, "a secret of sixteen");
			expect(set).toEqual({ status: "set", secretSetAt: expect.any(Date) });
			expect(await webhookRow(id)).toMatchObject({ signing_secret: "a secret of sixteen", secret_set_at: set.status === "set" ? set.secretSetAt : null });
			expect((await t.api.db.getWorkflow(alice, id))?.webhook?.hasSecret).toBe(true);

			await t.api.db.setWebhookSecret(alice, id, "another secret, longer");
			expect((await webhookRow(id)).signing_secret).toBe("another secret, longer");
			expect(await t.api.db.lookupWebhook(hashOf(1))).toMatchObject({ signingSecret: "another secret, longer" });
		});

		it("clears the secret, also when there is none, and says so for a workflow the user does not have", async () => {
			const id = await published();
			await t.api.db.setWebhookToken(alice, id, hashOf(1));
			await t.api.db.setWebhookSecret(alice, id, "a secret of sixteen");

			expect(await t.api.db.clearWebhookSecret(alice, id)).toEqual({ status: "cleared" });
			expect(await webhookRow(id)).toMatchObject({ signing_secret: null, secret_set_at: null, token_hash: hashOf(1) });
			expect(await t.api.db.clearWebhookSecret(alice, id)).toEqual({ status: "cleared" });
			expect(await t.api.db.clearWebhookSecret(alice, await published(alice, "No webhook"))).toEqual({ status: "cleared" });
			expect(await t.api.db.clearWebhookSecret(bob, id)).toEqual({ status: "not_found" });
			expect((await t.api.db.getWorkflow(alice, id))?.webhook?.hasSecret).toBe(false);
		});
	});

	describe("lookupWebhook", () => {
		it("answers the workflow, its owner, and its secret for a token's hash, without a user", async () => {
			const id = await published();
			await t.api.db.setWebhookToken(alice, id, hashOf(1));

			expect(await t.api.db.lookupWebhook(hashOf(1))).toEqual({ workflowId: id, ownerId: alice, signingSecret: null });
			await t.api.db.setWebhookSecret(alice, id, "a secret of sixteen");
			expect(await t.api.db.lookupWebhook(hashOf(1))).toEqual({ workflowId: id, ownerId: alice, signingSecret: "a secret of sixteen" });
		});

		it("answers null for a hash nobody has", async () => {
			expect(await t.api.db.lookupWebhook(hashOf(404))).toBeNull();
			expect(await t.api.db.lookupWebhook("")).toBeNull();
		});
	});

	describe("the switch (decision F33)", () => {
		it("is on for a new workflow, and goes off and on through updateWorkflow, which dates the change", async () => {
			const id = await published();
			expect((await t.api.db.getWorkflow(alice, id))?.active).toBe(true);
			await t.pool.query("UPDATE workflows SET updated_at = updated_at - interval '1 day' WHERE id = $1", [id]);

			const off = await t.api.db.updateWorkflow(alice, id, { active: false });
			expect(off).toMatchObject({ active: false, archivedAt: null, name: "Orders" });
			expect(off!.updatedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);

			const renamed = await t.api.db.updateWorkflow(alice, id, { name: "Renamed" });
			expect(renamed).toMatchObject({ active: false, name: "Renamed" });

			expect((await t.api.db.updateWorkflow(alice, id, { active: true, archived: true }))).toMatchObject({ active: true, archivedAt: expect.any(Date) });
			expect((await t.api.db.listWorkflows(alice, { archived: true, limit: 10 })).workflows.map((entry) => entry.active)).toEqual([true]);
		});
	});

	describe("startWebhookRun", () => {
		it("starts a run of the latest version, marked as started by a webhook, with the payload the receiver built", async () => {
			const id = await published();

			const result = await start(id, () => accept({ body: { event: "paid" }, headers: {}, query: {} }, "d-1"));

			expect(result).toEqual({ status: "started", run: { id: expect.any(String), status: "queued", mode: "published" } });
			expect(await runRows(id)).toEqual([{ id: runOf(result), trigger_source: "webhook", status: "queued", trigger_payload_json: { body: { event: "paid" }, headers: {}, query: {} } }]);
			expect(await deliveryRows(id)).toEqual([{ source: "webhook", delivery_id: "d-1", run_id: runOf(result) }]);
			expect((await rows<{ node_id: string; input_json: unknown }>("SELECT node_id, input_json FROM step_executions WHERE run_id = $1", [runOf(result)]))).toEqual([{ node_id: NODE.trigger, input_json: { body: { event: "paid" }, headers: {}, query: {} } }]);
		});

		it("hands the receiver the stored definition of the latest version, once", async () => {
			const id = await published();
			await t.api.db.saveDraft(alice, id, { definition: { ...graph(id), version: 0, nodes: graph(id).nodes.slice(0, 1), edges: [] }, revision: 1 });
			await t.api.db.publishDraft<string>(alice, id, { validate: () => [] });
			const seen: unknown[] = [];

			await start(id, (definition) => {
				seen.push(definition);
				return accept();
			});

			expect(seen).toEqual([{ ...graph(id), version: 2, nodes: graph(id).nodes.slice(0, 1), edges: [] }]);
		});

		it("gives a delivery that arrives again the run it started, and writes nothing", async () => {
			const id = await published();
			const first = await start(id, () => accept({ n: 1 }, "d-1"));

			const again = await start(id, () => accept({ n: 2 }, "d-1"));

			expect(again).toEqual({ status: "repeated", run: { id: runOf(first), status: "queued", mode: "published" } });
			expect(await runRows(id)).toHaveLength(1);
			expect(await deliveryRows(id)).toHaveLength(1);
		});

		it("starts one run for a delivery that arrives eight times at the same moment", async () => {
			const id = await published();

			const results = await Promise.all(Array.from({ length: 8 }, () => start(id, () => accept({ n: 1 }, "d-1"))));

			expect(results.filter((result) => result.status === "started")).toHaveLength(1);
			expect(new Set(results.map(runOf)).size).toBe(1);
			expect(await runRows(id)).toHaveLength(1);
		});

		// Step 11 (decision F35): the same delivery arrives again while the first start is being stored.
		it("gives a delivery that arrives again while the first is being stored the first one's run", async () => {
			const id = await published();

			// A client of the API's role whose connections pause on the statement that records the delivery, inside the transaction, until released.
			let release: () => void = () => {};
			const released = new Promise<void>((resolve) => (release = resolve));
			let reached: () => void = () => {};
			const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
			const pausing = {
				async connect() {
					const client = await t.api.pool.connect();
					return new Proxy(client, {
						get(target, property, receiver) {
							if (property === "query") {
								return async (text: string, params?: unknown[]) => {
									const result = await target.query(text, params);
									if (/INSERT INTO trigger_deliveries/.test(text)) {
										reached();
										await released;
									}
									return result;
								};
							}
							const value = Reflect.get(target, property, receiver);
							return typeof value === "function" ? value.bind(target) : value;
						},
					});
				},
				query: (text: string, params?: unknown[]) => t.api.pool.query(text, params),
			} as unknown as typeof t.api.pool;
			const slow = new DatabaseClient(pausing);

			const first = slow.startWebhookRun(alice, id, { limits: LIMITS, prepare: () => accept({ n: 1 }, "d-1") });
			await reachedPromise;
			// The second arrives now: it waits for the first on the unique key of the delivery.
			const second = start(id, () => accept({ n: 2 }, "d-1"));
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(await runRows(id)).toHaveLength(0);
			release();

			const [a, b] = await Promise.all([first, second]);
			expect(a.status).toBe("started");
			expect(b).toEqual({ status: "repeated", run: { id: runOf(a), status: "queued", mode: "published" } });
			expect(await runRows(id)).toHaveLength(1);
			expect((await runRows(id))[0].trigger_payload_json).toEqual({ n: 1 });
		});

		it("starts a run for every request without a delivery ID", async () => {
			const id = await published();

			await start(id, () => accept({ n: 1 }));
			await start(id, () => accept({ n: 1 }));

			expect(await runRows(id)).toHaveLength(2);
			expect(await deliveryRows(id)).toEqual([]);
		});

		it("keeps the deliveries of webhooks apart from the idempotency keys of the API", async () => {
			const id = await published();
			await t.api.db.startRun(alice, id, { idempotencyKey: "d-1", findTrigger: () => NODE.trigger });

			expect((await start(id, () => accept({ n: 1 }, "d-1"))).status).toBe("started");
			expect((await deliveryRows(id)).map((row) => row.source).sort()).toEqual(["api", "webhook"]);
		});

		describe("refusals", () => {
			it("reports not_found for a workflow that does not exist and for another user's, without asking the receiver", async () => {
				const ofBob = await published(bob);

				expect(await start(UNKNOWN_ID, mustNotPrepare)).toEqual({ status: "not_found" });
				expect(await start(ofBob, mustNotPrepare)).toEqual({ status: "not_found" });
			});

			it("reports not_published for a workflow without a version", async () => {
				const { id } = await t.api.db.createWorkflow(alice, { name: "Draft only", definition: graph(UNKNOWN_ID) });

				expect(await start(id, mustNotPrepare)).toEqual({ status: "not_published" });
			});

			it("passes on what the receiver refuses, and writes nothing", async () => {
				const id = await published();

				expect(await start(id, () => ({ refused: "trigger_not_webhook" }))).toEqual({ status: "trigger_not_webhook" });
				expect(await start(id, () => ({ refused: "invalid_signature" }))).toEqual({ status: "invalid_signature" });
				expect(await runRows(id)).toEqual([]);
			});

			it("reports archived and inactive, after the signature and before a run, and still answers a delivery that was handled before", async () => {
				const id = await published();
				const handled = await start(id, () => accept({ n: 1 }, "d-1"));

				await t.api.db.updateWorkflow(alice, id, { active: false });
				expect(await start(id, () => accept({ n: 2 }, "d-2"))).toEqual({ status: "inactive" });
				expect(await start(id, () => ({ refused: "invalid_signature" }))).toEqual({ status: "invalid_signature" });
				expect(await start(id, () => accept({ n: 1 }, "d-1"))).toMatchObject({ status: "repeated", run: { id: runOf(handled) } });

				await t.api.db.updateWorkflow(alice, id, { active: true, archived: true });
				expect(await start(id, () => accept({ n: 3 }, "d-3"))).toEqual({ status: "archived" });

				expect(await runRows(id)).toHaveLength(1);
			});

			it("starts a run of an inactive workflow by hand and as a test run: the switch is for the webhook alone", async () => {
				const id = await published();
				await t.api.db.updateWorkflow(alice, id, { active: false });

				expect((await t.api.db.startRun(alice, id, { findTrigger: () => NODE.trigger })).status).toBe("started");
				expect((await t.api.db.createTestRun<string>(alice, id, { validate: () => [], findTrigger: () => NODE.trigger })).status).toBe("started");
			});
		});

		describe("the limits (decision F10)", () => {
			it("refuses the start that would pass the runs per minute, and says how long to wait", async () => {
				const id = await published();
				await start(id);
				await start(id);

				const refused = await start(id, () => accept(), { runsPerMinute: 2, maxUnfinishedRuns: 100 });

				expect(refused).toMatchObject({ status: "rate_limited" });
				if (refused.status !== "rate_limited") throw new Error("unreachable");
				expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1);
				expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60);
				expect(await runRows(id)).toHaveLength(2);
			});

			it("counts the runs of the last minute only, and only those a webhook started", async () => {
				const id = await published();
				await start(id);
				await t.pool.query("UPDATE runs SET created_at = created_at - interval '61 seconds' WHERE workflow_id = $1", [id]);
				await t.api.db.startRun(alice, id, { findTrigger: () => NODE.trigger });
				await t.api.db.createTestRun<string>(alice, id, { validate: () => [], findTrigger: () => NODE.trigger });

				expect((await start(id, () => accept(), { runsPerMinute: 1, maxUnfinishedRuns: 100 })).status).toBe("started");
			});

			it("refuses the start that would pass the unfinished runs, and counts a run that is over no more", async () => {
				const id = await published();
				const first = await start(id);

				const refused = await start(id, () => accept(), { runsPerMinute: 60, maxUnfinishedRuns: 1 });
				expect(refused).toEqual({ status: "rate_limited", retryAfterSeconds: 60 });

				await t.pool.query("UPDATE runs SET status = 'succeeded', finished_at = NOW() WHERE id = $1", [runOf(first)]);
				expect((await start(id, () => accept(), { runsPerMinute: 60, maxUnfinishedRuns: 1 })).status).toBe("started");
			});

			it("counts per workflow", async () => {
				const id = await published();
				const other = await published(alice, "Other");
				await start(id);

				expect((await start(other, () => accept(), { runsPerMinute: 1, maxUnfinishedRuns: 1 })).status).toBe("started");
			});

			it("answers a repeated delivery before the limits", async () => {
				const id = await published();
				const first = await start(id, () => accept({ n: 1 }, "d-1"));

				expect(await start(id, () => accept({ n: 1 }, "d-1"), { runsPerMinute: 1, maxUnfinishedRuns: 1 })).toMatchObject({ status: "repeated", run: { id: runOf(first) } });
			});
		});
	});

	describe("the other starts record how the run began (decision F33)", () => {
		it("marks a manual start, a test run, and a rerun", async () => {
			const id = await published();
			const manual = runOf(await t.api.db.startRun(alice, id, { findTrigger: () => NODE.trigger }) as StartWebhookRunResult);
			await t.api.db.createTestRun<string>(alice, id, { validate: () => [], findTrigger: () => NODE.trigger });
			await t.pool.query("UPDATE runs SET status = 'succeeded', finished_at = NOW() WHERE id = $1", [manual]);
			await t.api.db.rerunRun(alice, manual, { version: "same", findTrigger: () => NODE.trigger });

			expect((await runRows(id)).map((row) => row.trigger_source)).toEqual(["manual", "test", "rerun"]);
		});
	});
});
