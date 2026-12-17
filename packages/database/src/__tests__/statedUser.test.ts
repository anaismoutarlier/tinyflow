import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { DatabaseClient, USER_ID_SETTING, type Lease, type StartedRun } from "../queries.js";
import { createTestDatabase, seedUser, type TestDatabase } from "../testing.js";
import { recordingPool, type RecordingPool, type SentStatement } from "./recordingPool.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const NOT_AN_ID = "not-a-uuid";
const nodeId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const NODE = { trigger: nodeId(1), next: nodeId(2), skipped: nodeId(3) };
const position = { x: 0, y: 0 };

// The database does not read edges: the tests below decide what follows a step.
const definition = {
	schemaVersion: 1,
	nodes: [
		{ id: NODE.trigger, name: "start", kind: "manualTrigger", config: {}, position },
		{ id: NODE.next, name: "done", kind: "end", config: {}, position },
		{ id: NODE.skipped, kind: "end", config: {}, position },
	],
	edges: [],
};

const noProblems = (): never[] => [];
const findTrigger = (): string => NODE.trigger;

/** The statement that says whose rows a transaction works on. The user is its only parameter. */
const STATE_USER = "SELECT set_config('tinyflow.user_id', $1, true)";

/** A setting that holds no user: never set on the connection, or set for a transaction that is over. */
const NO_USER = [null, ""];

/** What a call works on: one user with a workflow (draft at revision 1, version 1), a queued run of it, a canceled one, and a credential. */
interface Fixture {
	owner: string;
	workflowId: string;
	runId: string;
	/** The trigger step of `runId`, pending. */
	stepId: string;
	finishedRunId: string;
	/** A run that failed at its trigger step, which is `failedStepId`. */
	failedRunId: string;
	failedStepId: string;
	credentialId: string;
}

interface Method {
	name: string;
	/** A call that goes through. Returns what tells that it did. */
	call: (db: DatabaseClient, f: Fixture) => Promise<unknown>;
	went: unknown;
	/** A call the database refuses in the middle: an id that is none, a cursor that is no time, a name that is too long. */
	refused: (db: DatabaseClient, f: Fixture) => Promise<unknown>;
	/** The user the refused call states, where it is not the fixture's: a method that takes nothing but a user is refused for a user that is none. */
	refusedAs?: string;
}

const status = (result: { status: string }): string => result.status;

/** What a credential is replaced with. The database does not look into the sealed secret. */
const resealed = () => ({ allowedHosts: ["api.example.com:8443"], keyId: "another key", encryptedSecret: Buffer.from("sealed again") });

/**
 * The twenty-seven methods that take a user. Section 1 of PHASE_3_PLAN.md counts eleven single statements and six transactions;
 * `listRunLogs` of Phase 4 is one more statement, the four of credentials are three statements and one transaction, the
 * four of webhooks are one statement and three transactions, and `retryStep` is one more transaction.
 */
