import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import type { CreateCredentialParams, CredentialRecord, DeleteCredentialResult } from "../queries.js";
import { createTestDatabase, seedUser, type TestDatabase } from "../testing.js";

// Integration tests: need a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable server (see testing.ts).
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead";
const LOCK_NOT_AVAILABLE = "55P03";
const NODE = { trigger: "00000000-0000-4000-8000-000000000001", call: "00000000-0000-4000-8000-000000000002" };

/** A definition whose one node refers to these credentials, as a workflow of `id` would. The database does not read it. */
const graph = (id: string, names: string[], version = 0) => ({
	schemaVersion: 1,
	id,
	version,
	nodes: [
		{ id: NODE.trigger, kind: "manualTrigger", config: {}, position: { x: 0, y: 0 } },
		{ id: NODE.call, kind: "httpRequest", config: { url: "https://api.example.com", headers: Object.fromEntries(names.map((name, i) => [`X-${i}`, `{{ credentials.${name} }}`])) }, position: { x: 200, y: 0 } },
	],
	edges: [{ id: "00000000-0000-4000-8000-000000000501", from: { nodeId: NODE.trigger, port: "default" }, to: { nodeId: NODE.call, port: "default" } }],
});

/** What the engine does for the API: the names a stored definition refers to. */
const namesIn = (definition: unknown): string[] => [...JSON.stringify(definition).matchAll(/\{\{ credentials\.(\w+) \}\}/g)].map((match) => match[1]);

/** Whether the promise settles within `ms`. */
const settlesWithin = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
	Promise.race([promise.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), ms))]);

/** What the API hands over for a new credential. The database does not look into the sealed secret: any bytes do. */
const credential = (name: string, rest: Partial<CreateCredentialParams> = {}): CreateCredentialParams => ({
	id: randomUUID(),
	name,
	kind: "apiKey",
	allowedHosts: ["api.example.com"],
	keyId: "0123456789abcdef",
	encryptedSecret: Buffer.from(`sealed for ${name}`),
	...rest,
});

interface CredentialRow {
	id: string;
	owner_id: string;
	kind: string;
	name: string;
	allowed_hosts: string[];
	key_id: string;
	encrypted_secret: Buffer;
	created_at: Date;
	updated_at: Date;
}

/**
 * Step 6 of Phase 4 (decisions C6, C9, F27): the four methods the API keeps a
 * user's credentials with. They run as the API's role, which cannot read the
 * sealed secret: what a method wrote there is looked at as the owner of the
 * tables.
 */
