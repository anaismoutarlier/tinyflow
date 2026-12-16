import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { CredentialRecord, PublishDraftResult } from "../queries.js";
import { createTestDatabase, seedUser, type TestDatabase } from "../testing.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead";
const NODE = { trigger: "00000000-0000-4000-8000-000000000001", log: "00000000-0000-4000-8000-000000000002" };
const LONG_AGO = new Date("2020-01-01T00:00:00Z");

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
	throw new Error("The validator must not be asked about a draft that is not going to be published");
};

/** Whether the promise settles within `ms`. */
const settlesWithin = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
	Promise.race([promise.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), ms))]);

describe.skipIf(!url)("DatabaseClient publishing and versions", () => {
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
	const versionRows = (workflowId: string) =>
		rows<{ version: number; definition_json: unknown; published_at: Date }>(
			"SELECT version, definition_json, published_at FROM workflow_versions WHERE workflow_id = $1 ORDER BY version",
			[workflowId],
		);
	const versionCount = async () => (await rows<{ n: number }>("SELECT count(*)::int AS n FROM workflow_versions"))[0].n;
	const draftRow = async (workflowId: string) => (await rows("SELECT * FROM workflow_drafts WHERE workflow_id = $1", [workflowId]))[0];
	const workflowRow = async (workflowId: string) => (await rows("SELECT * FROM workflows WHERE id = $1", [workflowId]))[0];

	/** A workflow of alice whose draft (revision 1) is `graph(id)`. Neither was touched since long ago. */
	async function workflowWithDraft(name = "Invoices"): Promise<string> {
		const { id } = await t.api.db.createWorkflow(alice, { name, definition: graph(UNKNOWN_ID) });
		await t.pool.query("UPDATE workflow_drafts SET updated_at = $2 WHERE workflow_id = $1", [id, LONG_AGO]);
		await t.pool.query("UPDATE workflows SET updated_at = $2 WHERE id = $1", [id, LONG_AGO]);
		return id;
	}

	/** Inserts a version as it is, around `publishDraft`. A missing time is what a row from before Phase 2 can have. */
	async function insertVersion(workflowId: string, version: number, publishedAt: string | null = "2026-12-01T10:00:00Z"): Promise<void> {
		await t.pool.query("INSERT INTO workflow_versions (workflow_id, owner_id, version, definition_json, published_at) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), $2, $3::jsonb, $4)", [
			workflowId,
			version,
			JSON.stringify(graph(workflowId, version)),
			publishedAt,
		]);
	}

	const publish = (workflowId: string, revision?: number) => t.api.db.publishDraft<Problem>(alice, workflowId, { revision, validate: noProblems });

	/** Publishes, and fails the test if that is refused. */
	async function published(workflowId: string): Promise<Extract<PublishDraftResult<Problem>, { status: "published" }>> {
		const result = await publish(workflowId);
		if (result.status !== "published") throw new Error(`Expected the draft to be published, got ${result.status}`);
		return result;
	}

	describe("publishDraft", () => {
		it("stores the draft as version 1 and returns the number and the time", async () => {
			const id = await workflowWithDraft();

			const result = await publish(id);

			expect(result).toEqual({ status: "published", version: 1, publishedAt: expect.any(Date) });
			expect(await versionRows(id)).toEqual([{ version: 1, definition_json: graph(id, 1), published_at: expect.any(Date) }]);
		});

		it("returns the time that is stored with the version", async () => {
			const id = await workflowWithDraft();

			const { publishedAt } = await published(id);

			expect((await versionRows(id))[0].published_at).toEqual(publishedAt);
			expect(publishedAt.getTime()).toBeGreaterThan(LONG_AGO.getTime());
		});

		it("publishes an unchanged draft again, as the next version", async () => {
			const id = await workflowWithDraft();

			for (const version of [1, 2, 3]) {
				expect(await publish(id)).toMatchObject({ status: "published", version });
			}

			expect((await versionRows(id)).map((row) => row.definition_json)).toEqual([graph(id, 1), graph(id, 2), graph(id, 3)]);
			expect(await t.api.db.getWorkflow(alice, id)).toMatchObject({ latestVersion: 3, draftRevision: 1 });
		});

		it("numbers a version after the highest one there is", async () => {
			const id = await workflowWithDraft();
			await insertVersion(id, 1);
			await insertVersion(id, 4);

			expect(await publish(id)).toMatchObject({ status: "published", version: 5 });
		});

		it("numbers the versions of each workflow on their own", async () => {
			const first = await workflowWithDraft("First");
			const second = await workflowWithDraft("Second");
			await publish(first);
			await publish(first);

			expect(await publish(second)).toMatchObject({ status: "published", version: 1 });
			expect((await versionRows(second)).map((row) => row.definition_json)).toEqual([graph(second, 1)]);
		});

		it("changes neither the draft nor the workflow", async () => {
			const id = await workflowWithDraft();
			const draft = await draftRow(id);
			const workflow = await workflowRow(id);

			await published(id);

			expect(await draftRow(id)).toEqual(draft);
			expect(await workflowRow(id)).toEqual(workflow);
		});

		it("keeps a version as it was published when the draft is saved again", async () => {
			const id = await workflowWithDraft();
			await published(id);

			await t.api.db.saveDraft(alice, id, { definition: graph(id, 0, "second"), revision: 1 });
			expect((await versionRows(id)).map((row) => row.definition_json)).toEqual([graph(id, 1, "first")]);

			await published(id);
			expect((await versionRows(id)).map((row) => row.definition_json)).toEqual([graph(id, 1, "first"), graph(id, 2, "second")]);
		});

		describe("the validator", () => {
			it("is handed the stored draft, once", async () => {
				const id = await workflowWithDraft();
				const seen: unknown[] = [];

				await t.api.db.publishDraft<Problem>(alice, id, {
					validate: (definition) => {
						seen.push(definition);
						return [];
					},
				});

				expect(seen).toEqual([graph(id, 0)]);
			});

			// Decision F29: the credentials the draft names are taken FOR SHARE in the transaction of the publish.
			it("is handed a way to lock the user's credentials by name, which answers the ones that exist, by name", async () => {
				const id = await workflowWithDraft();
				const sealed = (name: string) => ({ id: crypto.randomUUID(), name, kind: "apiKey" as const, allowedHosts: ["api.example.com"], keyId: "k", encryptedSecret: Buffer.from(name) });
				await t.api.db.createCredential(alice, sealed("stripe_live"));
				await t.api.db.createCredential(alice, sealed("github"));
				await t.api.db.createCredential(bob, sealed("slack"));
				let locked: CredentialRecord[] = [];

				const result = await t.api.db.publishDraft<Problem>(alice, id, {
					validate: async (_definition, lockCredentials) => {
						locked = await lockCredentials(["stripe_live", "slack", "missing", "github", "stripe_live"]);
						return [];
					},
				});

				expect(result).toMatchObject({ status: "published" });
				expect(locked.map((credential) => credential.name)).toEqual(["github", "stripe_live"]);
				expect(locked[0]).toMatchObject({ kind: "apiKey", allowedHosts: ["api.example.com"], keyId: "k" });
				expect(Object.keys(locked[0]).sort()).toEqual(["allowedHosts", "createdAt", "id", "keyId", "kind", "name", "updatedAt"]);
			});

			it("may answer later, and the publish waits for it", async () => {
				const id = await workflowWithDraft();

				const result = await t.api.db.publishDraft<Problem>(alice, id, {
					validate: async (_definition, lockCredentials) => {
						expect(await lockCredentials([])).toEqual([]);
						await new Promise((resolve) => setTimeout(resolve, 20));
						return [{ code: "LATE" }];
					},
				});

				expect(result).toEqual({ status: "invalid", errors: [{ code: "LATE" }] });
				expect(await versionRows(id)).toEqual([]);
			});

			it("keeps the draft from being published by reporting problems, which are returned", async () => {
				const id = await workflowWithDraft();
				const problems = [{ code: "NO_TRIGGER" }, { code: "UNREACHABLE_NODE" }];

				const result = await t.api.db.publishDraft<Problem>(alice, id, { validate: () => problems });

				expect(result).toEqual({ status: "invalid", errors: problems });
				expect(await versionRows(id)).toEqual([]);
			});

			it("keeps the draft from being published by throwing, and the error is passed on", async () => {
				const id = await workflowWithDraft();
				const crash = (): Problem[] => {
					throw new Error("The stored draft cannot be read");
				};

				await expect(t.api.db.publishDraft<Problem>(alice, id, { validate: crash })).rejects.toThrow("The stored draft cannot be read");

				expect(await versionRows(id)).toEqual([]);
				// The lock went with the transaction.
				expect(await publish(id)).toMatchObject({ status: "published", version: 1 });
			});
		});

		describe("with a revision", () => {
			it("publishes a draft that is at that revision", async () => {
				const id = await workflowWithDraft();
				await t.api.db.saveDraft(alice, id, { definition: graph(id, 0, "second"), revision: 1 });

				expect(await publish(id, 2)).toMatchObject({ status: "published", version: 1 });
				expect((await versionRows(id))[0].definition_json).toEqual(graph(id, 1, "second"));
			});

			it.each([
				["older than the draft", 1],
				["newer than the draft", 9],
			])("refuses a revision that is %s and names the current one", async (_label, revision) => {
				const id = await workflowWithDraft();
				await t.api.db.saveDraft(alice, id, { definition: graph(id, 0, "second"), revision: 1 });

				// A stale revision is reported before the draft is looked at: the validator is not asked.
				const result = await t.api.db.publishDraft<Problem>(alice, id, { revision, validate: mustNotValidate });

				expect(result).toEqual({ status: "conflict", currentRevision: 2 });
				expect(await versionRows(id)).toEqual([]);
			});
		});

		it("refuses to publish an archived workflow, whatever the revision and the draft", async () => {
			const id = await workflowWithDraft();
			await t.api.db.updateWorkflow(alice, id, { archived: true });

			for (const revision of [undefined, 1, 5]) {
				expect(await t.api.db.publishDraft<Problem>(alice, id, { revision, validate: mustNotValidate })).toEqual({ status: "archived" });
			}

			expect(await versionRows(id)).toEqual([]);
		});

		it("publishes again once the workflow is restored", async () => {
			const id = await workflowWithDraft();
			await t.api.db.updateWorkflow(alice, id, { archived: true });
			await t.api.db.updateWorkflow(alice, id, { archived: false });

			expect(await publish(id)).toMatchObject({ status: "published", version: 1 });
		});

		it("answers not_found for another user's workflow and for one that does not exist, and publishes nothing", async () => {
			const id = await workflowWithDraft();

			expect(await t.api.db.publishDraft<Problem>(bob, id, { validate: mustNotValidate })).toEqual({ status: "not_found" });
			expect(await t.api.db.publishDraft<Problem>(alice, UNKNOWN_ID, { validate: mustNotValidate })).toEqual({ status: "not_found" });

			expect(await versionCount()).toBe(0);
		});

		it("numbers publishes made at the same moment one after the other", async () => {
			// Repeated, because a single round can pass by luck when the publishes do not overlap.
			for (let round = 0; round < 10; round++) {
				const id = await workflowWithDraft(`Race ${round}`);

				const results = await Promise.all([1, 2, 3, 4, 5, 6].map(() => published(id)));

				expect(results.map((result) => result.version).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);

				const stored = await versionRows(id);
				expect(stored.map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6]);
				// A version is never dated before the one it follows.
				for (let i = 1; i < stored.length; i++) {
					expect(stored[i].published_at.getTime()).toBeGreaterThanOrEqual(stored[i - 1].published_at.getTime());
				}
			}
		});

		it("waits for a save in progress, publishes what it saved, and dates the version when it was made", async () => {
			const id = await workflowWithDraft();

			// What saveDraft does, held open before its commit.
			const saving = await t.pool.connect();
			let publishing: Promise<PublishDraftResult<Problem>>;
			let committedAfter: Date;
			try {
				await saving.query("BEGIN");
				await saving.query("SELECT 1 FROM workflows WHERE id = $1 FOR SHARE", [id]);
				await saving.query("UPDATE workflow_drafts SET definition_json = $2::jsonb, revision = revision + 1 WHERE workflow_id = $1", [
					id,
					JSON.stringify(graph(id, 0, "second")),
				]);

				publishing = publish(id);
				// The publish must be waiting for the save, not have slipped past it.
				expect(await settlesWithin(publishing, 300)).toBe(false);

				committedAfter = (await saving.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now;
				await saving.query("COMMIT");
			} finally {
				// Only does something when an assertion above failed before the commit.
				await saving.query("ROLLBACK").catch(() => undefined);
				saving.release();
			}

			const result = await publishing;
			if (result.status !== "published") throw new Error(`Expected the draft to be published, got ${result.status}`);
			expect(result.version).toBe(1);
			expect((await versionRows(id))[0].definition_json).toEqual(graph(id, 1, "second"));
			// The time of the publish itself, not the time it started to wait.
			expect(result.publishedAt.getTime()).toBeGreaterThanOrEqual(committedAfter.getTime());
		});

		it("reports archived, not a publish, when the workflow is archived while the publish waits", async () => {
			const id = await workflowWithDraft();

			// An archive that has not committed yet holds the workflow row.
			const archiving = await t.pool.connect();
			let publishing: Promise<PublishDraftResult<Problem>>;
			try {
				await archiving.query("BEGIN");
				await archiving.query("UPDATE workflows SET archived_at = NOW() WHERE id = $1", [id]);

				publishing = publish(id);
				expect(await settlesWithin(publishing, 300)).toBe(false);

				await archiving.query("COMMIT");
			} finally {
				await archiving.query("ROLLBACK").catch(() => undefined);
				archiving.release();
			}

			expect(await publishing).toEqual({ status: "archived" });
			expect(await versionRows(id)).toEqual([]);
		});

		it("does not wait for a run that is being started", async () => {
			const id = await workflowWithDraft();

			// A row that refers to the workflow holds a key-share lock on it until its transaction ends.
			const starting = await t.pool.connect();
			try {
				await starting.query("BEGIN");
				await starting.query("INSERT INTO draft_snapshots (workflow_id, owner_id, definition_json) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), '{}'::jsonb)", [id]);

				const publishing = publish(id);
				expect(await settlesWithin(publishing, 2000)).toBe(true);
				expect(await publishing).toMatchObject({ status: "published", version: 1 });
			} finally {
				await starting.query("ROLLBACK").catch(() => undefined);
				starting.release();
			}
		});
	});

	describe("listVersions", () => {
		const page = (workflowId: string, limit = 50, after?: number) => t.api.db.listVersions(alice, workflowId, { limit, after });

		it("returns an empty page for a workflow that was never published", async () => {
			const id = await workflowWithDraft();

			expect(await page(id)).toEqual({ versions: [], next: null });
		});

		it("returns null for another user's workflow and for one that does not exist", async () => {
			const id = await workflowWithDraft();
			await published(id);

			expect(await t.api.db.listVersions(bob, id, { limit: 50 })).toBeNull();
			expect(await t.api.db.listVersions(alice, UNKNOWN_ID, { limit: 50 })).toBeNull();
		});

		it("lists the versions of the workflow, newest first, and of no other", async () => {
			const id = await workflowWithDraft();
			const other = await workflowWithDraft("Other");
			const first = await published(id);
			const second = await published(id);
			await published(other);

			expect(await page(id)).toEqual({
				versions: [
					{ version: 2, publishedAt: second.publishedAt },
					{ version: 1, publishedAt: first.publishedAt },
				],
				next: null,
			});
		});

		it("still lists the versions of an archived workflow", async () => {
			const id = await workflowWithDraft();
			await published(id);
			await t.api.db.updateWorkflow(alice, id, { archived: true });

			expect((await page(id))?.versions.map((entry) => entry.version)).toEqual([1]);
		});

		it("pages through the versions without repeating or skipping one", async () => {
			const id = await workflowWithDraft();
			for (const version of [1, 2, 3, 4, 5]) await insertVersion(id, version);

			const first = await page(id, 2);
			expect(first?.versions.map((entry) => entry.version)).toEqual([5, 4]);
			expect(first?.next).toBe(4);

			const second = await page(id, 2, 4);
			expect(second?.versions.map((entry) => entry.version)).toEqual([3, 2]);
			expect(second?.next).toBe(2);

			expect(await page(id, 2, 2)).toEqual({ versions: [{ version: 1, publishedAt: expect.any(Date) }], next: null });
		});

		it("has no next page when the last page is exactly full", async () => {
			const id = await workflowWithDraft();
			for (const version of [1, 2, 3, 4]) await insertVersion(id, version);

			expect((await page(id, 2, 3))?.next).toBeNull();
			expect((await page(id, 4))?.next).toBeNull();
		});

		it("continues where the page ended when a version is published in the meantime", async () => {
			const id = await workflowWithDraft();
			for (const version of [1, 2, 3]) await insertVersion(id, version);
			const first = await page(id, 2);

			await published(id);

			expect((await page(id, 2, first?.next ?? undefined))?.versions.map((entry) => entry.version)).toEqual([1]);
		});

		it("returns an empty last page for a cursor at or below the first version", async () => {
			const id = await workflowWithDraft();
			await insertVersion(id, 1);

			expect(await page(id, 50, 1)).toEqual({ versions: [], next: null });
		});

		it("dates a version that has no published_at from the creation of its workflow", async () => {
			const id = await workflowWithDraft();
			await insertVersion(id, 1, null);
			const { createdAt } = (await t.api.db.getWorkflow(alice, id))!;

			expect(await page(id)).toEqual({ versions: [{ version: 1, publishedAt: createdAt }], next: null });
		});

		it.each([0, -1, 1.5, NaN])("refuses a limit of %d", async (limit) => {
			const id = await workflowWithDraft();

			await expect(page(id, limit)).rejects.toThrow(RangeError);
		});
	});

	describe("getVersion", () => {
		it("returns the number, the time and the definition, which carries the number", async () => {
			const id = await workflowWithDraft();
			const { publishedAt } = await published(id);
			await t.api.db.saveDraft(alice, id, { definition: graph(id, 0, "second"), revision: 1 });
			const second = await published(id);

			expect(await t.api.db.getVersion(alice, id, 1)).toEqual({ version: 1, publishedAt, definition: graph(id, 1, "first") });
			expect(await t.api.db.getVersion(alice, id, 2)).toEqual({ version: 2, publishedAt: second.publishedAt, definition: graph(id, 2, "second") });
		});

		it("returns null for a version that does not exist", async () => {
			const id = await workflowWithDraft();
			await published(id);

			expect(await t.api.db.getVersion(alice, id, 2)).toBeNull();
			expect(await t.api.db.getVersion(alice, id, 2_147_483_647)).toBeNull();
		});

		it("returns null for another user's workflow and for one that does not exist", async () => {
			const id = await workflowWithDraft();
			await published(id);

			expect(await t.api.db.getVersion(bob, id, 1)).toBeNull();
			expect(await t.api.db.getVersion(alice, UNKNOWN_ID, 1)).toBeNull();
		});

		it("does not reach a version of another workflow", async () => {
			const id = await workflowWithDraft();
			const other = await workflowWithDraft("Other");
			await published(other);

			expect(await t.api.db.getVersion(alice, id, 1)).toBeNull();
		});

		it("still returns a version of an archived workflow", async () => {
			const id = await workflowWithDraft();
			await published(id);
			await t.api.db.updateWorkflow(alice, id, { archived: true });

			expect(await t.api.db.getVersion(alice, id, 1)).toMatchObject({ version: 1, definition: graph(id, 1) });
		});

		it("dates a version that has no published_at from the creation of its workflow", async () => {
			const id = await workflowWithDraft();
			await insertVersion(id, 1, null);
			const { createdAt } = (await t.api.db.getWorkflow(alice, id))!;

			expect((await t.api.db.getVersion(alice, id, 1))?.publishedAt).toEqual(createdAt);
		});
	});
});