const METHODS: Method[] = [
	{
		name: "createWorkflow",
		call: async (db, f) => (await db.createWorkflow(f.owner, { name: "New" })).name,
		went: "New",
		refused: (db, f) => db.createWorkflow(f.owner, { name: "x".repeat(256) }),
	},
	{
		name: "listWorkflows",
		call: async (db, f) => (await db.listWorkflows(f.owner, { archived: false, limit: 10 })).workflows.length,
		went: 1,
		refused: (db, f) => db.listWorkflows(f.owner, { archived: false, limit: 10, after: { createdAt: "not a time", id: f.workflowId } }),
	},
	{
		name: "getWorkflow",
		call: async (db, f) => (await db.getWorkflow(f.owner, f.workflowId))?.id === f.workflowId,
		went: true,
		refused: (db, f) => db.getWorkflow(f.owner, NOT_AN_ID),
	},
	{
		name: "updateWorkflow",
		call: async (db, f) => (await db.updateWorkflow(f.owner, f.workflowId, { name: "Renamed" }))?.name,
		went: "Renamed",
		refused: (db, f) => db.updateWorkflow(f.owner, NOT_AN_ID, { name: "Renamed" }),
	},
	{
		name: "getDraft",
		call: async (db, f) => (await db.getDraft(f.owner, f.workflowId))?.revision,
		went: 1,
		refused: (db, f) => db.getDraft(f.owner, NOT_AN_ID),
	},
	{
		name: "saveDraft",
		call: async (db, f) => status(await db.saveDraft(f.owner, f.workflowId, { definition, revision: 1 })),
		went: "saved",
		refused: (db, f) => db.saveDraft(f.owner, NOT_AN_ID, { definition, revision: 1 }),
	},
	{
		name: "publishDraft",
		call: async (db, f) => status(await db.publishDraft(f.owner, f.workflowId, { validate: noProblems })),
		went: "published",
		refused: (db, f) => db.publishDraft(f.owner, NOT_AN_ID, { validate: noProblems }),
	},
	{
		name: "listVersions",
		call: async (db, f) => (await db.listVersions(f.owner, f.workflowId, { limit: 10 }))?.versions.length,
		went: 1,
		refused: (db, f) => db.listVersions(f.owner, NOT_AN_ID, { limit: 10 }),
	},
	{
		name: "getVersion",
		call: async (db, f) => (await db.getVersion(f.owner, f.workflowId, 1))?.version,
		went: 1,
		refused: (db, f) => db.getVersion(f.owner, NOT_AN_ID, 1),
	},
	{
		name: "startRun",
		call: async (db, f) => status(await db.startRun(f.owner, f.workflowId, { payload: { n: 2 }, idempotencyKey: "key", findTrigger })),
		went: "started",
		refused: (db, f) => db.startRun(f.owner, NOT_AN_ID, { findTrigger }),
	},
	{
		name: "createTestRun",
		call: async (db, f) => status(await db.createTestRun(f.owner, f.workflowId, { idempotencyKey: "key", validate: noProblems, findTrigger })),
		went: "started",
		refused: (db, f) => db.createTestRun(f.owner, NOT_AN_ID, { validate: noProblems, findTrigger }),
	},
	{
		name: "rerunRun",
		call: async (db, f) => status(await db.rerunRun(f.owner, f.finishedRunId, { version: "same", idempotencyKey: "key", findTrigger })),
		went: "started",
		refused: (db, f) => db.rerunRun(f.owner, NOT_AN_ID, { version: "same", findTrigger }),
	},
	{
		name: "cancelRun",
		call: async (db, f) => status(await db.cancelRun(f.owner, f.runId)),
		went: "accepted",
		refused: (db, f) => db.cancelRun(f.owner, NOT_AN_ID),
	},
	{
		name: "listRuns",
		call: async (db, f) => (await db.listRuns(f.owner, { limit: 10 })).runs.length,
		went: 3,
		refused: (db, f) => db.listRuns(f.owner, { workflowId: NOT_AN_ID, limit: 10 }),
	},
	{
		name: "getRun",
		call: async (db, f) => (await db.getRun(f.owner, f.runId))?.id === f.runId,
		went: true,
		refused: (db, f) => db.getRun(f.owner, NOT_AN_ID),
	},
	{
		name: "listSteps",
		call: async (db, f) => (await db.listSteps(f.owner, f.runId))?.length,
		went: 1,
		refused: (db, f) => db.listSteps(f.owner, NOT_AN_ID),
	},
	{
		name: "getStep",
		call: async (db, f) => (await db.getStep(f.owner, f.runId, f.stepId))?.id === f.stepId,
		went: true,
		refused: (db, f) => db.getStep(f.owner, f.runId, NOT_AN_ID),
	},
	{
		name: "listRunLogs",
		call: async (db, f) => (await db.listRunLogs(f.owner, f.runId, { limit: 10 }))?.logs.length,
		went: 0,
		refused: (db, f) => db.listRunLogs(f.owner, NOT_AN_ID, { limit: 10 }),
	},
	{
		name: "listCredentials",
		call: async (db, f) => (await db.listCredentials(f.owner)).length,
		went: 1,
		refused: (db) => db.listCredentials(NOT_AN_ID),
		refusedAs: NOT_AN_ID,
	},
	{
		name: "createCredential",
		call: async (db, f) => status(await db.createCredential(f.owner, { ...resealed(), id: nodeId(7), name: "github", kind: "apiKey" })),
		went: "created",
		refused: (db, f) => db.createCredential(f.owner, { ...resealed(), id: nodeId(7), name: "x".repeat(65), kind: "apiKey" }),
	},
	{
		name: "updateCredential",
		call: async (db, f) => (await db.updateCredential(f.owner, f.credentialId, resealed))?.allowedHosts,
		went: ["api.example.com:8443"],
		refused: (db, f) => db.updateCredential(f.owner, NOT_AN_ID, resealed),
	},
	{
		name: "setWebhookToken",
		call: async (db, f) => (await db.setWebhookToken(f.owner, f.workflowId, "b".repeat(64)))?.rotatedAt instanceof Date,
		went: true,
		refused: (db, f) => db.setWebhookToken(f.owner, NOT_AN_ID, "b".repeat(64)),
	},
	{
		name: "setWebhookSecret",
		call: async (db, f) => status(await db.setWebhookSecret(f.owner, f.workflowId, "a secret of sixteen")),
		went: "set",
		refused: (db, f) => db.setWebhookSecret(f.owner, NOT_AN_ID, "a secret of sixteen"),
	},
	{
		name: "clearWebhookSecret",
		call: async (db, f) => status(await db.clearWebhookSecret(f.owner, f.workflowId)),
		went: "cleared",
		refused: (db, f) => db.clearWebhookSecret(f.owner, NOT_AN_ID),
	},
	{
		name: "startWebhookRun",
		call: async (db, f) => status(await db.startWebhookRun(f.owner, f.workflowId, { limits: { runsPerMinute: 60, maxUnfinishedRuns: 100 }, prepare: () => ({ triggerNodeId: NODE.trigger, payload: { n: 2 } }) })),
		went: "started",
		refused: (db, f) => db.startWebhookRun(f.owner, NOT_AN_ID, { limits: { runsPerMinute: 60, maxUnfinishedRuns: 100 }, prepare: () => ({ triggerNodeId: NODE.trigger, payload: null }) }),
	},
	{
		name: "retryStep",
		call: async (db, f) => status(await db.retryStep(f.owner, f.failedRunId, f.failedStepId)),
		went: "retried",
		refused: (db, f) => db.retryStep(f.owner, NOT_AN_ID, f.failedStepId),
	},
	{
		name: "deleteCredential",
		call: async (db, f) => status(await db.deleteCredential(f.owner, f.credentialId, { credentialNamesIn: () => [] })),
		went: "deleted",
		refused: (db, f) => db.deleteCredential(f.owner, NOT_AN_ID, { credentialNamesIn: () => [] }),
	},
];

