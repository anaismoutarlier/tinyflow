import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createHmac, createHash } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { createTestDatabase, type TestDatabase } from "@tinyflow/database/testing";
import {
	ApiErrorResponseSchema,
	RunStartResponseSchema,
	WebhookSecretResponseSchema,
	WebhookTokenResponseSchema,
	WorkflowMetadataSchema,
	type WorkflowDefinition,
	type WorkflowNode,
} from "@tinyflow/schemas";
import { SESSION, definition, edge, id, makeDatabaseTestApp, makeTestApp, node, type TestUser } from "./test-helpers.js";

// The webhook trigger (decisions F31 to F33): the token and the secret of a
// workflow, the switch, and the receiver, which has no session. The database
// tests are skipped unless TEST_DATABASE_URL points at a disposable server.
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = id(404);
const NOT_FOUND = { error: "Not found", code: "NOT_FOUND" };
const WORKFLOW_NOT_FOUND = { error: "Workflow not found", code: "NOT_FOUND" };
/** A token as the API makes one: 32 random bytes in base64url. */
const A_TOKEN = "A".repeat(43);
const HOOK = (token: string) => `/api/hooks/${token}`;
const MAX_BODY_BYTES = 256 * 1024;

type Method = "get" | "post" | "put" | "patch" | "delete";

function send(app: Express, cookie: string | null, method: Method, path: string, body?: unknown): request.Test {
	const req = request(app)[method](path);
	if (cookie !== null) req.set("Cookie", cookie);
	return body === undefined ? req : req.send(body as object);
}

