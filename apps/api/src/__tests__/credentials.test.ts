import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import type { Express } from "express";
import request from "supertest";
import { open, type OpeningKey } from "@tinyflow/credentials/open";
import { createTestDatabase, type TestDatabase } from "@tinyflow/database/testing";
import { ApiErrorResponseSchema, CredentialListResponseSchema, CredentialMetadataSchema, type CredentialKind, type CredentialMetadata } from "@tinyflow/schemas";
import { SESSION, id, makeCredentialKeys, makeDatabaseTestApp, makeTestApp, type CredentialTestKeys, type TestUser } from "./test-helpers.js";

// The routes are tested against a real PostgreSQL (decision P1). Those tests are
// skipped unless TEST_DATABASE_URL points at a disposable server.
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = id(404);
const NOT_FOUND = { error: "Credential not found", code: "NOT_FOUND" };
const INSUFFICIENT_PRIVILEGE = "42501";

const SECRET = "sk_live_51Hq8dK2eZvKYlo2C";
const NEW_SECRET = "sk_live_9aXw7TrB04mPzQe1N";

type Method = "get" | "post" | "patch" | "delete";

/** The four routes of step 6 of Phase 4, each with a body it would accept. */
const routes: { name: string; method: Method; path: (credentialId: string) => string; body?: object }[] = [
	{ name: "GET /api/credentials", method: "get", path: () => "/api/credentials" },
	{ name: "POST /api/credentials", method: "post", path: () => "/api/credentials", body: { name: "stripe_live", allowedHosts: ["api.stripe.com"], secret: SECRET } },
	{ name: "PATCH /api/credentials/:id", method: "patch", path: (credentialId) => `/api/credentials/${credentialId}`, body: { secret: NEW_SECRET } },
	{ name: "DELETE /api/credentials/:id", method: "delete", path: (credentialId) => `/api/credentials/${credentialId}` },
];
const routesWithId = routes.filter((route) => route.name.includes(":id"));

function send(app: Express, cookie: string | null, method: Method, path: string, body?: unknown): request.Test {
	const req = request(app)[method](path);
	if (cookie !== null) req.set("Cookie", cookie);
	return body === undefined ? req : req.send(body as object);
}

/** The secret a request body carries, if it carries text there: what its answer must not repeat. */
const secretOf = (body: unknown): string | null => {
	const secret = (body as { secret?: unknown } | null)?.secret;
	return typeof secret === "string" && secret.length >= 4 ? secret : null;
};

let keys: CredentialTestKeys;

beforeAll(() => {
	keys = makeCredentialKeys();
});

afterEach(() => {
	vi.restoreAllMocks();
});

