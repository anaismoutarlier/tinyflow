import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { PageCursor, WorkflowListEntry } from "../queries.js";
import { createTestDatabase, seedUser, type TestDatabase } from "../testing.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead";
const NODE = { trigger: "00000000-0000-4000-8000-000000000001", end: "00000000-0000-4000-8000-000000000002" };

const emptyDraft = (workflowId: string) => ({ schemaVersion: 1, id: workflowId, version: 0, nodes: [], edges: [] });

/** A definition with content; `id` and `version` are whatever the caller claims they are. */
const graph = (id: string = UNKNOWN_ID, version = 0) => ({
	schemaVersion: 1,
	id,
	version,
	nodes: [
		{ id: NODE.trigger, kind: "manualTrigger", config: {}, position: { x: 0, y: 0 } },
		{ id: NODE.end, kind: "end", config: { output: { list: [1, "two", null] } }, position: { x: 200, y: 0 } },
	],
	edges: [{ id: "00000000-0000-4000-8000-000000000501", from: { nodeId: NODE.trigger, port: "default" }, to: { nodeId: NODE.end, port: "default" } }],
});

describe.skipIf(!url)("DatabaseClient workflows and drafts", () => {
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

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await t.pool.query(sql, params)).rows[0] as T;
	const draftRow = (workflowId: string) =>
		one<{ definition_json: unknown; revision: number; updated_at: Date | null }>("SELECT * FROM workflow_drafts WHERE workflow_id = $1", [workflowId]);
	const workflowRow = (workflowId: string) =>
		one<{ name: string; owner_id: string; updated_at: Date | null; archived_at: Date | null } | undefined>("SELECT * FROM workflows WHERE id = $1", [workflowId]);
	const workflowCount = async () => (await one<{ n: number }>("SELECT count(*)::int AS n FROM workflows")).n;
	const publish = async (workflowId: string, version: number) =>
		(
			await one<{ id: string }>("INSERT INTO workflow_versions (workflow_id, owner_id, version, definition_json) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), $2, '{}'::jsonb) RETURNING id", [
				workflowId,
				version,
			])
		).id;

	describe("createWorkflow", () => {
		it("creates the workflow with an empty draft at revision 1", async () => {
			const workflow = await t.api.db.createWorkflow(alice, { name: "Invoices" });

			expect(workflow).toEqual({
				id: expect.stringMatching(UUID),
				name: "Invoices",
				createdAt: expect.any(Date),
				updatedAt: expect.any(Date),
				archivedAt: null,
				latestVersion: null,
				draftRevision: 1,
				active: true,
				webhook: null,
			});
			expect((await workflowRow(workflow.id))?.owner_id).toBe(alice);

			const draft = await draftRow(workflow.id);
			expect(draft.definition_json).toEqual(emptyDraft(workflow.id));
			expect(draft.revision).toBe(1);
			expect(draft.updated_at).toBeInstanceOf(Date);
		});

		it("stores a given definition under the new workflow's id, as version 0", async () => {
			const given = graph(UNKNOWN_ID, 7);

			const workflow = await t.api.db.createWorkflow(alice, { name: "Copy of invoices", definition: given });

			expect(workflow.id).not.toBe(UNKNOWN_ID);
			expect((await draftRow(workflow.id)).definition_json).toEqual({ ...given, id: workflow.id, version: 0 });
		});

		it("allows two workflows with the same name", async () => {
			const first = await t.api.db.createWorkflow(alice, { name: "Invoices" });
			const second = await t.api.db.createWorkflow(alice, { name: "Invoices" });

			expect(second.id).not.toBe(first.id);
			expect(await workflowCount()).toBe(2);
		});

		it("creates nothing for an owner that does not exist", async () => {
			await expect(t.api.db.createWorkflow(UNKNOWN_ID, { name: "Orphan" })).rejects.toThrow();

			expect(await workflowCount()).toBe(0);
		});
	});

	describe("getWorkflow", () => {
		it("returns the workflow to its owner", async () => {
			const created = await t.api.db.createWorkflow(alice, { name: "Invoices" });

			expect(await t.api.db.getWorkflow(alice, created.id)).toEqual(created);
		});

		it("returns null for another user's workflow and for one that does not exist", async () => {
			const created = await t.api.db.createWorkflow(alice, { name: "Invoices" });

			expect(await t.api.db.getWorkflow(bob, created.id)).toBeNull();
			expect(await t.api.db.getWorkflow(alice, UNKNOWN_ID)).toBeNull();
		});

		it("reports the latest published version and the draft revision", async () => {
			const { id } = await t.api.db.createWorkflow(alice, { name: "Invoices" });
			await publish(id, 1);
			await publish(id, 2);
			await t.api.db.saveDraft(alice, id, { definition: graph(id), revision: 1 });

			expect(await t.api.db.getWorkflow(alice, id)).toMatchObject({ latestVersion: 2, draftRevision: 2 });
		});

		it("dates a workflow that has no updated_at from its creation", async () => {
			const { id, createdAt } = await t.api.db.createWorkflow(alice, { name: "From Phase 1" });
			await t.pool.query("UPDATE workflows SET updated_at = NULL WHERE id = $1", [id]);

			expect((await t.api.db.getWorkflow(alice, id))?.updatedAt).toEqual(createdAt);
		});
	});

	describe("updateWorkflow", () => {
		const LONG_AGO = new Date("2020-01-01T00:00:00Z");

		async function oldWorkflow(name = "Invoices"): Promise<string> {
			const { id } = await t.api.db.createWorkflow(alice, { name });
			await t.pool.query("UPDATE workflows SET updated_at = $2 WHERE id = $1", [id, LONG_AGO]);
			return id;
		}

		it("renames the workflow and sets updated_at", async () => {
			const id = await oldWorkflow();

			const updated = await t.api.db.updateWorkflow(alice, id, { name: "Receipts" });

			expect(updated).toMatchObject({ id, name: "Receipts", archivedAt: null, draftRevision: 1, latestVersion: null });
			expect(updated?.updatedAt.getTime()).toBeGreaterThan(LONG_AGO.getTime());
			expect(await t.api.db.getWorkflow(alice, id)).toEqual(updated);
		});

		it("archives, keeps the first archive time when archived again, and restores", async () => {
			const id = await oldWorkflow();

			const archived = await t.api.db.updateWorkflow(alice, id, { archived: true });
			expect(archived?.archivedAt).toBeInstanceOf(Date);
			expect(archived?.name).toBe("Invoices");
			expect(archived?.updatedAt.getTime()).toBeGreaterThan(LONG_AGO.getTime());

			await t.pool.query("UPDATE workflows SET archived_at = $2 WHERE id = $1", [id, LONG_AGO]);
			const again = await t.api.db.updateWorkflow(alice, id, { archived: true });
			expect(again?.archivedAt).toEqual(LONG_AGO);

			const restored = await t.api.db.updateWorkflow(alice, id, { archived: false });
			expect(restored?.archivedAt).toBeNull();
			expect((await workflowRow(id))?.archived_at).toBeNull();
		});

		it("leaves the archive state alone when only the name is given, and renames an archived workflow", async () => {
			const id = await oldWorkflow();
			const archived = await t.api.db.updateWorkflow(alice, id, { archived: true });

			const renamed = await t.api.db.updateWorkflow(alice, id, { name: "Old invoices" });

			expect(renamed).toMatchObject({ name: "Old invoices", archivedAt: archived?.archivedAt });
		});

		it("applies a name and an archive state together", async () => {
			const id = await oldWorkflow();

			const updated = await t.api.db.updateWorkflow(alice, id, { name: "Old invoices", archived: true });

			expect(updated?.name).toBe("Old invoices");
			expect(updated?.archivedAt).toBeInstanceOf(Date);
		});

		it("reports the published version and the draft revision", async () => {
			const id = await oldWorkflow();
			await publish(id, 1);
			await t.api.db.saveDraft(alice, id, { definition: graph(id), revision: 1 });

			expect(await t.api.db.updateWorkflow(alice, id, { name: "Receipts" })).toMatchObject({ latestVersion: 1, draftRevision: 2 });
		});

		it("returns null and changes nothing for another user's workflow or one that does not exist", async () => {
			const id = await oldWorkflow();

			expect(await t.api.db.updateWorkflow(bob, id, { name: "Mine now", archived: true })).toBeNull();
			expect(await t.api.db.updateWorkflow(alice, UNKNOWN_ID, { name: "Nothing" })).toBeNull();

			expect(await workflowRow(id)).toMatchObject({ name: "Invoices", owner_id: alice, archived_at: null, updated_at: LONG_AGO });
		});
	});

	describe("getDraft", () => {
		it("returns the definition, the revision and the time of the last save", async () => {
			const { id } = await t.api.db.createWorkflow(alice, { name: "Invoices", definition: graph() });

			expect(await t.api.db.getDraft(alice, id)).toEqual({ definition: graph(id), revision: 1, updatedAt: expect.any(Date) });
		});

		it("returns null for another user's workflow and for one that does not exist", async () => {
			const { id } = await t.api.db.createWorkflow(alice, { name: "Invoices" });

			expect(await t.api.db.getDraft(bob, id)).toBeNull();
			expect(await t.api.db.getDraft(alice, UNKNOWN_ID)).toBeNull();
		});

		it("still returns the draft of an archived workflow", async () => {
			const { id } = await t.api.db.createWorkflow(alice, { name: "Invoices" });
			await t.api.db.updateWorkflow(alice, id, { archived: true });

			expect(await t.api.db.getDraft(alice, id)).toMatchObject({ definition: emptyDraft(id), revision: 1 });
		});

		it("dates a draft that has no updated_at from the creation of its workflow", async () => {
			const { id, createdAt } = await t.api.db.createWorkflow(alice, { name: "From Phase 1" });
			await t.pool.query("UPDATE workflow_drafts SET updated_at = NULL WHERE workflow_id = $1", [id]);

			expect((await t.api.db.getDraft(alice, id))?.updatedAt).toEqual(createdAt);
		});
	});

	describe("saveDraft", () => {
		const LONG_AGO = new Date("2020-01-01T00:00:00Z");

		/** A workflow whose draft and metadata were last touched long ago. */
		async function workflowWithOldDraft(): Promise<string> {
			const { id } = await t.api.db.createWorkflow(alice, { name: "Invoices" });
			await t.pool.query("UPDATE workflow_drafts SET updated_at = $2 WHERE workflow_id = $1", [id, LONG_AGO]);
			await t.pool.query("UPDATE workflows SET updated_at = $2 WHERE id = $1", [id, LONG_AGO]);
			return id;
		}

		it("replaces the definition, increments the revision and sets updated_at", async () => {
			const id = await workflowWithOldDraft();

			const result = await t.api.db.saveDraft(alice, id, { definition: graph(id), revision: 1 });

			expect(result).toEqual({ status: "saved", revision: 2, updatedAt: expect.any(Date) });
			const draft = await draftRow(id);
			expect(draft.definition_json).toEqual(graph(id));
			expect(draft.revision).toBe(2);
			expect(draft.updated_at?.getTime()).toBeGreaterThan(LONG_AGO.getTime());
			expect(await t.api.db.getDraft(alice, id)).toEqual({ definition: graph(id), revision: 2, updatedAt: draft.updated_at });
		});

		it("leaves the workflow's own updated_at alone", async () => {
			const id = await workflowWithOldDraft();

			await t.api.db.saveDraft(alice, id, { definition: graph(id), revision: 1 });

			expect((await workflowRow(id))?.updated_at).toEqual(LONG_AGO);
		});

		it("accepts one save after another, each based on the revision before", async () => {
			const id = await workflowWithOldDraft();

			for (const revision of [1, 2, 3]) {
				expect(await t.api.db.saveDraft(alice, id, { definition: graph(id), revision })).toMatchObject({ status: "saved", revision: revision + 1 });
			}
		});

		it("stores the workflow's id and version 0, whatever the definition says", async () => {
			const id = await workflowWithOldDraft();

			await t.api.db.saveDraft(alice, id, { definition: graph(UNKNOWN_ID, 12), revision: 1 });

			expect((await draftRow(id)).definition_json).toEqual(graph(id, 0));
		});

		it.each([
			["older than the draft", 1],
			["newer than the draft", 9],
		])("refuses a revision that is %s and names the current one", async (_label, revision) => {
			const id = await workflowWithOldDraft();
			await t.api.db.saveDraft(alice, id, { definition: emptyDraft(id), revision: 1 });

			const result = await t.api.db.saveDraft(alice, id, { definition: graph(id), revision });

			expect(result).toEqual({ status: "conflict", currentRevision: 2 });
			expect(await draftRow(id)).toMatchObject({ definition_json: emptyDraft(id), revision: 2 });
		});

		it("refuses to save into an archived workflow, whatever the revision", async () => {
			const id = await workflowWithOldDraft();
			await t.api.db.updateWorkflow(alice, id, { archived: true });

			expect(await t.api.db.saveDraft(alice, id, { definition: graph(id), revision: 1 })).toEqual({ status: "archived" });
			expect(await t.api.db.saveDraft(alice, id, { definition: graph(id), revision: 5 })).toEqual({ status: "archived" });

			expect(await draftRow(id)).toMatchObject({ definition_json: emptyDraft(id), revision: 1, updated_at: LONG_AGO });
		});

		it("saves again once the workflow is restored", async () => {
			const id = await workflowWithOldDraft();
			await t.api.db.updateWorkflow(alice, id, { archived: true });
			await t.api.db.updateWorkflow(alice, id, { archived: false });

			expect(await t.api.db.saveDraft(alice, id, { definition: graph(id), revision: 1 })).toMatchObject({ status: "saved", revision: 2 });
		});

		it("answers not_found for another user's workflow and for one that does not exist, and saves nothing", async () => {
			const id = await workflowWithOldDraft();

			expect(await t.api.db.saveDraft(bob, id, { definition: graph(id), revision: 1 })).toEqual({ status: "not_found" });
			expect(await t.api.db.saveDraft(alice, UNKNOWN_ID, { definition: graph(UNKNOWN_ID), revision: 1 })).toEqual({ status: "not_found" });

			expect(await draftRow(id)).toMatchObject({ definition_json: emptyDraft(id), revision: 1, updated_at: LONG_AGO });
		});

		it("lets exactly one of several saves of the same revision win", async () => {
			// Repeated, because a single round can pass by luck when the saves do not overlap.
			for (let round = 0; round < 10; round++) {
				const { id } = await t.api.db.createWorkflow(alice, { name: `Race ${round}` });
				const contenders = [0, 1, 2, 3, 4, 5].map((n) => ({ ...graph(id), nodes: [{ id: NODE.trigger, kind: "log", config: { message: `save ${n}` }, position: { x: n, y: 0 } }] }));

				const results = await Promise.all(contenders.map((definition) => t.api.db.saveDraft(alice, id, { definition, revision: 1 })));

				expect(results.filter((result) => result.status === "saved")).toEqual([{ status: "saved", revision: 2, updatedAt: expect.any(Date) }]);
				expect(results.filter((result) => result.status === "conflict")).toEqual(Array(5).fill({ status: "conflict", currentRevision: 2 }));

				const winner = contenders[results.findIndex((result) => result.status === "saved")];
				expect(await draftRow(id)).toMatchObject({ definition_json: winner, revision: 2 });
			}
		});

		it("reports archived, not a save, when the workflow is archived while the save waits", async () => {
			const id = await workflowWithOldDraft();

			// An archive that has not committed yet holds the workflow row.
			const archiving = await t.pool.connect();
			let save: Promise<unknown>;
			try {
				await archiving.query("BEGIN");
				await archiving.query("UPDATE workflows SET archived_at = NOW() WHERE id = $1", [id]);

				save = t.api.db.saveDraft(alice, id, { definition: graph(id), revision: 1 });
				// The save must be waiting for the archive, not have slipped past it.
				const settled = await Promise.race([save.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), 300))]);
				expect(settled).toBe(false);

				await archiving.query("COMMIT");
			} finally {
				// Only does something when an assertion above failed before the commit.
				await archiving.query("ROLLBACK").catch(() => undefined);
				archiving.release();
			}

			expect(await save).toEqual({ status: "archived" });
			expect(await draftRow(id)).toMatchObject({ definition_json: emptyDraft(id), revision: 1 });
		});
	});

	describe("listWorkflows", () => {
		/** Inserts a workflow and its draft with a creation time the test chooses. */
		async function insertWorkflow(owner: string, name: string, createdAt: string, archived = false): Promise<string> {
			const { id } = await one<{ id: string }>(
				"INSERT INTO workflows (owner_id, name, created_at, archived_at) VALUES ($1, $2, $3::timestamptz, CASE WHEN $4 THEN NOW() END) RETURNING id",
				[owner, name, createdAt, archived],
			);
			await t.pool.query("INSERT INTO workflow_drafts (workflow_id, owner_id, definition_json) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), $2::jsonb)", [id, JSON.stringify(emptyDraft(id))]);
			return id;
		}

		const names = (workflows: WorkflowListEntry[]) => workflows.map((workflow) => workflow.name);

		/** Reads the whole list page by page and returns the names per page. */
		async function pages(owner: string, limit: number, archived = false): Promise<string[][]> {
			const result: string[][] = [];
			let after: PageCursor | undefined;
			do {
				const page = await t.api.db.listWorkflows(owner, { archived, limit, after });
				result.push(names(page.workflows));
				after = page.next ?? undefined;
			} while (after);
			return result;
		}

		it("returns an empty page to a user without workflows", async () => {
			expect(await t.api.db.listWorkflows(alice, { archived: false, limit: 50 })).toEqual({ workflows: [], next: null });
		});

		it("lists the owner's workflows, newest first, and nobody else's", async () => {
			await insertWorkflow(alice, "oldest", "2026-01-01T10:00:00Z");
			await insertWorkflow(bob, "bob's", "2026-01-02T10:00:00Z");
			await insertWorkflow(alice, "newest", "2026-01-03T10:00:00Z");
			await insertWorkflow(alice, "middle", "2026-01-02T10:00:00Z");

			const page = await t.api.db.listWorkflows(alice, { archived: false, limit: 50 });

			expect(names(page.workflows)).toEqual(["newest", "middle", "oldest"]);
			expect(page.next).toBeNull();
			expect(names((await t.api.db.listWorkflows(bob, { archived: false, limit: 50 })).workflows)).toEqual(["bob's"]);
		});

		it("describes a workflow that was never published and never ran", async () => {
			const id = await insertWorkflow(alice, "fresh", "2026-01-01T10:00:00Z");

			const { workflows } = await t.api.db.listWorkflows(alice, { archived: false, limit: 50 });

			expect(workflows).toEqual([
				{
					id,
					name: "fresh",
					createdAt: new Date("2026-01-01T10:00:00Z"),
					archivedAt: null,
					latestVersion: null,
					draftUpdatedAt: expect.any(Date),
					active: true,
					lastRun: null,
				},
			]);
		});

		it("reports the latest published version and the time of the last draft save", async () => {
			const id = await insertWorkflow(alice, "published", "2026-01-01T10:00:00Z");
			await publish(id, 1);
			await publish(id, 2);
			await publish(id, 3);
			const saved = await t.api.db.saveDraft(alice, id, { definition: graph(id), revision: 1 });
			if (saved.status !== "saved") throw new Error("Expected the save to succeed");

			const { workflows } = await t.api.db.listWorkflows(alice, { archived: false, limit: 50 });

			expect(workflows[0]).toMatchObject({ latestVersion: 3, draftUpdatedAt: saved.updatedAt });
		});

		it("reports the run created last, with its mode, and counts test runs", async () => {
			const id = await insertWorkflow(alice, "ran", "2026-01-01T10:00:00Z");
			const other = await insertWorkflow(alice, "ran too", "2026-01-02T10:00:00Z");
			const never = await insertWorkflow(alice, "never ran", "2026-01-03T10:00:00Z");
			const version = await publish(id, 1);
			const otherVersion = await publish(other, 1);
			const snapshot = (await one<{ id: string }>("INSERT INTO draft_snapshots (workflow_id, owner_id, definition_json) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), '{}'::jsonb) RETURNING id", [id])).id;
			const run = async (workflowId: string, reference: { version?: string; snapshot?: string }, status: string, createdAt: string) =>
				(
					await one<{ id: string }>(
						"INSERT INTO runs (workflow_id, owner_id, workflow_version_id, draft_snapshot_id, status, created_at) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), $2, $3, $4, $5::timestamptz) RETURNING id",
						[workflowId, reference.version ?? null, reference.snapshot ?? null, status, createdAt],
					)
				).id;

			await run(id, { version }, "succeeded", "2026-02-01T10:00:00Z");
			const testRun = await run(id, { snapshot }, "failed", "2026-02-03T10:00:00Z");
			await run(id, { version }, "canceled", "2026-02-02T10:00:00Z");
			const publishedRun = await run(other, { version: otherVersion }, "running", "2026-02-01T10:00:00Z");

			const { workflows } = await t.api.db.listWorkflows(alice, { archived: false, limit: 50 });

			expect(workflows.map((workflow) => [workflow.id, workflow.lastRun])).toEqual([
				[never, null],
				[other, { id: publishedRun, status: "running", mode: "published", createdAt: new Date("2026-02-01T10:00:00Z") }],
				[id, { id: testRun, status: "failed", mode: "test", createdAt: new Date("2026-02-03T10:00:00Z") }],
			]);
		});

		it("lists either the active workflows or the archived ones", async () => {
			await insertWorkflow(alice, "active 1", "2026-01-01T10:00:00Z");
			await insertWorkflow(alice, "archived 1", "2026-01-02T10:00:00Z", true);
			await insertWorkflow(alice, "active 2", "2026-01-03T10:00:00Z");
			await insertWorkflow(alice, "archived 2", "2026-01-04T10:00:00Z", true);

			const active = await t.api.db.listWorkflows(alice, { archived: false, limit: 50 });
			const archived = await t.api.db.listWorkflows(alice, { archived: true, limit: 50 });

			expect(names(active.workflows)).toEqual(["active 2", "active 1"]);
			expect(active.workflows.every((workflow) => workflow.archivedAt === null)).toBe(true);
			expect(names(archived.workflows)).toEqual(["archived 2", "archived 1"]);
			expect(archived.workflows.every((workflow) => workflow.archivedAt instanceof Date)).toBe(true);
		});

		it("pages through the list without repeating or skipping a workflow", async () => {
			for (let n = 1; n <= 7; n++) {
				await insertWorkflow(alice, `w${n}`, `2026-01-0${n}T10:00:00Z`);
			}
			await insertWorkflow(bob, "bob's", "2026-01-04T12:00:00Z");
			await insertWorkflow(alice, "archived", "2026-01-04T12:00:00Z", true);

			expect(await pages(alice, 3)).toEqual([["w7", "w6", "w5"], ["w4", "w3", "w2"], ["w1"]]);
		});

		it("has no next page when the last page is exactly full", async () => {
			for (let n = 1; n <= 4; n++) {
				await insertWorkflow(alice, `w${n}`, `2026-01-0${n}T10:00:00Z`);
			}

			expect(await pages(alice, 2)).toEqual([
				["w4", "w3"],
				["w2", "w1"],
			]);
			expect(await pages(alice, 4)).toEqual([["w4", "w3", "w2", "w1"]]);
		});

		it("pages correctly through workflows created within the same millisecond", async () => {
			// Six digits of fraction: a cursor built from a JavaScript Date would see these as one instant.
			for (let n = 1; n <= 5; n++) {
				await insertWorkflow(alice, `w${n}`, `2026-01-01T10:00:00.12345${n}Z`);
			}

			expect(await pages(alice, 1)).toEqual([["w5"], ["w4"], ["w3"], ["w2"], ["w1"]]);
			expect(await pages(alice, 2)).toEqual([["w5", "w4"], ["w3", "w2"], ["w1"]]);
		});

		it("orders workflows with the same creation time by id and pages through them", async () => {
			const ids: string[] = [];
			for (let n = 1; n <= 5; n++) {
				ids.push(await insertWorkflow(alice, `w${n}`, "2026-01-01T10:00:00Z"));
			}
			// Compared the way PostgreSQL compares UUIDs, which for the canonical lowercase text form is the string order.
			const expected = [...ids].sort().reverse();

			const listed: string[] = [];
			let after: PageCursor | undefined;
			do {
				const page = await t.api.db.listWorkflows(alice, { archived: false, limit: 2, after });
				listed.push(...page.workflows.map((workflow) => workflow.id));
				after = page.next ?? undefined;
			} while (after);

			expect(listed).toEqual(expected);
		});

		it("continues where the page ended when workflows are created in the meantime", async () => {
			for (let n = 1; n <= 4; n++) {
				await insertWorkflow(alice, `w${n}`, `2026-01-0${n}T10:00:00Z`);
			}
			const first = await t.api.db.listWorkflows(alice, { archived: false, limit: 2 });
			expect(names(first.workflows)).toEqual(["w4", "w3"]);

			await t.api.db.createWorkflow(alice, { name: "created while paging" });
			await insertWorkflow(alice, "backdated between w2 and w1", "2026-01-01T12:00:00Z");

			const second = await t.api.db.listWorkflows(alice, { archived: false, limit: 2, after: first.next ?? undefined });
			const third = await t.api.db.listWorkflows(alice, { archived: false, limit: 2, after: second.next ?? undefined });

			expect(names(second.workflows)).toEqual(["w2", "backdated between w2 and w1"]);
			expect(names(third.workflows)).toEqual(["w1"]);
			expect(third.next).toBeNull();
		});

		it("hands out a cursor in a fixed UTC format with microseconds", async () => {
			await insertWorkflow(alice, "w1", "2026-01-01T10:00:00.000001Z");
			const id = await insertWorkflow(alice, "w2", "2026-01-02T12:30:45.123456+02:00");

			const page = await t.api.db.listWorkflows(alice, { archived: false, limit: 1 });

			expect(page.next).toEqual({ createdAt: "2026-01-02T10:30:45.123456Z", id });
		});

		it("returns an empty last page for a cursor before the oldest workflow", async () => {
			await insertWorkflow(alice, "w1", "2026-01-01T10:00:00Z");

			const page = await t.api.db.listWorkflows(alice, { archived: false, limit: 5, after: { createdAt: "1000-01-01T00:00:00.000000Z", id: UNKNOWN_ID } });

			expect(page).toEqual({ workflows: [], next: null });
		});
	});
});