/** A webhook request: raw text, so that what is signed is what is sent. */
function hook(app: Express, token: string, body: string | null, headers: Record<string, string> = {}, query = ""): request.Test {
	const req = request(app).post(`${HOOK(token)}${query}`);
	for (const [name, value] of Object.entries(headers)) req.set(name, value);
	if (body === null) return req;
	return req.set("Content-Type", "application/json").send(body);
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const sign = (secret: string, body: string, encoding: "hex" | "base64" = "hex"): string => createHmac("sha256", secret).update(body).digest(encoding);

/** trigger (webhook, with this config) → end, as the draft of `workflowId`. */
function webhookDraft(workflowId: string, config: Record<string, unknown> = {}): WorkflowDefinition {
	return { ...definition([node(1, "webhookTrigger", { config }), node(2, "end")], [edge(1, 1, 2)]), id: workflowId };
}
const manualDraft = (workflowId: string): WorkflowDefinition => ({ ...definition([node(1, "manualTrigger"), node(2, "end")], [edge(1, 1, 2)]), id: workflowId });

describe("the webhook routes, before the database", () => {
	const routes: { name: string; method: Method; path: (workflowId: string) => string; body?: unknown }[] = [
		{ name: "POST /api/workflows/:id/webhook-token", method: "post", path: (workflowId) => `/api/workflows/${workflowId}/webhook-token` },
		{ name: "PUT /api/workflows/:id/webhook-secret", method: "put", path: (workflowId) => `/api/workflows/${workflowId}/webhook-secret`, body: {} },
		{ name: "DELETE /api/workflows/:id/webhook-secret", method: "delete", path: (workflowId) => `/api/workflows/${workflowId}/webhook-secret` },
	];
	const app = makeTestApp().app;

	it.each(routes)("$name requires a session", async ({ method, path, body }) => {
		const res = await send(app, null, method, path(id(1)), body);

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Authentication required", code: "UNAUTHENTICATED" });
	});

	it.each(routes)("$name answers an id that is not a UUID like a workflow that does not exist", async ({ method, path, body }) => {
		const res = await send(app, SESSION, method, path("42"), body);

		expect(res.status).toBe(404);
		expect(res.body.code).toBe("NOT_FOUND");
	});

	it.each([
		["a secret that is too short", { secret: "s".repeat(15) }, ["secret"]],
		["a secret that is too long", { secret: "s".repeat(257) }, ["secret"]],
		["a secret with a line break", { secret: `${"s".repeat(16)}\n` }, ["secret"]],
		["a key it does not know", { generate: true }, []],
		["an array", [], []],
	])("PUT /api/workflows/:id/webhook-secret with %s is a 400 that says where", async (_label, body, path) => {
		const res = await send(app, SESSION, "put", `/api/workflows/${id(1)}/webhook-secret`, body);

		expect(res.status).toBe(400);
		expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
		expect(res.body).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
		expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
	});

	it("POST /api/workflows/:id/webhook-token takes no body", async () => {
		const res = await send(app, SESSION, "post", `/api/workflows/${id(1)}/webhook-token`, { token: "mine" });

		expect(res.status).toBe(400);
		expect(res.body.code).toBe("VALIDATION_FAILED");
	});
});

describe("POST /api/hooks/:webhookToken, before the database", () => {
	/** A store that knows one token and records what it was asked. */
	function storeWith(known: string | null) {
		const lookups: string[] = [];
		const store = {
			lookups,
			async lookupWebhook(hash: string) {
				lookups.push(hash);
				return known !== null && hash === sha256(known) ? { workflowId: id(1), ownerId: id(700), signingSecret: null } : null;
			},
			async startWebhookRun() {
				return { status: "not_published" };
			},
		};
		return { store, app: makeTestApp(undefined, { store: store as never }).app };
	}

	it("needs no session", async () => {
		const { app } = storeWith(null);

		const res = await hook(app, A_TOKEN, "{}");

		expect(res.status).toBe(404);
		expect(res.body.code).not.toBe("UNAUTHENTICATED");
	});

	it.each(["short", "A".repeat(42), "A".repeat(44), `${"A".repeat(42)}=`, `${"A".repeat(42)}/`, "a".repeat(43).replace("a", "ä")])("answers 404 for %s, which is no token, without asking the store", async (token) => {
		const { app, store } = storeWith(null);

		const res = await hook(app, encodeURIComponent(token), "{}");

		expect(res.status).toBe(404);
		expect(res.body).toEqual(NOT_FOUND);
		expect(store.lookups).toEqual([]);
	});

	it("answers 404 for a token nobody has, asking the store for its hash and never for the token", async () => {
		const { app, store } = storeWith(A_TOKEN);

		const res = await hook(app, "B".repeat(43), "{}");

		expect(res.status).toBe(404);
		expect(res.body).toEqual(NOT_FOUND);
		expect(store.lookups).toEqual([sha256("B".repeat(43))]);
	});

	it("answers 415 for a body that is not JSON, before the token is looked up", async () => {
		const { app, store } = storeWith(A_TOKEN);

		const res = await request(app).post(HOOK(A_TOKEN)).set("Content-Type", "text/plain").send("hello");

		expect(res.status).toBe(415);
		expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
		expect(store.lookups).toEqual([]);
	});

	it("answers 400 for a body that is not valid JSON", async () => {
		const { app } = storeWith(A_TOKEN);

		const res = await hook(app, A_TOKEN, "{ not json");

		expect(res.status).toBe(400);
		expect(res.body.code).toBe("MALFORMED_JSON");
	});

	it("answers 413 for a body larger than 256 KB (decision F33)", async () => {
		const { app } = storeWith(A_TOKEN);

		const res = await hook(app, A_TOKEN, `{"pad":"${"x".repeat(MAX_BODY_BYTES)}"}`);

		expect(res.status).toBe(413);
		expect(res.body.code).toBe("PAYLOAD_TOO_LARGE");
	});

	it("answers 409 NOT_PUBLISHED for a token whose workflow has no version", async () => {
		const { app } = storeWith(A_TOKEN);

		const res = await hook(app, A_TOKEN, "{}");

		expect(res.status).toBe(409);
		expect(res.body.code).toBe("NOT_PUBLISHED");
	});
});

describe.skipIf(!url)("webhooks", () => {
	let t: TestDatabase;
	let app: Express;
	let alice: TestUser;
	let bob: TestUser;

	const as = (user: TestUser, method: Method, path: string, body?: unknown) => send(app, user.cookie, method, `/api${path}`, body);

	/** A workflow of this user whose draft is published once. */
	async function published(user: TestUser, draft: (workflowId: string) => WorkflowDefinition = webhookDraft, name = "Orders"): Promise<string> {
		const created = await as(user, "post", "/workflows", { name, definition: draft(id(900)) });
		expect(created.status, created.text).toBe(201);
		const publish = await as(user, "post", `/workflows/${created.body.id}/publish`);
		expect(publish.status, publish.text).toBe(201);
		return created.body.id;
	}
	async function tokenOf(user: TestUser, workflowId: string): Promise<string> {
		const res = await as(user, "post", `/workflows/${workflowId}/webhook-token`);
		expect(res.status, res.text).toBe(201);
		return res.body.token;
	}
	const workflow = async (user: TestUser, workflowId: string) => (await as(user, "get", `/workflows/${workflowId}`)).body;
	const runRow = async (runId: string) => (await t.pool.query("SELECT owner_id, trigger_source, status, trigger_payload_json FROM runs WHERE id = $1", [runId])).rows[0];
	const runCount = async (workflowId: string): Promise<number> => (await t.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM runs WHERE workflow_id = $1", [workflowId])).rows[0].n;
	const webhookRow = async (workflowId: string) => (await t.pool.query("SELECT token_hash, signing_secret, secret_set_at FROM webhooks WHERE workflow_id = $1", [workflowId])).rows[0];

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		({ app, alice, bob } = await makeDatabaseTestApp(t));
	});

	afterAll(async () => {
		await t?.destroy();
	});

	beforeEach(async () => {
		await t.pool.query("TRUNCATE workflows CASCADE");
	});

	describe("POST /api/workflows/:id/webhook-token", () => {
		it("makes the token, shows it once, and stores its hash only", async () => {
			const workflowId = await published(alice);

			const res = await as(alice, "post", `/workflows/${workflowId}/webhook-token`);

			expect(res.status).toBe(201);
			const made = WebhookTokenResponseSchema.strict().parse(res.body);
			expect(made.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
			expect(made.rotatedAt).toBe(made.createdAt);
			const row = await webhookRow(workflowId);
			expect(row.token_hash).toBe(sha256(made.token));
			expect(row.token_hash).not.toContain(made.token.slice(0, 10));

			const record = WorkflowMetadataSchema.strict().parse(await workflow(alice, workflowId));
			expect(record.webhook).toEqual({ createdAt: made.createdAt, rotatedAt: made.rotatedAt, hasSecret: false });
			expect(JSON.stringify(record)).not.toContain(made.token);
		});

		it("makes a new token the second time, and the old one stops working at once", async () => {
			const workflowId = await published(alice);
			const first = await tokenOf(alice, workflowId);
			expect((await hook(app, first, "{}")).status).toBe(202);

			const second = await tokenOf(alice, workflowId);

			expect(second).not.toBe(first);
			expect((await hook(app, first, "{}")).status).toBe(404);
			expect((await hook(app, second, "{}")).status).toBe(202);
			expect((await workflow(alice, workflowId)).webhook.rotatedAt >= (await workflow(alice, workflowId)).webhook.createdAt).toBe(true);
		});

		it("answers 404 for another user's workflow and for one that does not exist", async () => {
			const ofBob = await published(bob);

			for (const workflowId of [ofBob, UNKNOWN_ID]) {
				const res = await as(alice, "post", `/workflows/${workflowId}/webhook-token`);
				expect(res.status).toBe(404);
				expect(res.body).toEqual(WORKFLOW_NOT_FOUND);
			}
			expect(await webhookRow(ofBob)).toBeUndefined();
		});

		it("works for a workflow without a version and for an archived one: the token is not the start", async () => {
			const created = await as(alice, "post", "/workflows", { name: "Draft only" });
			expect((await as(alice, "post", `/workflows/${created.body.id}/webhook-token`)).status).toBe(201);
			await as(alice, "patch", `/workflows/${created.body.id}`, { archived: true });
			expect((await as(alice, "post", `/workflows/${created.body.id}/webhook-token`)).status).toBe(201);
		});
	});

	describe("PUT and DELETE /api/workflows/:id/webhook-secret (decision F32)", () => {
		it("needs a token first: 409 WEBHOOK_NOT_CREATED", async () => {
			const workflowId = await published(alice);

			const res = await as(alice, "put", `/workflows/${workflowId}/webhook-secret`, { secret: "a secret of sixteen" });

			expect(res.status).toBe(409);
			expect(res.body.code).toBe("WEBHOOK_NOT_CREATED");
		});

		it("stores the user's secret and answers when it was set, without repeating it", async () => {
			const workflowId = await published(alice);
			await tokenOf(alice, workflowId);

			const res = await as(alice, "put", `/workflows/${workflowId}/webhook-secret`, { secret: "a secret of sixteen" });

			expect(res.status).toBe(200);
			expect(WebhookSecretResponseSchema.strict().parse(res.body)).toEqual({ secretSetAt: expect.any(String) });
			expect(res.text).not.toContain("sixteen");
			expect(await webhookRow(workflowId)).toMatchObject({ signing_secret: "a secret of sixteen" });
			expect((await workflow(alice, workflowId)).webhook.hasSecret).toBe(true);
		});

		it("makes a secret when none is given, shows it once, and stores it", async () => {
			const workflowId = await published(alice);
			await tokenOf(alice, workflowId);

			const res = await as(alice, "put", `/workflows/${workflowId}/webhook-secret`, {});

			expect(res.status).toBe(200);
			const made = WebhookSecretResponseSchema.strict().parse(res.body);
			expect(made.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
			expect((await webhookRow(workflowId)).signing_secret).toBe(made.secret);
			expect(JSON.stringify(await workflow(alice, workflowId))).not.toContain(made.secret as string);
		});

		it("replaces the secret, and removes it with DELETE, also when there is none", async () => {
			const workflowId = await published(alice);
			await tokenOf(alice, workflowId);
			await as(alice, "put", `/workflows/${workflowId}/webhook-secret`, { secret: "a secret of sixteen" });
			await as(alice, "put", `/workflows/${workflowId}/webhook-secret`, { secret: "another one, longer" });
			expect((await webhookRow(workflowId)).signing_secret).toBe("another one, longer");

			const removed = await as(alice, "delete", `/workflows/${workflowId}/webhook-secret`);

			expect(removed.status).toBe(204);
			expect(removed.text).toBe("");
			expect(await webhookRow(workflowId)).toMatchObject({ signing_secret: null, secret_set_at: null });
			expect((await workflow(alice, workflowId)).webhook.hasSecret).toBe(false);
			expect((await as(alice, "delete", `/workflows/${workflowId}/webhook-secret`)).status).toBe(204);
			expect((await as(alice, "delete", `/workflows/${await published(alice, webhookDraft, "No token")}/webhook-secret`)).status).toBe(204);
		});

		it("answers 404 for another user's workflow", async () => {
			const ofBob = await published(bob);
			await tokenOf(bob, ofBob);

			expect((await as(alice, "put", `/workflows/${ofBob}/webhook-secret`, { secret: "a secret of sixteen" })).status).toBe(404);
			expect((await as(alice, "delete", `/workflows/${ofBob}/webhook-secret`)).status).toBe(404);
			expect((await webhookRow(ofBob)).signing_secret).toBeNull();
		});
	});

	describe("the switch: active in PATCH /api/workflows/:id (decision F33)", () => {
		it("is on for a new workflow, goes off and on, and shows in the record and the list", async () => {
			const workflowId = await published(alice);
			expect((await workflow(alice, workflowId)).active).toBe(true);

			const off = await as(alice, "patch", `/workflows/${workflowId}`, { active: false });

			expect(off.status).toBe(200);
			expect(WorkflowMetadataSchema.strict().parse(off.body).active).toBe(false);
			expect((await as(alice, "get", "/workflows")).body.workflows.map((entry: { active: boolean }) => entry.active)).toEqual([false]);
			expect((await as(alice, "patch", `/workflows/${workflowId}`, { active: true, name: "Renamed" })).body).toMatchObject({ active: true, name: "Renamed" });
		});
	});

	describe("POST /api/hooks/:webhookToken", () => {
		it("starts a run of the latest version as the owner, with the request as the trigger's payload, and answers 202", async () => {
			const workflowId = await published(alice);
			const token = await tokenOf(alice, workflowId);

			const res = await hook(app, token, '{"event":"order.paid","id":7}', { "X-Event": "order", Authorization: "Bearer not-for-the-run", Cookie: "session=not-for-the-run" }, "?source=shop&v=2");

			expect(res.status).toBe(202);
			const started = RunStartResponseSchema.strict().parse(res.body);
			expect(started).toEqual({ runId: expect.any(String), status: "queued", mode: "published" });
			const run = await runRow(started.runId);
			expect(run).toMatchObject({ owner_id: alice.id, trigger_source: "webhook", status: "queued" });
			expect(run.trigger_payload_json).toMatchObject({ body: { event: "order.paid", id: 7 }, headers: { "x-event": "order", "content-type": "application/json" }, query: { source: "shop", v: "2" } });
			expect(run.trigger_payload_json.headers).not.toHaveProperty("authorization");
			expect(run.trigger_payload_json.headers).not.toHaveProperty("cookie");
		});

		it("takes a request without a body, and stores null for it", async () => {
			const workflowId = await published(alice);
			const token = await tokenOf(alice, workflowId);

			const res = await hook(app, token, null);

			expect(res.status).toBe(202);
			expect((await runRow(res.body.runId)).trigger_payload_json).toMatchObject({ body: null, query: {} });
		});

		it("gives a delivery that arrives twice one run, 200 the second time, and starts a run for every request without the header", async () => {
			const workflowId = await published(alice, (wid) => webhookDraft(wid, { deliveryIdHeader: "X-GitHub-Delivery" }));
			const token = await tokenOf(alice, workflowId);

			const first = await hook(app, token, "{}", { "X-GitHub-Delivery": "d-1" });
			const again = await hook(app, token, '{"changed":true}', { "x-github-delivery": "d-1" });
			const other = await hook(app, token, "{}", { "X-GitHub-Delivery": "d-2" });
			const without = await hook(app, token, "{}");
			const withoutAgain = await hook(app, token, "{}");

			expect(first.status).toBe(202);
			expect(again.status).toBe(200);
			expect(again.body).toEqual(first.body);
			expect([other.status, without.status, withoutAgain.status]).toEqual([202, 202, 202]);
			expect(await runCount(workflowId)).toBe(4);
		});

		it("starts one run for a delivery that arrives eight times at the same moment", async () => {
			const workflowId = await published(alice, (wid) => webhookDraft(wid, { deliveryIdHeader: "X-Delivery" }));
			const token = await tokenOf(alice, workflowId);

			const results = await Promise.all(Array.from({ length: 8 }, () => hook(app, token, "{}", { "X-Delivery": "same" })));

			expect(results.filter((res) => res.status === 202)).toHaveLength(1);
			expect(results.filter((res) => res.status === 200)).toHaveLength(7);
			expect(new Set(results.map((res) => res.body.runId)).size).toBe(1);
			expect(await runCount(workflowId)).toBe(1);
		});

		describe("the signature (decision F32)", () => {
			const SECRET = "whsec_a_secret_of_some_length";
			const body = '{"event":"order.paid","amount":1250}';

			async function signed(config: Record<string, unknown>, secret: string | null = SECRET): Promise<{ workflowId: string; token: string }> {
				const workflowId = await published(alice, (wid) => webhookDraft(wid, { signature: config }));
				const token = await tokenOf(alice, workflowId);
				if (secret !== null) expect((await as(alice, "put", `/workflows/${workflowId}/webhook-secret`, { secret })).status).toBe(200);
				return { workflowId, token };
			}

			it("accepts a valid signature, hex after a prefix", async () => {
				const { token } = await signed({ header: "X-Hub-Signature-256", prefix: "sha256=" });

				const res = await hook(app, token, body, { "X-Hub-Signature-256": `sha256=${sign(SECRET, body)}` });

				expect(res.status).toBe(202);
				expect((await runRow(res.body.runId)).trigger_payload_json.headers).not.toHaveProperty("x-hub-signature-256");
			});

			it("accepts a valid signature in base64 without a prefix, and in hex of either case", async () => {
				const base64 = await signed({ header: "X-Signature", encoding: "base64" });
				expect((await hook(app, base64.token, body, { "X-Signature": sign(SECRET, body, "base64") })).status).toBe(202);

				const hex = await signed({ header: "X-Signature" });
				expect((await hook(app, hex.token, body, { "X-Signature": sign(SECRET, body).toUpperCase() })).status).toBe(202);
			});

			it.each([
				["a wrong signature", (b: string) => ({ "X-Signature": `sha256=${sign("another secret altogether", b)}` })],
				["a missing header", () => ({})],
				["a missing prefix", (b: string) => ({ "X-Signature": sign(SECRET, b) })],
				["a signature of another length", (b: string) => ({ "X-Signature": `sha256=${sign(SECRET, b).slice(0, 62)}` })],
				["text that is no hex", () => ({ "X-Signature": `sha256=${"z".repeat(64)}` })],
				["an empty value", () => ({ "X-Signature": "" })],
			])("answers 401 INVALID_SIGNATURE for %s, and starts nothing", async (_what, headers) => {
				const { workflowId, token } = await signed({ header: "X-Signature", prefix: "sha256=" });

				const res = await hook(app, token, body, headers(body));

				expect(res.status).toBe(401);
				expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
				expect(res.body.code).toBe("INVALID_SIGNATURE");
				expect(await runCount(workflowId)).toBe(0);
			});

			it("signs the raw body: the same JSON with other spacing does not pass", async () => {
				const { token } = await signed({ header: "X-Signature" });
				const spaced = '{ "event": "order.paid", "amount": 1250 }';

				expect((await hook(app, token, spaced, { "X-Signature": sign(SECRET, body) })).status).toBe(401);
				expect((await hook(app, token, spaced, { "X-Signature": sign(SECRET, spaced) })).status).toBe(202);
			});

			it("refuses every request while a signature is required and no secret is stored", async () => {
				const { workflowId, token } = await signed({ header: "X-Signature" }, null);

				expect((await hook(app, token, body, { "X-Signature": sign("whatever", body) })).status).toBe(401);
				expect((await hook(app, token, body)).status).toBe(401);
				expect(await runCount(workflowId)).toBe(0);
			});

			it("takes a signed request also when a delivery is repeated, and refuses an unsigned repeat", async () => {
				const { token } = await signed({ header: "X-Signature" });
				const workflowWithDelivery = await published(alice, (wid) => webhookDraft(wid, { signature: { header: "X-Signature" }, deliveryIdHeader: "X-Delivery" }), "Two");
				const token2 = await tokenOf(alice, workflowWithDelivery);
				await as(alice, "put", `/workflows/${workflowWithDelivery}/webhook-secret`, { secret: SECRET });
				void token;

				const first = await hook(app, token2, body, { "X-Signature": sign(SECRET, body), "X-Delivery": "d-1" });
				expect(first.status).toBe(202);
				expect((await hook(app, token2, body, { "X-Delivery": "d-1" })).status).toBe(401);
				expect((await hook(app, token2, body, { "X-Signature": sign(SECRET, body), "X-Delivery": "d-1" })).status).toBe(200);
			});
		});

		describe("refusals", () => {
			it("answers 409 WORKFLOW_INACTIVE once the switch is off, and 202 again when it is on", async () => {
				const workflowId = await published(alice);
				const token = await tokenOf(alice, workflowId);
				await as(alice, "patch", `/workflows/${workflowId}`, { active: false });

				const res = await hook(app, token, "{}");

				expect(res.status).toBe(409);
				expect(res.body.code).toBe("WORKFLOW_INACTIVE");
				await as(alice, "patch", `/workflows/${workflowId}`, { active: true });
				expect((await hook(app, token, "{}")).status).toBe(202);
			});

			it("answers 409 WORKFLOW_ARCHIVED for an archived workflow", async () => {
				const workflowId = await published(alice);
				const token = await tokenOf(alice, workflowId);
				await as(alice, "patch", `/workflows/${workflowId}`, { archived: true });

				const res = await hook(app, token, "{}");

				expect(res.status).toBe(409);
				expect(res.body.code).toBe("WORKFLOW_ARCHIVED");
			});

			it("answers 409 NOT_PUBLISHED for a workflow without a version", async () => {
				const created = await as(alice, "post", "/workflows", { name: "Draft only", definition: webhookDraft(id(900)) });
				const token = await tokenOf(alice, created.body.id);

				const res = await hook(app, token, "{}");

				expect(res.status).toBe(409);
				expect(res.body.code).toBe("NOT_PUBLISHED");
			});

			it("answers 409 TRIGGER_NOT_WEBHOOK when the latest version starts by hand", async () => {
				const workflowId = await published(alice, manualDraft);
				const token = await tokenOf(alice, workflowId);

				const res = await hook(app, token, "{}");

				expect(res.status).toBe(409);
				expect(res.body.code).toBe("TRIGGER_NOT_WEBHOOK");
			});

			it("answers 400 for a body PostgreSQL cannot store", async () => {
				const workflowId = await published(alice);
				const token = await tokenOf(alice, workflowId);

				const res = await hook(app, token, '{"text":"a\\u0000b"}');

				expect(res.status).toBe(400);
				expect(res.body.code).toBe("VALIDATION_FAILED");
				expect(await runCount(workflowId)).toBe(0);
			});
		});

		describe("the limits (decision F10)", () => {
			let limited: Express;

			beforeAll(async () => {
				({ app: limited } = await makeDatabaseTestApp(t, { users: { alice, bob }, webhookLimits: { runsPerMinute: 2, maxUnfinishedRuns: 1 } }));
			});

			it("answers 429 RATE_LIMITED with Retry-After once the runs per minute are reached", async () => {
				const workflowId = await published(alice);
				const token = await tokenOf(alice, workflowId);
				await t.pool.query("UPDATE workflows SET id = id");
				expect((await hook(limited, token, "{}")).status).toBe(202);
				// The first run is still unfinished: the cap of one would refuse the second. It is over.
				await t.pool.query("UPDATE runs SET status = 'succeeded', finished_at = NOW() WHERE workflow_id = $1", [workflowId]);
				expect((await hook(limited, token, "{}")).status).toBe(202);
				await t.pool.query("UPDATE runs SET status = 'succeeded', finished_at = NOW() WHERE workflow_id = $1", [workflowId]);

				const res = await hook(limited, token, "{}");

				expect(res.status).toBe(429);
				expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
				expect(res.body.code).toBe("RATE_LIMITED");
				expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
				expect(Number(res.headers["retry-after"])).toBeLessThanOrEqual(60);
				expect(await runCount(workflowId)).toBe(2);
			});

			it("answers 429 RATE_LIMITED with Retry-After while the unfinished runs are at the cap", async () => {
				const workflowId = await published(alice);
				const token = await tokenOf(alice, workflowId);
				expect((await hook(limited, token, "{}")).status).toBe(202);

				const res = await hook(limited, token, "{}");

				expect(res.status).toBe(429);
				expect(res.body.code).toBe("RATE_LIMITED");
				expect(res.headers["retry-after"]).toBe("60");
			});

			it("does not count the runs started by hand", async () => {
				const workflowId = await published(alice, manualDraft);
				for (let n = 0; n < 3; n++) expect((await send(limited, alice.cookie, "post", `/api/workflows/${workflowId}/runs`)).status).toBe(202);
			});
		});

		it("leaves a manual start of a webhook workflow refused, and lets a test run of its draft go (A3)", async () => {
			const workflowId = await published(alice);

			const manual = await as(alice, "post", `/workflows/${workflowId}/runs`);
			const test = await as(alice, "post", `/workflows/${workflowId}/draft/runs`, { payload: { body: { by: "hand" } } });

			expect(manual.status).toBe(409);
			expect(manual.body.code).toBe("TRIGGER_NOT_MANUAL");
			expect(test.status).toBe(202);
			expect((await runRow(test.body.runId)).trigger_source).toBe("test");
		});
	});
});