// What is decided before a credential is looked up. The store of these apps is
// an empty object: a request that reached it would be answered with a 500.
describe("credential routes, before the database", () => {
	let app: Express;
	let appWithoutKey: Express;

	beforeAll(() => {
		app = makeTestApp(undefined, { credentialsKey: keys.sealing }).app;
		appWithoutKey = makeTestApp().app;
	});

	it.each(routes)("$name requires a session, with a key and without one", async ({ method, path, body }) => {
		for (const each of [app, appWithoutKey]) {
			const res = await send(each, null, method, path(id(1)), body);

			expect(res.status).toBe(401);
			expect(res.body).toEqual({ error: "Authentication required", code: "UNAUTHENTICATED" });
		}
	});

	// Decision F26: an installation without a key pair starts, and says so here.
	describe("without a key", () => {
		it.each(routes)("$name answers 503 CREDENTIALS_NOT_CONFIGURED", async ({ method, path, body }) => {
			const res = await send(appWithoutKey, SESSION, method, path(id(1)), body);

			expect(res.status).toBe(503);
			expect(ApiErrorResponseSchema.parse(res.body)).toEqual({ error: expect.stringMatching(/CREDENTIALS_PUBLIC_KEY/), code: "CREDENTIALS_NOT_CONFIGURED" });
		});

		it("answers 503 for a body it would refuse with a key, and repeats nothing of it", async () => {
			const res = await send(appWithoutKey, SESSION, "post", "/api/credentials", { name: "not a name", secret: SECRET });

			expect(res.status).toBe(503);
			expect(res.text).not.toContain(SECRET);
		});

		it.each(routesWithId)("$name still answers 404 for an id that is none", async ({ method, path, body }) => {
			const res = await send(appWithoutKey, SESSION, method, path("not-a-uuid"), body);

			expect(res.status).toBe(404);
		});
	});

	it.each(routesWithId)("$name answers 404 for an id that is no UUID", async ({ method, path, body }) => {
		const res = await send(app, SESSION, method, path("not-a-uuid"), body);

		expect(res.status).toBe(404);
		expect(res.body).toEqual({ error: "Not found", code: "NOT_FOUND" });
	});

	describe("POST /api/credentials", () => {
		const valid = { name: "stripe_live", allowedHosts: ["api.stripe.com"], secret: SECRET };
		const refused: [string, object, (string | number)[], RegExp][] = [
			// The name: what an expression can write after `credentials.` (decision C9).
			["no name", { ...valid, name: undefined }, ["name"], /Required/],
			["an empty name", { ...valid, name: "" }, ["name"], /must start with a letter or underscore/],
			["a name that begins with a digit", { ...valid, name: "1st" }, ["name"], /must start with a letter or underscore/],
			["a name with a space", { ...valid, name: "stripe live" }, ["name"], /only letters, digits, and underscores/],
			["a name with a hyphen", { ...valid, name: "stripe-live" }, ["name"], /only letters, digits, and underscores/],
			["a name with a dot", { ...valid, name: "stripe.live" }, ["name"], /only letters, digits, and underscores/],
			["a name of 65 characters", { ...valid, name: "a".repeat(65) }, ["name"], /at most 64/],
			["a reserved name", { ...valid, name: "__proto__" }, ["name"], /Credential name is reserved/],
			["a name that is no text", { ...valid, name: 5 }, ["name"], /string/],
			// The hosts: exact names, with a port or without (decisions C4, F13).
			["no hosts", { ...valid, allowedHosts: undefined }, ["allowedHosts"], /Required/],
			["an empty list of hosts", { ...valid, allowedHosts: [] }, ["allowedHosts"], /at least one host/],
			["21 hosts", { ...valid, allowedHosts: Array.from({ length: 21 }, (_, n) => `h${n}.example.com`) }, ["allowedHosts"], /at most 20 hosts/],
			["hosts that are no list", { ...valid, allowedHosts: "api.stripe.com" }, ["allowedHosts"], /array/],
			["a host that is no text", { ...valid, allowedHosts: [443] }, ["allowedHosts", 0], /string/],
			["an empty host", { ...valid, allowedHosts: [""] }, ["allowedHosts", 0], /must not be empty/],
			["a pattern", { ...valid, allowedHosts: ["*.stripe.com"] }, ["allowedHosts", 0], /a pattern such as \*\.example\.com is not supported/],
			["a scheme", { ...valid, allowedHosts: ["https://api.stripe.com"] }, ["allowedHosts", 0], /without a scheme/],
			["the scheme the secret is never sent over", { ...valid, allowedHosts: ["http://api.stripe.com"] }, ["allowedHosts", 0], /https only/],
			["a path", { ...valid, allowedHosts: ["api.stripe.com/v1"] }, ["allowedHosts", 0], /without a path/],
			["a port that is none", { ...valid, allowedHosts: ["api.stripe.com:0"] }, ["allowedHosts", 0], /port/i],
			["a user before the host", { ...valid, allowedHosts: ["me@api.stripe.com"] }, ["allowedHosts", 0], /without a user/],
			["a second host that is no host", { ...valid, allowedHosts: ["api.stripe.com", "files stripe com"] }, ["allowedHosts", 1], /space/],
			// The secret: 8 to 4,096 characters a header can carry (decision F27).
			["no secret", { ...valid, secret: undefined }, ["secret"], /Secret is required/],
			["a secret of 7 characters", { ...valid, secret: "Zq9!xW3" }, ["secret"], /at least 8 characters/],
			["a secret of 4,097 characters", { ...valid, secret: "Zq9!xW3k".repeat(512) + "x" }, ["secret"], /at most 4,096 characters/],
			["a secret with a tab", { ...valid, secret: "Zq9!xW3k\tZq9!xW3k" }, ["secret"], /printable ASCII/],
			["a secret with a line break", { ...valid, secret: "Zq9!xW3k\nZq9!xW3k" }, ["secret"], /printable ASCII/],
			["a secret with an accented letter", { ...valid, secret: "Zq9!xW3k-é" }, ["secret"], /printable ASCII/],
			["a secret that begins with a space", { ...valid, secret: " Zq9!xW3k" }, ["secret"], /begin or end with a space/],
			["a secret that ends with a space", { ...valid, secret: "Zq9!xW3k " }, ["secret"], /begin or end with a space/],
			["a secret that is no text", { ...valid, secret: 1234567890 }, ["secret"], /string/],
			// Nothing else: the server decides the kind, the id, and the owner.
			["a kind", { ...valid, kind: "apiKey" }, [], /Unrecognized key.*kind/],
			["an id", { ...valid, id: id(1) }, [], /Unrecognized key.*id/],
			["an owner", { ...valid, ownerId: id(2) }, [], /Unrecognized key.*ownerId/],
		];

		it.each(refused)("refuses %s", async (_, body, path, message) => {
			const res = await send(app, SESSION, "post", "/api/credentials", body);

			expect(res.status).toBe(400);
			expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
			expect(res.body.details).toContainEqual({ path, message: expect.stringMatching(message) });
			const secret = secretOf(body);
			if (secret !== null) expect(res.text).not.toContain(secret.trim());
		});

		it("names every host that is no host, by its place in the list", async () => {
			const res = await send(app, SESSION, "post", "/api/credentials", { ...valid, allowedHosts: ["*.stripe.com", "api.stripe.com", "https://files.stripe.com"] });

			expect(res.status).toBe(400);
			expect(res.body.details).toEqual([
				{ path: ["allowedHosts", 0], message: expect.stringMatching(/pattern/) },
				{ path: ["allowedHosts", 2], message: expect.stringMatching(/scheme/) },
			]);
		});
	});

	describe("PATCH /api/credentials/:id", () => {
		const refused: [string, object, (string | number)[], RegExp][] = [
			["an empty body", {}, ["secret"], /Secret is required/],
			// Decision C8: the hosts are sealed in with the secret, and the API cannot open what it stored.
			["hosts without the secret", { allowedHosts: ["api.stripe.com"] }, ["secret"], /changing the hosts needs the secret again/],
			// Decision C9: workflows refer to the name.
			["a name", { secret: NEW_SECRET, name: "stripe_test" }, ["name"], /name cannot be changed/],
			["the name it has", { secret: NEW_SECRET, name: "stripe_live" }, ["name"], /name cannot be changed/],
			["a kind", { secret: NEW_SECRET, kind: "apiKey" }, [], /Unrecognized key.*kind/],
			["a secret of 7 characters", { secret: "Zq9!xW3" }, ["secret"], /at least 8 characters/],
			["a secret with a line break", { secret: "Zq9!xW3k\nZq9!xW3k" }, ["secret"], /printable ASCII/],
			["an empty list of hosts", { secret: NEW_SECRET, allowedHosts: [] }, ["allowedHosts"], /at least one host/],
			["21 hosts", { secret: NEW_SECRET, allowedHosts: Array.from({ length: 21 }, (_, n) => `h${n}.example.com`) }, ["allowedHosts"], /at most 20 hosts/],
			["a pattern", { secret: NEW_SECRET, allowedHosts: ["*.stripe.com"] }, ["allowedHosts", 0], /pattern/],
			["a scheme", { secret: NEW_SECRET, allowedHosts: ["api.stripe.com", "https://api.stripe.com"] }, ["allowedHosts", 1], /scheme/],
		];

		it.each(refused)("refuses %s", async (_, body, path, message) => {
			const res = await send(app, SESSION, "patch", `/api/credentials/${id(1)}`, body);

			expect(res.status).toBe(400);
			expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
			expect(res.body.details).toContainEqual({ path, message: expect.stringMatching(message) });
			const secret = secretOf(body);
			if (secret !== null) expect(res.text).not.toContain(secret);
		});
	});
});