describe.skipIf(!url)("DatabaseClient and credentials", () => {
	let t: TestDatabase;
	let alice: string;
	let bob: string;
	let carol: string;

	const rowOf = async (id: string): Promise<CredentialRow | undefined> => (await t.pool.query<CredentialRow>("SELECT * FROM credentials WHERE id = $1", [id])).rows[0];

	/** A credential of `ownerId`, made through the method. */
	async function created(ownerId: string, params: CreateCredentialParams): Promise<CredentialRecord> {
		const result = await t.api.db.createCredential(ownerId, params);
		if (result.status !== "created") throw new Error(`Expected a credential to be created, got ${result.status}`);
		return result.credential;
	}

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		alice = await seedUser(t.pool);
		bob = await seedUser(t.pool);
		carol = await seedUser(t.pool);
	});

	afterAll(async () => {
		await t?.destroy();
	});

	beforeEach(async () => {
		await t.pool.query("DELETE FROM credentials");
		await t.pool.query("TRUNCATE workflows CASCADE");
	});

	const remove = (ownerId: string, credentialId: string, credentialNamesIn = namesIn): Promise<DeleteCredentialResult> =>
		t.api.db.deleteCredential(ownerId, credentialId, { credentialNamesIn });

	/** A workflow of `owner` whose draft refers to these credentials. */
	const workflowNaming = async (names: string[], owner = alice, name = "Invoices"): Promise<string> => {
		const { id } = await t.api.db.createWorkflow(owner, { name, definition: graph(UNKNOWN_ID, names) });
		return id;
	};
	/** Saves a draft that refers to these credentials and publishes it as the next version. */
	const publishNaming = async (workflowId: string, names: string[], owner = alice): Promise<number> => {
		const draft = await t.api.db.getDraft(owner, workflowId);
		if (!draft) throw new Error("no draft");
		await t.api.db.saveDraft(owner, workflowId, { definition: graph(workflowId, names), revision: draft.revision });
		const result = await t.api.db.publishDraft<string>(owner, workflowId, { validate: () => [] });
		if (result.status !== "published") throw new Error(`Expected the draft to be published, got ${result.status}`);
		return result.version;
	};

	describe("createCredential", () => {
		it("writes the credential under the ID it is handed, for the user, and answers it without its secret", async () => {
			const params = credential("stripe_live", { allowedHosts: ["api.stripe.com", "files.stripe.com:8443"] });

			const result = await t.api.db.createCredential(alice, params);

			expect(result).toEqual({
				status: "created",
				credential: {
					id: params.id,
					name: "stripe_live",
					kind: "apiKey",
					allowedHosts: ["api.stripe.com", "files.stripe.com:8443"],
					keyId: "0123456789abcdef",
					createdAt: expect.any(Date),
					updatedAt: expect.any(Date),
				},
			});
			const row = await rowOf(params.id);
			expect(row).toMatchObject({ owner_id: alice, name: "stripe_live", kind: "apiKey", allowed_hosts: ["api.stripe.com", "files.stripe.com:8443"], key_id: "0123456789abcdef" });
			expect(row?.encrypted_secret).toEqual(params.encryptedSecret);
			expect(row?.updated_at).toEqual(row?.created_at);
		});

		it("writes the bytes of the sealed secret as they are, also bytes that are no text", async () => {
			const bytes = Buffer.from([0x01, 0x00, 0xff, 0x5c, 0x27, 0x00, 0x80]);
			const params = credential("binary", { encryptedSecret: bytes });

			await created(alice, params);

			expect((await rowOf(params.id))?.encrypted_secret).toEqual(bytes);
		});

		// Decision C9: a workflow refers to a credential by its name.
		it("says that the name is taken when the user has a credential of it, and writes nothing", async () => {
			const first = await created(alice, credential("stripe_live"));
			const second = credential("stripe_live", { allowedHosts: ["evil.example.com"], encryptedSecret: Buffer.from("another") });

			expect(await t.api.db.createCredential(alice, second)).toEqual({ status: "name_taken" });

			expect(await rowOf(second.id)).toBeUndefined();
			expect(await rowOf(first.id)).toMatchObject({ allowed_hosts: ["api.example.com"], encrypted_secret: Buffer.from("sealed for stripe_live") });
			expect(await t.api.db.listCredentials(alice)).toHaveLength(1);
		});

		it("lets two users each have a credential of one name", async () => {
			await created(alice, credential("stripe_live"));

			expect(await t.api.db.createCredential(bob, credential("stripe_live"))).toMatchObject({ status: "created" });
		});

		it("lets one of two calls with one name through when they come at the same time", async () => {
			const results = await Promise.all([1, 2, 3, 4].map((n) => t.api.db.createCredential(alice, credential("raced", { keyId: `key ${n}` }))));

			expect(results.map((result) => result.status).sort()).toEqual(["created", "name_taken", "name_taken", "name_taken"]);
			expect(await t.api.db.listCredentials(alice)).toHaveLength(1);
		});
	});

	describe("listCredentials", () => {
		it("answers the user's credentials by name, and no other user's", async () => {
			await created(alice, credential("gamma"));
			await created(alice, credential("alpha"));
			await created(bob, credential("beta"));
			await created(alice, credential("delta", { allowedHosts: ["a.example.com", "b.example.com:8443"] }));

			const ofAlice = await t.api.db.listCredentials(alice);

			expect(ofAlice.map((entry) => entry.name)).toEqual(["alpha", "delta", "gamma"]);
			expect(ofAlice[1]).toMatchObject({ kind: "apiKey", allowedHosts: ["a.example.com", "b.example.com:8443"], keyId: "0123456789abcdef" });
			expect((await t.api.db.listCredentials(bob)).map((entry) => entry.name)).toEqual(["beta"]);
			expect(await t.api.db.listCredentials(carol)).toEqual([]);
		});

		it("answers nothing of the secret, sealed or not", async () => {
			await created(alice, credential("stripe_live"));

			const [entry] = await t.api.db.listCredentials(alice);

			expect(Object.keys(entry).sort()).toEqual(["allowedHosts", "createdAt", "id", "keyId", "kind", "name", "updatedAt"]);
			expect(JSON.stringify(entry)).not.toContain("sealed for");
		});
	});

	describe("updateCredential", () => {
		it("hands over the credential as it is, and replaces the hosts, the key, and the sealed secret with what it gets back", async () => {
			const before = await created(alice, credential("stripe_live"));
			const seen: CredentialRecord[] = [];

			const after = await t.api.db.updateCredential(alice, before.id, (current) => {
				seen.push(current);
				return { allowedHosts: ["new.example.com:8443"], keyId: "fedcba9876543210", encryptedSecret: Buffer.from("sealed again") };
			});

			expect(seen).toEqual([before]);
			expect(after).toEqual({ ...before, allowedHosts: ["new.example.com:8443"], keyId: "fedcba9876543210", updatedAt: expect.any(Date) });
			// Asked of the database: its times are finer than a Date's.
			expect((await t.pool.query("SELECT updated_at > created_at AS later FROM credentials WHERE id = $1", [before.id])).rows).toEqual([{ later: true }]);
			expect(await rowOf(before.id)).toMatchObject({
				owner_id: alice,
				name: "stripe_live",
				kind: "apiKey",
				allowed_hosts: ["new.example.com:8443"],
				key_id: "fedcba9876543210",
				encrypted_secret: Buffer.from("sealed again"),
				created_at: before.createdAt,
				updated_at: after?.updatedAt,
			});
		});

		it("answers null for a credential that does not exist, and for another user's, and asks for no secret", async () => {
			const ofBob = await created(bob, credential("github"));
			let asked = 0;
			const change = () => {
				asked++;
				return { allowedHosts: ["evil.example.com"], keyId: "k", encryptedSecret: Buffer.from("evil") };
			};

			expect(await t.api.db.updateCredential(alice, UNKNOWN_ID, change)).toBeNull();
			expect(await t.api.db.updateCredential(alice, ofBob.id, change)).toBeNull();

			expect(asked).toBe(0);
			expect(await rowOf(ofBob.id)).toMatchObject({ allowed_hosts: ["api.example.com"], encrypted_secret: Buffer.from("sealed for github") });
		});

		it("writes nothing when what it asked for the new secret throws", async () => {
			const before = await created(alice, credential("stripe_live"));
			const broken = new Error("sealing broke");

			await expect(
				t.api.db.updateCredential(alice, before.id, () => {
					throw broken;
				}),
			).rejects.toBe(broken);

			expect(await rowOf(before.id)).toMatchObject({ allowed_hosts: ["api.example.com"], encrypted_secret: Buffer.from("sealed for stripe_live"), updated_at: before.updatedAt });
		});

		// The secret is sealed for the row as it is read. Nobody may change or remove the row before it is written.
		it("holds the credential for itself from the moment it reads it until it has written it", async () => {
			const before = await created(alice, credential("stripe_live"));
			let whileHeld: unknown;

			await t.api.db.updateCredential(alice, before.id, async () => {
				whileHeld = await t.pool.query("SELECT id FROM credentials WHERE id = $1 FOR SHARE NOWAIT", [before.id]).catch((err: unknown) => err);
				return { allowedHosts: ["new.example.com"], keyId: "k", encryptedSecret: Buffer.from("new") };
			});

			expect(whileHeld).toMatchObject({ code: LOCK_NOT_AVAILABLE });
			expect((await t.pool.query("SELECT id FROM credentials WHERE id = $1 FOR SHARE NOWAIT", [before.id])).rows).toHaveLength(1);
		});

		it("lets two calls at the same time each see what the other wrote or what was there before, and keeps one call's hosts with that call's secret", async () => {
			const before = await created(alice, credential("stripe_live"));
			const seen: string[][] = [];
			const call = (n: number) =>
				t.api.db.updateCredential(alice, before.id, async (current) => {
					seen.push(current.allowedHosts);
					await new Promise((resolve) => setTimeout(resolve, 20));
					return { allowedHosts: [`host${n}.example.com`], keyId: `key ${n}`, encryptedSecret: Buffer.from(`secret ${n}`) };
				});

			await Promise.all([call(1), call(2)]);

			const row = await rowOf(before.id);
			const last = /^host(\d)\.example\.com$/.exec(row?.allowed_hosts[0] ?? "")?.[1];
			expect(row).toMatchObject({ allowed_hosts: [`host${last}.example.com`], key_id: `key ${last}`, encrypted_secret: Buffer.from(`secret ${last}`) });
			// The second one waited for the first: it saw the first one's hosts.
			expect(seen[0]).toEqual(["api.example.com"]);
			expect(seen[1]).toEqual([`host${last === "1" ? 2 : 1}.example.com`]);
		});
	});

	describe("deleteCredential", () => {
		it("removes the user's credential", async () => {
			const kept = await created(alice, credential("kept"));
			const gone = await created(alice, credential("gone"));

			expect(await remove(alice, gone.id)).toEqual({ status: "deleted" });

			expect(await rowOf(gone.id)).toBeUndefined();
			expect((await t.api.db.listCredentials(alice)).map((entry) => entry.id)).toEqual([kept.id]);
		});

		it("finds nothing to remove the second time, for an ID that does not exist, or for another user's credential", async () => {
			const own = await created(alice, credential("stripe_live"));
			const ofBob = await created(bob, credential("github"));
			await remove(alice, own.id);

			expect(await remove(alice, own.id)).toEqual({ status: "not_found" });
			expect(await remove(alice, UNKNOWN_ID)).toEqual({ status: "not_found" });
			expect(await remove(alice, ofBob.id)).toEqual({ status: "not_found" });

			expect(await rowOf(ofBob.id)).toBeDefined();
		});

		it("frees the name for a new credential", async () => {
			const first = await created(alice, credential("stripe_live"));
			await remove(alice, first.id);

			const second = await created(alice, credential("stripe_live"));

			expect(second.id).not.toBe(first.id);
		});

		// Decision C11: a credential the latest published version of a workflow refers to stays, unless the workflow is archived.
		describe("a credential a workflow refers to", () => {
			it("is kept, and the workflows whose latest version refers to it are answered, by name", async () => {
				const stripe = await created(alice, credential("stripe_live"));
				const invoices = await workflowNaming([], alice, "Invoices");
				const alerts = await workflowNaming([], alice, "Alerts");
				const other = await workflowNaming([], alice, "Other");
				await publishNaming(invoices, ["stripe_live"]);
				await publishNaming(alerts, ["github", "stripe_live"]);
				await publishNaming(other, ["github"]);

				const result = await remove(alice, stripe.id);

				expect(result).toEqual({
					status: "in_use",
					name: "stripe_live",
					workflows: [
						{ id: alerts, name: "Alerts", version: 1 },
						{ id: invoices, name: "Invoices", version: 1 },
					],
				});
				expect(await rowOf(stripe.id)).toBeDefined();
			});

			it("names the latest version, which is the one that counts", async () => {
				const stripe = await created(alice, credential("stripe_live"));
				const invoices = await workflowNaming([]);
				await publishNaming(invoices, []);
				await publishNaming(invoices, ["stripe_live"]);
				await publishNaming(invoices, ["stripe_live"]);

				expect(await remove(alice, stripe.id)).toEqual({ status: "in_use", name: "stripe_live", workflows: [{ id: invoices, name: "Invoices", version: 3 }] });
			});

			it("is asked about the latest published version of every workflow of the user that is not archived, and nothing else", async () => {
				const stripe = await created(alice, credential("stripe_live"));
				const published = await workflowNaming(["stripe_live"]);
				await publishNaming(published, ["a"]);
				await publishNaming(published, ["b"]);
				const draftOnly = await workflowNaming(["stripe_live"], alice, "Draft only");
				const archived = await workflowNaming([], alice, "Archived");
				await publishNaming(archived, ["stripe_live"]);
				await t.api.db.updateWorkflow(alice, archived, { archived: true });
				const ofBob = await workflowNaming([], bob, "Bob's");
				await publishNaming(ofBob, ["stripe_live"], bob);
				const asked: unknown[] = [];

				const result = await remove(alice, stripe.id, (definition) => {
					asked.push(definition);
					return namesIn(definition);
				});

				expect(result).toEqual({ status: "deleted" });
				expect(asked).toEqual([graph(published, ["b"], 2)]);
				expect(draftOnly).toBeDefined();
			});

			it.each([
				["an older version", async (id: string) => (await publishNaming(id, ["stripe_live"]), await publishNaming(id, []))],
				["the draft only", async (id: string) => (await publishNaming(id, []), await t.api.db.saveDraft(alice, id, { definition: graph(id, ["stripe_live"]), revision: 2 }))],
				["an archived workflow", async (id: string) => (await publishNaming(id, ["stripe_live"]), await t.api.db.updateWorkflow(alice, id, { archived: true }))],
				[
					"a test run of the draft",
					async (id: string) => {
						await t.api.db.saveDraft(alice, id, { definition: graph(id, ["stripe_live"]), revision: 1 });
						await t.api.db.createTestRun<string>(alice, id, { validate: () => [], findTrigger: () => NODE.trigger });
					},
				],
			])("is removed when only %s refers to it", async (_what, arrange) => {
				const stripe = await created(alice, credential("stripe_live"));
				const id = await workflowNaming([]);
				await arrange(id);

				expect(await remove(alice, stripe.id)).toEqual({ status: "deleted" });
				expect(await rowOf(stripe.id)).toBeUndefined();
			});

			it("is removed when a run of the version that refers to it is under way: the run keeps its name, not the row", async () => {
				const stripe = await created(alice, credential("stripe_live"));
				const id = await workflowNaming([]);
				await publishNaming(id, ["stripe_live"]);
				await t.api.db.startRun(alice, id, { findTrigger: () => NODE.trigger });
				await publishNaming(id, []);

				expect(await remove(alice, stripe.id)).toEqual({ status: "deleted" });
			});

			it("tells the name apart from another user's credential of the same name", async () => {
				const ofAlice = await created(alice, credential("stripe_live"));
				const ofBob = await created(bob, credential("stripe_live"));
				const invoices = await workflowNaming([], bob);
				await publishNaming(invoices, ["stripe_live"], bob);

				expect(await remove(alice, ofAlice.id)).toEqual({ status: "deleted" });
				expect(await remove(bob, ofBob.id)).toMatchObject({ status: "in_use" });
			});

			it("is kept when the names cannot be read: the error is passed on", async () => {
				const stripe = await created(alice, credential("stripe_live"));
				const id = await workflowNaming([]);
				await publishNaming(id, []);

				await expect(
					remove(alice, stripe.id, () => {
						throw new Error("The stored version cannot be read");
					}),
				).rejects.toThrow("The stored version cannot be read");

				expect(await rowOf(stripe.id)).toBeDefined();
				// The lock went with the transaction.
				expect(await remove(alice, stripe.id)).toEqual({ status: "deleted" });
			});
		});
	});

	// Decision F29: a publish holds the credentials it names FOR SHARE, a delete takes its row FOR UPDATE.
	describe("a delete and a publish at the same moment", () => {
		/** A validator that, once it has locked the credentials, waits to be let go. */
		function pausingValidator(names: string[]) {
			let release: () => void = () => {};
			const released = new Promise<void>((resolve) => (release = resolve));
			let locked: Promise<CredentialRecord[]> | undefined;
			const validate = async (_definition: unknown, lockCredentials: (names: readonly string[]) => Promise<CredentialRecord[]>): Promise<string[]> => {
				locked = lockCredentials(names);
				const found = await locked;
				await released;
				return names.filter((name) => !found.some((record) => record.name === name)).map((name) => `CREDENTIAL_NOT_FOUND:${name}`);
			};
			return { validate, release: () => release(), hasLocked: () => locked !== undefined };
		}

		it("refuses the delete when the publish came first: the delete waits for the publish, then sees the version", async () => {
			const stripe = await created(alice, credential("stripe_live"));
			const id = await workflowNaming(["stripe_live"]);
			const validator = pausingValidator(["stripe_live"]);

			const publishing = t.api.db.publishDraft<string>(alice, id, { validate: validator.validate });
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(validator.hasLocked()).toBe(true);

			const deleting = remove(alice, stripe.id);
			expect(await settlesWithin(deleting, 200)).toBe(false);

			validator.release();
			expect(await publishing).toMatchObject({ status: "published", version: 1 });
			expect(await deleting).toEqual({ status: "in_use", name: "stripe_live", workflows: [{ id, name: "Invoices", version: 1 }] });
			expect(await rowOf(stripe.id)).toBeDefined();
		});

		it("refuses the publish when the delete came first: there is no credential left to lock", async () => {
			const stripe = await created(alice, credential("stripe_live"));
			const id = await workflowNaming(["stripe_live"]);
			expect(await remove(alice, stripe.id)).toEqual({ status: "deleted" });

			const validator = pausingValidator(["stripe_live"]);
			validator.release();
			const result = await t.api.db.publishDraft<string>(alice, id, { validate: validator.validate });

			expect(result).toEqual({ status: "invalid", errors: ["CREDENTIAL_NOT_FOUND:stripe_live"] });
			expect((await t.pool.query("SELECT count(*)::int AS n FROM workflow_versions")).rows[0].n).toBe(0);
		});

		it("makes a publish that names the credential wait while a delete holds its row, and refuses it once the row is gone", async () => {
			const stripe = await created(alice, credential("stripe_live"));
			const id = await workflowNaming(["stripe_live"]);
			const validator = pausingValidator(["stripe_live"]);
			validator.release();

			// A transaction of the test stands in for the delete between its lock and its commit.
			const client = await t.pool.connect();
			try {
				await client.query("BEGIN");
				await client.query("SELECT id FROM credentials WHERE id = $1 FOR UPDATE", [stripe.id]);

				const publishing = t.api.db.publishDraft<string>(alice, id, { validate: validator.validate });
				expect(await settlesWithin(publishing, 200)).toBe(false);

				await client.query("DELETE FROM credentials WHERE id = $1", [stripe.id]);
				await client.query("COMMIT");

				expect(await publishing).toEqual({ status: "invalid", errors: ["CREDENTIAL_NOT_FOUND:stripe_live"] });
			} finally {
				await client.query("ROLLBACK").catch(() => undefined);
				client.release();
			}
		});

		it("lets two publishes that name one credential go on together: both hold it for sharing", async () => {
			await created(alice, credential("stripe_live"));
			const first = await workflowNaming(["stripe_live"], alice, "First");
			const second = await workflowNaming(["stripe_live"], alice, "Second");
			const validator = pausingValidator(["stripe_live"]);

			const publishing = t.api.db.publishDraft<string>(alice, first, { validate: validator.validate });
			await new Promise((resolve) => setTimeout(resolve, 50));
			const other = pausingValidator(["stripe_live"]);
			other.release();

			expect(await t.api.db.publishDraft<string>(alice, second, { validate: other.validate })).toMatchObject({ status: "published" });

			validator.release();
			expect(await publishing).toMatchObject({ status: "published" });
		});
	});
});