/**
 * Step 4 of Phase 3: every method of the API that takes a user runs in a
 * transaction that begins by stating that user, in the setting the policies
 * of row-level security read. The worker's methods state none.
 *
 * The methods run against a real database, as the roles the services connect
 * as, through a pool that records what is sent (recordingPool.ts). What a
 * method returns is the business of the other test files; here it is only
 * looked at to know that the call went the whole way.
 */
describe.skipIf(!url)("DatabaseClient stating its user", () => {
	let t: TestDatabase;
	let api: RecordingPool;
	let worker: RecordingPool;
	let apiDb: DatabaseClient;
	let workerDb: DatabaseClient;

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		api = recordingPool(t.api.pool);
		worker = recordingPool(t.worker.pool);
		apiDb = new DatabaseClient(api.pool);
		workerDb = new DatabaseClient(worker.pool);
	});

	afterAll(async () => {
		await t?.destroy();
	});

	beforeEach(async () => {
		await t.pool.query("TRUNCATE workflows CASCADE");
		await t.pool.query("DELETE FROM credentials");
	});

	function runOf(result: { status: string; run?: StartedRun }): string {
		if (result.status !== "started" || !result.run) throw new Error(`Expected a run to be started, got ${result.status}`);
		return result.run.id;
	}

	/** Built through the API's own methods on the pool that is not recorded, then the record is emptied. */
	async function fixture(): Promise<Fixture> {
		const owner = await seedUser(t.pool);
		const { id: workflowId } = await t.api.db.createWorkflow(owner, { name: "Invoices", definition });
		await t.api.db.publishDraft(owner, workflowId, { validate: noProblems });

		const finishedRunId = runOf(await t.api.db.startRun(owner, workflowId, { payload: { n: 0 }, findTrigger }));
		// Nobody holds its job, so the cancel ends it at once.
		await t.api.db.cancelRun(owner, finishedRunId);

		const runId = runOf(await t.api.db.startRun(owner, workflowId, { payload: { n: 1 }, findTrigger }));
		const step = await t.pool.query<{ id: string }>("SELECT id FROM step_executions WHERE run_id = $1", [runId]);

		// A run that failed at its trigger step, as the owner of the tables writes it: a step a retry can take.
		const failedRunId = runOf(await t.api.db.startRun(owner, workflowId, { payload: { n: 2 }, findTrigger }));
		await t.pool.query("DELETE FROM jobs WHERE step_execution_id IN (SELECT id FROM step_executions WHERE run_id = $1)", [failedRunId]);
		await t.pool.query("UPDATE step_executions SET status = 'failed_terminal' WHERE run_id = $1", [failedRunId]);
		await t.pool.query("UPDATE runs SET status = 'failed', started_at = NOW(), finished_at = NOW() WHERE id = $1", [failedRunId]);
		const failedStep = await t.pool.query<{ id: string }>("SELECT id FROM step_executions WHERE run_id = $1", [failedRunId]);

		const credentialId = randomUUID();
		await t.api.db.createCredential(owner, { id: credentialId, name: "stripe_live", kind: "apiKey", allowedHosts: ["api.example.com"], keyId: "a key", encryptedSecret: Buffer.from("sealed") });
		// A webhook, so that a secret can be set on it; its hash is the user's id written out, which nobody else has.
		await t.api.db.setWebhookToken(owner, workflowId, owner.replace(/-/g, "").padEnd(64, "0"));

		api.clear();
		worker.clear();
		return { owner, workflowId, runId, stepId: step.rows[0].id, finishedRunId, failedRunId, failedStepId: failedStep.rows[0].id, credentialId };
	}

	/**
	 * What every call of the twenty-two must look like on the wire: one
	 * connection taken, `BEGIN`, the user, the method's own statements, the end
	 * of the transaction, and the connection given back without a user on it.
	 * Returns the method's own statements.
	 */
	async function expectOneTransactionOf(user: string, end: "COMMIT" | "ROLLBACK"): Promise<SentStatement[]> {
		await api.settled();
		const { sent, returned } = api;

		expect(sent.slice(0, 2).map((statement) => statement.text)).toEqual(["BEGIN", STATE_USER]);
		expect(sent[1].params).toEqual([user]);
		expect(sent[sent.length - 1].text).toBe(end);

		const own = sent.slice(2, -1);
		expect(own.length).toBeGreaterThan(0);
		for (const statement of own) {
			expect(statement.text).not.toMatch(/^\s*(BEGIN|START|COMMIT|END|ROLLBACK|ABORT|SET|RESET)\b|set_config/i);
		}

		// The server's own word for it: no user before the transaction says one, and that user for the first statement after.
		expect(NO_USER).toContain(sent[0].user);
		expect(NO_USER).toContain(sent[1].user);
		expect(own[0].user).toBe(user);

		expect(new Set(sent.map((statement) => statement.connection)).size).toBe(1);
		expect(returned).toHaveLength(1);
		expect(returned[0].connection).toBe(sent[0].connection);
		expect(NO_USER).toContain(returned[0].user);

		return own;
	}

	describe("the name of the setting", () => {
		it("is tinyflow.user_id", () => {
			expect(USER_ID_SETTING).toBe("tinyflow.user_id");
		});
	});

	describe("the methods that take a user", () => {
		it("are the twenty-seven of the table above, and the two private ones they go through", () => {
			// A method that takes a user has `ownerId` as its first parameter. One that
			// is added and not listed here is not tested below.
			const prototype = DatabaseClient.prototype as unknown as Record<string, unknown>;
			const takeUser = Object.getOwnPropertyNames(prototype).filter((name) => /^(async\s+)?\w+\(\s*ownerId\b/.test(String(prototype[name])));

			expect(METHODS).toHaveLength(27);
			expect(takeUser.sort()).toEqual([...METHODS.map((method) => method.name), "asUser", "readSteps"].sort());
		});

		describe.each(METHODS)("$name", ({ call, went, refused, refusedAs }) => {
			it("states the user after BEGIN and before anything else, on one connection, and leaves no user behind", async () => {
				const f = await fixture();

				expect(await call(apiDb, f)).toEqual(went);

				const own = await expectOneTransactionOf(f.owner, "COMMIT");
				// The user holds for every statement of the method, and up to the commit.
				for (const statement of [...own, api.sent[api.sent.length - 1]]) {
					expect(statement.user, statement.text).toBe(f.owner);
				}
			});

			it("leaves no user behind when the database refuses a statement", async () => {
				const f = await fixture();

				await expect(refused(apiDb, f)).rejects.toMatchObject({ code: expect.stringMatching(/^(22|23)/) });

				await expectOneTransactionOf(refusedAs ?? f.owner, "ROLLBACK");
				expect(api.sent.some((statement) => statement.text === "COMMIT")).toBe(false);
			});
		});

		it("leave no user behind when a function they were handed throws", async () => {
			const f = await fixture();
			const broken = new Error("the validator broke");

			await expect(
				apiDb.publishDraft(f.owner, f.workflowId, {
					validate: () => {
						throw broken;
					},
				}),
			).rejects.toBe(broken);

			await expectOneTransactionOf(f.owner, "ROLLBACK");
			expect(await t.api.db.listVersions(f.owner, f.workflowId, { limit: 10 })).toMatchObject({ versions: [{ version: 1 }] });
		});

		it("ask the database nothing when a list is refused for its limit", async () => {
			const f = await fixture();

			await expect(apiDb.listWorkflows(f.owner, { archived: false, limit: 0 })).rejects.toThrow(RangeError);
			await expect(apiDb.listVersions(f.owner, f.workflowId, { limit: 0 })).rejects.toThrow(RangeError);
			await expect(apiDb.listRuns(f.owner, { limit: 0 })).rejects.toThrow(RangeError);
			await expect(apiDb.listRunLogs(f.owner, f.runId, { limit: 0 })).rejects.toThrow(RangeError);

			await api.settled();
			expect(api.sent).toEqual([]);
			expect(api.returned).toEqual([]);
		});

		it("state the user of each call when two users call at the same time", async () => {
			const alice = await fixture();
			const bob = await fixture();
			api.clear();

			await Promise.all([
				apiDb.getWorkflow(alice.owner, alice.workflowId),
				apiDb.cancelRun(bob.owner, bob.runId),
				apiDb.listRuns(alice.owner, { limit: 10 }),
				apiDb.getDraft(bob.owner, bob.workflowId),
			]);
			await api.settled();

			// Four calls in progress at once: four connections, each with one transaction of one user.
			const connections = [...new Set(api.sent.map((statement) => statement.connection))];
			expect(connections).toHaveLength(4);

			const users: string[] = [];
			for (const connection of connections) {
				const sent = api.sent.filter((statement) => statement.connection === connection);
				expect(sent.slice(0, 2).map((statement) => statement.text)).toEqual(["BEGIN", STATE_USER]);
				expect(sent[sent.length - 1].text).toBe("COMMIT");

				const user = sent[1].params[0] as string;
				users.push(user);
				for (const statement of sent.slice(2)) {
					expect(statement.user, statement.text).toBe(user);
				}
			}
			expect(users.sort()).toEqual([alice.owner, alice.owner, bob.owner, bob.owner].sort());

			expect(api.returned).toHaveLength(4);
			for (const connection of api.returned) {
				expect(NO_USER).toContain(connection.user);
			}
		});
	});

	describe("the worker's methods", () => {
		/** Claims the one job there is and starts an attempt on it. */
		async function begin(): Promise<Lease & { attemptNo: number }> {
			const job = await workerDb.claimJob("w1", 30);
			if (!job) throw new Error("Expected a job to claim");
			const lease: Lease = { jobId: job.id, workerId: "w1", leaseToken: job.lease_token, stepExecutionId: job.step_execution_id };

			const attempt = await workerDb.beginAttempt(lease);
			if (!attempt) throw new Error("Expected the attempt to start");
			return { ...lease, attemptNo: attempt.attemptNo };
		}

		async function expectNoUserStated(): Promise<void> {
			await worker.settled();

			expect(worker.sent.length).toBeGreaterThan(0);
			for (const statement of worker.sent) {
				expect(statement.text).not.toMatch(/set_config|tinyflow\.user_id/);
				expect(NO_USER, statement.text).toContain(statement.user);
			}
			for (const connection of worker.returned) {
				expect(NO_USER).toContain(connection.user);
			}
		}

		it("state no user: claiming a job, beginning an attempt, loading the step, completing it", async () => {
			const f = await fixture();

			const held = await begin();
			const context = await workerDb.loadStepContext(held.stepExecutionId);
			await workerDb.completeStep({ ...held, output: { ok: true }, next: [{ nodeId: NODE.next, input: { ok: true } }], skippedNodeIds: [NODE.skipped] });

			expect(context.runId).toBe(f.runId);
			expect((await t.api.db.listSteps(f.owner, f.runId))?.map((step) => step.status).sort()).toEqual(["pending", "skipped", "succeeded"]);
			await expectNoUserStated();
			// Every statement of the four methods is in the record: the two transactions among them.
			expect(worker.sent.filter((statement) => statement.text === "BEGIN")).toHaveLength(2);
			expect(worker.sent.filter((statement) => statement.text === "COMMIT")).toHaveLength(2);
		});

		it("state no user: failing a step", async () => {
			const f = await fixture();

			const held = await begin();
			await workerDb.failStep({ ...held, error: "boom", errorCode: "NODE_FAILED", errorCategory: "unknown" });

			expect((await t.api.db.getRun(f.owner, f.runId))?.status).toBe("failed");
			await expectNoUserStated();
		});

		it("state no user: renewing a lease", async () => {
			await fixture();

			const held = await begin();
			expect(await workerDb.renewLease(held, 30)).toEqual({ cancelRequested: false });

			await expectNoUserStated();
			// One statement, outside of a transaction: the two of `begin` are the only ones.
			expect(worker.sent.filter((statement) => statement.text === "BEGIN")).toHaveLength(1);
			expect(worker.sent[worker.sent.length - 1].text).toMatch(/UPDATE jobs/);
		});

		it("state no user: parking a step that waits, and finishing it when its time has come", async () => {
			const f = await fixture();

			const held = await begin();
			expect(await workerDb.parkStep({ ...held, output: { ok: true }, delayMs: 0 })).toMatchObject({ status: "waiting" });
			const woken = await begin();
			await workerDb.completeStep({ ...woken, output: { ok: true }, next: [], skippedNodeIds: [] });

			expect((await t.api.db.getRun(f.owner, f.runId))?.status).toBe("succeeded");
			await expectNoUserStated();
		});

		it("state no user: writing the records of a step's log", async () => {
			const f = await fixture();

			const held = await begin();
			await workerDb.appendStepLogs(held.stepExecutionId, held.attemptNo, [
				{ source: "node", level: "info", message: "order received", data: { order: 7 }, ageMs: 5 },
				{ source: "worker", level: "warn", message: "Step failed; it will be retried", ageMs: 0 },
			]);

			expect((await t.api.db.listRunLogs(f.owner, f.runId, { limit: 10 }))?.logs.map((log) => log.message)).toEqual(["order received", "Step failed; it will be retried"]);
			await expectNoUserStated();
			// One statement, outside of a transaction: the two of `begin` are the only ones.
			expect(worker.sent.filter((statement) => statement.text === "BEGIN")).toHaveLength(1);
			expect(worker.sent[worker.sent.length - 1].text).toMatch(/INSERT INTO step_logs/);
		});

		it("state no user when the write is refused", async () => {
			await fixture();

			const held = await begin();
			await expect(workerDb.completeStep({ ...held, leaseToken: held.leaseToken + 1, output: null, next: [], skippedNodeIds: [] })).rejects.toThrow(/no longer held/);

			await expectNoUserStated();
			expect(worker.sent[worker.sent.length - 1].text).toBe("ROLLBACK");
		});
	});
});