// Decisions C6 and F27: the API seals and never opens.
describe("the API's own code", () => {
	const dir = fileURLToPath(new URL("..", import.meta.url));
	const files = readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
		.map((entry) => entry.name);

	it("is every file beside this folder, the one of the credential routes among them", () => {
		expect(files).toEqual(expect.arrayContaining(["config.ts", "credentials.ts", "main.ts"]));
	});

	it("imports nothing that opens a secret, and names no private key", () => {
		for (const file of files) {
			const source = readFileSync(join(dir, file), "utf8");

			expect(source, file).not.toMatch(/@tinyflow\/credentials\/open/);
			expect(source, file).not.toMatch(/CREDENTIALS_PRIVATE_KEY|readOpeningKey|generateKeyPair|privateDecrypt|createPrivateKey|createDecipheriv/);
		}
	});

	it("gets no way to open from the entry it does import", async () => {
		const entry = await import("@tinyflow/credentials");

		expect(Object.keys(entry)).toContain("seal");
		expect(Object.keys(entry).filter((name) => /open|private|decrypt|unwrap|keypair/i.test(name))).toEqual([]);
	});
});

interface CredentialRow {
	id: string;
	owner_id: string;
	kind: CredentialKind;
	name: string;
	allowed_hosts: string[];
	key_id: string;
	encrypted_secret: Buffer;
	created_at: Date;
	updated_at: Date;
}

describe.skipIf(!url)("credential routes", () => {
	let t: TestDatabase;
	let app: Express;
	let alice: TestUser;
	let bob: TestUser;

	/** The row as the owner of the tables reads it: the API's role cannot. */
	const rowOf = async (credentialId: string): Promise<CredentialRow> => {
		const result = await t.pool.query<CredentialRow>("SELECT * FROM credentials WHERE id = $1", [credentialId]);
		if (result.rows.length !== 1) throw new Error(`Expected the credential ${credentialId} to be stored`);
		return result.rows[0];
	};
	const count = async (): Promise<number> => (await t.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM credentials")).rows[0].n;

	/** What the worker will do with a row: open it with the private key, for the row as it stands. */
	const opened = (row: CredentialRow, key: OpeningKey = keys.opening, change: Partial<CredentialRow> = {}) => {
		const { id: credentialId, owner_id: ownerId, name, kind, allowed_hosts: allowedHosts } = { ...row, ...change };
		return open(key, { id: credentialId, ownerId, name, kind, allowedHosts }, { keyId: row.key_id, encryptedSecret: row.encrypted_secret });
	};

	const create = async (user: TestUser, body: object, on: Express = app): Promise<CredentialMetadata> => {
		const res = await send(on, user.cookie, "post", "/api/credentials", body);
		expect(res.status, res.text).toBe(201);
		return res.body as CredentialMetadata;
	};
	const stripe = { name: "stripe_live", allowedHosts: ["api.stripe.com"], secret: SECRET };

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		({ app, alice, bob } = await makeDatabaseTestApp(t, { credentialsKey: keys.sealing }));
	});

	afterAll(async () => {
		await t?.destroy();
	});

	beforeEach(async () => {
		await t.pool.query("DELETE FROM credentials");
	});

	describe("POST /api/credentials", () => {
		it("stores the credential and answers 201 with everything about it but the secret", async () => {
			const res = await send(app, alice.cookie, "post", "/api/credentials", stripe);

			expect(res.status).toBe(201);
			const created = CredentialMetadataSchema.strict().parse(res.body);
			expect(created).toEqual({ id: expect.any(String), name: "stripe_live", kind: "apiKey", allowedHosts: ["api.stripe.com"], createdAt: expect.any(String), updatedAt: created.createdAt });
			expect(res.text).not.toContain(SECRET);

			const row = await rowOf(created.id);
			expect(row).toMatchObject({ owner_id: alice.id, name: "stripe_live", kind: "apiKey", allowed_hosts: ["api.stripe.com"], key_id: keys.sealing.keyId });
		});

		it("seals the secret: the row holds it for the private key and for nobody else", async () => {
			const created = await create(alice, stripe);

			const row = await rowOf(created.id);

			expect(row.encrypted_secret.includes(Buffer.from(SECRET))).toBe(false);
			expect(opened(row)).toEqual({ apiKey: SECRET });
			// Decision C1: sealed for this row. Under another id, owner, name, or host it does not open.
			for (const change of [{ id: UNKNOWN_ID }, { owner_id: bob.id }, { name: "stripe_test" }, { allowed_hosts: ["evil.example.com"] }]) {
				expect(() => opened(row, keys.opening, change), Object.keys(change)[0]).toThrow(expect.objectContaining({ code: "CREDENTIAL_UNREADABLE" }));
			}
		});

		it("stores the hosts the way a request names them: lower case, no port for 443, each once, in the order given", async () => {
			const created = await create(alice, { ...stripe, allowedHosts: ["API.Stripe.com:443", "files.stripe.com:8443", "api.stripe.com", "localhost:9000", "[2001:db8::1]"] });

			expect(created.allowedHosts).toEqual(["api.stripe.com", "files.stripe.com:8443", "localhost:9000", "[2001:db8::1]"]);
			const row = await rowOf(created.id);
			expect(row.allowed_hosts).toEqual(created.allowedHosts);
			expect(opened(row)).toEqual({ apiKey: SECRET });
		});

		it.each(["a", "_", "_private", "Stripe_Live2", "a".repeat(64)])("takes the name %s", async (name) => {
			const created = await create(alice, { ...stripe, name });

			expect(created.name).toBe(name);
		});

		it.each(["12345678", "x".repeat(4096), "Bearer abc def", "p@ss w0rd!~#$%^&*()[]{}<>'\"\\"])("takes a secret within the bounds and gives it back to the private key as it was (%#)", async (secret) => {
			const created = await create(alice, { ...stripe, secret });

			expect(opened(await rowOf(created.id))).toEqual({ apiKey: secret });
		});

		it("takes 20 hosts", async () => {
			const allowedHosts = Array.from({ length: 20 }, (_, n) => `h${n}.example.com`);

			expect((await create(alice, { ...stripe, allowedHosts })).allowedHosts).toEqual(allowedHosts);
		});

		// Decision C9.
		it("answers 409 CREDENTIAL_NAME_TAKEN for a name the user has, and leaves the first one as it is", async () => {
			const first = await create(alice, stripe);

			const res = await send(app, alice.cookie, "post", "/api/credentials", { ...stripe, allowedHosts: ["evil.example.com"], secret: NEW_SECRET });

			expect(res.status).toBe(409);
			expect(ApiErrorResponseSchema.parse(res.body)).toEqual({ error: expect.stringMatching(/stripe_live/), code: "CREDENTIAL_NAME_TAKEN" });
			expect(res.text).not.toContain(NEW_SECRET);
			expect(await count()).toBe(1);
			expect(opened(await rowOf(first.id))).toEqual({ apiKey: SECRET });
		});

		it("tells names apart by their capitals, and lets another user have the same name", async () => {
			await create(alice, stripe);

			await create(alice, { ...stripe, name: "Stripe_Live" });
			const ofBob = await create(bob, stripe);

			expect((await rowOf(ofBob.id)).owner_id).toBe(bob.id);
			expect(await count()).toBe(3);
		});

		it("seals two credentials with one secret differently", async () => {
			const one = await rowOf((await create(alice, stripe)).id);
			const two = await rowOf((await create(alice, { ...stripe, name: "stripe_copy" })).id);

			expect(one.encrypted_secret.equals(two.encrypted_secret)).toBe(false);
			expect(one.key_id).toBe(two.key_id);
		});
	});

	describe("GET /api/credentials", () => {
		it("lists the user's credentials by name, without a secret, and no other user's", async () => {
			await create(alice, { ...stripe, name: "stripe_live" });
			await create(alice, { name: "github", allowedHosts: ["api.github.com", "uploads.github.com:8443"], secret: NEW_SECRET });
			await create(bob, { ...stripe, name: "of_bob" });

			const res = await send(app, alice.cookie, "get", "/api/credentials");

			expect(res.status).toBe(200);
			const { credentials } = CredentialListResponseSchema.parse(res.body);
			expect(credentials.map((entry) => entry.name)).toEqual(["github", "stripe_live"]);
			expect(credentials[0]).toMatchObject({ kind: "apiKey", allowedHosts: ["api.github.com", "uploads.github.com:8443"] });
			expect(Object.keys(res.body.credentials[0]).sort()).toEqual(["allowedHosts", "createdAt", "id", "kind", "name", "updatedAt"]);
			expect(res.text).not.toContain(SECRET);
			expect(res.text).not.toContain(NEW_SECRET);
		});

		it("answers an empty list for a user without one", async () => {
			await create(bob, stripe);

			const res = await send(app, alice.cookie, "get", "/api/credentials");

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ credentials: [] });
		});
	});

	describe("PATCH /api/credentials/:id", () => {
		it("replaces the secret and keeps the hosts", async () => {
			const created = await create(alice, { ...stripe, allowedHosts: ["api.stripe.com", "files.stripe.com:8443"] });
			const before = await rowOf(created.id);

			const res = await send(app, alice.cookie, "patch", `/api/credentials/${created.id}`, { secret: NEW_SECRET });

			expect(res.status).toBe(200);
			const updated = CredentialMetadataSchema.strict().parse(res.body);
			expect(updated).toEqual({ ...created, updatedAt: expect.any(String) });
			expect(res.text).not.toContain(NEW_SECRET);

			const row = await rowOf(created.id);
			expect(opened(row)).toEqual({ apiKey: NEW_SECRET });
			expect(row).toMatchObject({ owner_id: alice.id, name: "stripe_live", allowed_hosts: ["api.stripe.com", "files.stripe.com:8443"], created_at: before.created_at });
			expect(row.encrypted_secret.equals(before.encrypted_secret)).toBe(false);
			expect(row.updated_at.getTime()).toBeGreaterThanOrEqual(before.updated_at.getTime());
			expect((await t.pool.query("SELECT updated_at > created_at AS later FROM credentials WHERE id = $1", [created.id])).rows).toEqual([{ later: true }]);
		});

		// Decision C8.
		it("replaces the hosts together with the secret, and seals the secret for the new hosts", async () => {
			const created = await create(alice, stripe);

			const res = await send(app, alice.cookie, "patch", `/api/credentials/${created.id}`, { secret: NEW_SECRET, allowedHosts: ["API.Stripe.com", "eu.stripe.com:8443"] });

			expect(res.status).toBe(200);
			expect(res.body.allowedHosts).toEqual(["api.stripe.com", "eu.stripe.com:8443"]);
			const row = await rowOf(created.id);
			expect(row.allowed_hosts).toEqual(["api.stripe.com", "eu.stripe.com:8443"]);
			expect(opened(row)).toEqual({ apiKey: NEW_SECRET });
			expect(() => opened(row, keys.opening, { allowed_hosts: ["api.stripe.com"] })).toThrow();
		});

		it("takes the secret it has again, with other hosts", async () => {
			const created = await create(alice, stripe);

			const res = await send(app, alice.cookie, "patch", `/api/credentials/${created.id}`, { secret: SECRET, allowedHosts: ["eu.stripe.com"] });

			expect(res.status).toBe(200);
			expect(opened(await rowOf(created.id))).toEqual({ apiKey: SECRET });
		});

		it("writes nothing for a body it refuses", async () => {
			const created = await create(alice, stripe);
			const before = await rowOf(created.id);

			for (const body of [{ allowedHosts: ["evil.example.com"] }, { secret: NEW_SECRET, name: "renamed" }, { secret: NEW_SECRET, allowedHosts: ["*.stripe.com"] }]) {
				expect((await send(app, alice.cookie, "patch", `/api/credentials/${created.id}`, body)).status).toBe(400);
			}

			expect(await rowOf(created.id)).toEqual(before);
		});

		it("answers 404 for a credential that does not exist and for another user's, and leaves that one as it is", async () => {
			const ofBob = await create(bob, stripe);
			const before = await rowOf(ofBob.id);

			for (const credentialId of [UNKNOWN_ID, ofBob.id]) {
				const res = await send(app, alice.cookie, "patch", `/api/credentials/${credentialId}`, { secret: NEW_SECRET, allowedHosts: ["evil.example.com"] });

				expect(res.status).toBe(404);
				expect(res.body).toEqual(NOT_FOUND);
			}
			expect(await rowOf(ofBob.id)).toEqual(before);
		});
	});

	describe("DELETE /api/credentials/:id", () => {
		it("removes the credential and answers 204 without a body", async () => {
			const kept = await create(alice, { ...stripe, name: "kept" });
			const gone = await create(alice, stripe);

			const res = await send(app, alice.cookie, "delete", `/api/credentials/${gone.id}`);

			expect(res.status).toBe(204);
			expect(res.text).toBe("");
			expect((await send(app, alice.cookie, "get", "/api/credentials")).body.credentials.map((entry: CredentialMetadata) => entry.id)).toEqual([kept.id]);
			expect(await count()).toBe(1);
		});

		it("answers 404 the second time, for a credential that does not exist, and for another user's, which stays", async () => {
			const own = await create(alice, stripe);
			const ofBob = await create(bob, stripe);
			await send(app, alice.cookie, "delete", `/api/credentials/${own.id}`);

			for (const credentialId of [own.id, UNKNOWN_ID, ofBob.id]) {
				const res = await send(app, alice.cookie, "delete", `/api/credentials/${credentialId}`);

				expect(res.status).toBe(404);
				expect(res.body).toEqual(NOT_FOUND);
			}
			expect(opened(await rowOf(ofBob.id))).toEqual({ apiKey: SECRET });
		});

		it("frees the name: the user can make a credential of it again, under a new id", async () => {
			const first = await create(alice, stripe);
			await send(app, alice.cookie, "delete", `/api/credentials/${first.id}`);

			const second = await create(alice, { ...stripe, secret: NEW_SECRET });

			expect(second.id).not.toBe(first.id);
			expect(opened(await rowOf(second.id))).toEqual({ apiKey: NEW_SECRET });
		});
	});

	// Decision C6.
	describe("what the API keeps to itself", () => {
		it("cannot read the secret it stored, sealed as it is: its role is refused the column", async () => {
			const created = await create(alice, stripe);

			const client = await t.api.pool.connect();
			try {
				for (const sql of ["SELECT encrypted_secret FROM credentials WHERE id = $1", "SELECT * FROM credentials WHERE id = $1", "DELETE FROM credentials WHERE id = $1 RETURNING *"]) {
					await client.query("BEGIN");
					await client.query("SELECT set_config('tinyflow.user_id', $1, true)", [alice.id]);
					await expect(client.query(sql, [created.id]), sql).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
					await client.query("ROLLBACK");
				}
				// The row is there for it, without that column.
				await client.query("BEGIN");
				await client.query("SELECT set_config('tinyflow.user_id', $1, true)", [alice.id]);
				expect((await client.query("SELECT name FROM credentials WHERE id = $1", [created.id])).rows).toEqual([{ name: "stripe_live" }]);
				await client.query("ROLLBACK");
			} finally {
				client.release();
			}
		});

		it("puts no secret into a response or a log line, whatever becomes of the request", async () => {
			const logged: string[] = [];
			for (const method of ["log", "info", "warn", "error", "debug"] as const) {
				vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
					logged.push(parts.map((part) => (typeof part === "string" ? part : inspect(part, { depth: null }))).join(" "));
				});
			}
			// An app whose database refuses every statement on the table: the worker's role has no privilege there.
			const broken = (await makeDatabaseTestApp(t, { credentialsKey: keys.sealing, store: t.worker.db, users: { alice, bob } })).app;
			const secrets = [SECRET, NEW_SECRET, "Zq9!xW3k\tZq9!xW3k", "Zq9!xW3"];

			const created = await send(app, alice.cookie, "post", "/api/credentials", stripe);
			const responses = [
				created,
				await send(app, alice.cookie, "post", "/api/credentials", stripe),
				await send(app, alice.cookie, "post", "/api/credentials", { ...stripe, name: "other", allowedHosts: ["*.stripe.com"] }),
				await send(app, alice.cookie, "post", "/api/credentials", { ...stripe, name: "other", secret: secrets[2] }),
				await send(app, alice.cookie, "post", "/api/credentials", { ...stripe, name: "other", secret: secrets[3] }),
				await send(app, alice.cookie, "post", "/api/credentials", { ...stripe, name: "other", secrets: SECRET }),
				await send(app, alice.cookie, "get", "/api/credentials"),
				await send(app, alice.cookie, "patch", `/api/credentials/${created.body.id}`, { secret: NEW_SECRET }),
				await send(app, alice.cookie, "patch", `/api/credentials/${created.body.id}`, { secret: NEW_SECRET, name: SECRET }),
				await send(app, alice.cookie, "patch", `/api/credentials/${UNKNOWN_ID}`, { secret: NEW_SECRET }),
				await send(app, bob.cookie, "patch", `/api/credentials/${created.body.id}`, { secret: NEW_SECRET }),
				await send(app, alice.cookie, "delete", `/api/credentials/${created.body.id}`),
				await send(broken, alice.cookie, "post", "/api/credentials", { ...stripe, name: "refused" }),
				await send(broken, alice.cookie, "patch", `/api/credentials/${UNKNOWN_ID}`, { secret: NEW_SECRET }),
			];

			expect(responses.map((res) => res.status)).toEqual([201, 409, 400, 400, 400, 400, 200, 200, 400, 404, 404, 204, 500, 500]);
			for (const res of responses) {
				for (const secret of secrets) expect(res.text).not.toContain(secret);
			}
			// The two the database refused were logged, as every failure of the server is.
			expect(logged.filter((line) => line.includes("Unhandled error"))).toHaveLength(2);
			for (const line of logged) {
				for (const secret of secrets) expect(line).not.toContain(secret);
			}
		});
	});

	// Decision F26.
	describe("the key", () => {
		it("is needed for every route: without one, a user's credential is neither shown, changed, nor removed", async () => {
			const created = await create(alice, stripe);
			const before = await rowOf(created.id);
			const withoutKey = (await makeDatabaseTestApp(t, { users: { alice, bob } })).app;

			for (const { method, path, body } of routes) {
				const res = await send(withoutKey, alice.cookie, method, path(created.id), body);

				expect(res.status).toBe(503);
				expect(res.body.code).toBe("CREDENTIALS_NOT_CONFIGURED");
			}
			expect(await count()).toBe(1);
			expect(await rowOf(created.id)).toEqual(before);
		});

		it("seals for the key the API has now when a secret is replaced, whatever key the row was sealed for", async () => {
			const next = makeCredentialKeys();
			const created = await create(alice, stripe);
			// The API after its key was replaced, with the same users.
			const after = (await makeDatabaseTestApp(t, { credentialsKey: next.sealing, users: { alice, bob } })).app;

			// What was sealed for the old key is still listed: only the worker would notice.
			expect((await send(after, alice.cookie, "get", "/api/credentials")).body.credentials).toEqual([created]);

			const res = await send(after, alice.cookie, "patch", `/api/credentials/${created.id}`, { secret: NEW_SECRET });

			expect(res.status).toBe(200);
			const row = await rowOf(created.id);
			expect(row.key_id).toBe(next.sealing.keyId);
			expect(row.key_id).not.toBe(keys.sealing.keyId);
			expect(opened(row, next.opening)).toEqual({ apiKey: NEW_SECRET });
			expect(() => opened(row, keys.opening)).toThrow(expect.objectContaining({ code: "CREDENTIAL_KEY_MISMATCH" }));
		});
	});
});
