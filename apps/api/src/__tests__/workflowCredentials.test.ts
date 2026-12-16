import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Express } from "express";
import request from "supertest";
import { createTestDatabase, type TestDatabase } from "@tinyflow/database/testing";
import { ApiErrorResponseSchema, CredentialInUseDetailSchema, ValidateWorkflowResponseSchema, type WorkflowDefinition, type WorkflowNode } from "@tinyflow/schemas";
import { SESSION, USER_ID, definition, edge, id, makeCredentialKeys, makeDatabaseTestApp, makeTestApp, node, type CredentialTestKeys, type TestUser } from "./test-helpers.js";

// Credentials in workflows (decisions C3, C4, C11, F28, F29): what the routes
// that validate, publish, and run a draft say of a credential it names, and
// when a credential can be deleted. The database tests are skipped unless
// TEST_DATABASE_URL points at a disposable server.
const url = process.env.TEST_DATABASE_URL;

const SECRET = "sk_live_51Hq8dK2eZvKYlo2C";
const REFERENCE = "{{ credentials.stripe_live }}";

type Method = "get" | "post" | "put" | "patch" | "delete";

function send(app: Express, cookie: string | null, method: Method, path: string, body?: unknown): request.Test {
	const req = request(app)[method](path);
	if (cookie !== null) req.set("Cookie", cookie);
	return body === undefined ? req : req.send(body as object);
}

/** trigger → httpRequest (with this config) → end, as the draft of `workflowId`. */
function callingDraft(workflowId: string, config: Record<string, unknown>, more: WorkflowNode[] = []): WorkflowDefinition {
	const nodes = [node(1, "manualTrigger"), node(2, "httpRequest", { config }), node(3, "end"), ...more];
	return { ...definition(nodes, [edge(1, 1, 2), edge(2, 2, 3)]), id: workflowId };
}

const stripeCall = (workflowId: string, url = "https://api.stripe.com/v1/charges") => callingDraft(workflowId, { url, headers: { Authorization: `Bearer ${REFERENCE}` } });

const codesOf = (body: { errors: Array<{ code: string }> }) => body.errors.map((error) => error.code);

describe("POST /api/workflows/validate with a credential, before the database", () => {
	/** The store as far as this route reads it: the user's credentials. */
	const storeWith = (credentials: Array<{ name: string; allowedHosts: string[] }>, seen: string[] = []) =>
		({
			listCredentials: async (ownerId: string) => {
				seen.push(ownerId);
				return credentials.map((credential) => ({ ...credential, id: id(1), kind: "apiKey", keyId: "k", createdAt: new Date(), updatedAt: new Date() }));
			},
		}) as never;
	const validate = (store: never, body: unknown) => send(makeTestApp(undefined, { store }).app, SESSION, "post", "/api/workflows/validate", body);
	const stripe = { name: "stripe_live", allowedHosts: ["api.stripe.com"] };

	it("asks the store for the user's credentials, and passes a reference to one of them in a header", async () => {
		const seen: string[] = [];

		const res = await validate(storeWith([stripe], seen), { definition: stripeCall(id(900)) });

		expect(res.status).toBe(200);
		expect(res.body).toEqual({ valid: true, errors: [] });
		expect(seen).toEqual([USER_ID]);
	});

	it("does not ask the store when the definition names no credential", async () => {
		const seen: string[] = [];

		const res = await validate(storeWith([], seen), { definition: callingDraft(id(900), { url: "https://api.stripe.com/v1" }) });

		expect(res.body).toEqual({ valid: true, errors: [] });
		expect(seen).toEqual([]);
	});

	it("reports a credential the user does not have", async () => {
		const res = await validate(storeWith([{ name: "github", allowedHosts: ["api.github.com"] }]), { definition: stripeCall(id(900)) });

		expect(ValidateWorkflowResponseSchema.strict().safeParse(res.body).success).toBe(true);
		expect(res.body.valid).toBe(false);
		expect(res.body.errors).toEqual([{ code: "CREDENTIAL_NOT_FOUND", message: expect.stringContaining("credentials.stripe_live"), nodeId: id(2) }]);
	});

	it("reports a URL written out that the credential is not for, and says which hosts it is for", async () => {
		const res = await validate(storeWith([stripe]), { definition: stripeCall(id(900), "https://api.example.com/v1") });

		expect(res.body.errors).toEqual([{ code: "CREDENTIAL_HOST_NOT_ALLOWED", message: expect.stringContaining("api.stripe.com"), nodeId: id(2) }]);
		expect(res.body.errors[0].message).toContain("api.example.com");
	});

	it.each([
		["the URL", (workflowId: string) => callingDraft(workflowId, { url: `https://api.stripe.com/${REFERENCE}` })],
		["the body", (workflowId: string) => callingDraft(workflowId, { method: "POST", url: "https://api.stripe.com", body: { key: REFERENCE } })],
		["a query parameter", (workflowId: string) => callingDraft(workflowId, { url: "https://api.stripe.com", query: { key: REFERENCE } })],
		[
			"a Set node",
			(workflowId: string) => ({
				...definition([node(1, "manualTrigger"), node(2, "set", { config: { fields: [{ name: "key", value: REFERENCE }] } }), node(3, "end")], [edge(1, 1, 2), edge(2, 2, 3)]),
				id: workflowId,
			}),
		],
	])("reports a credential in %s, where none may stand, whether or not the user has it", async (_where, draft) => {
		for (const credentials of [[stripe], []]) {
			const res = await validate(storeWith(credentials), { definition: draft(id(900)) });

			expect(codesOf(res.body)).toEqual(["CREDENTIAL_NOT_ALLOWED"]);
			expect(res.body.errors[0].message).toContain("credentials.stripe_live");
		}
	});

	it.each([
		["a name in brackets", 'Bearer {{ credentials["stripe_live"] }}'],
		["a name read from the data", "Bearer {{ credentials[input.name] }}"],
		["a credential with a default", `{{ credentials.stripe_live ?? "none" }}`],
	])("reports %s as an invalid config: the name is written out", async (_what, value) => {
		const res = await validate(storeWith([stripe]), { definition: callingDraft(id(900), { url: "https://api.stripe.com", headers: { Authorization: value } }) });

		expect(codesOf(res.body)).toEqual(["INVALID_NODE_CONFIG"]);
		expect(res.body.errors[0].message).toMatch(/credentials\.<name>|on its own/);
	});
});

describe.skipIf(!url)("credentials in the workflow routes", () => {
	let t: TestDatabase;
	let app: Express;
	let alice: TestUser;
	let bob: TestUser;
	let keys: CredentialTestKeys;

	const as = (user: TestUser, method: Method, path: string, body?: unknown) => send(app, user.cookie, method, `/api${path}`, body);

	/** A workflow of this user with this draft (revision 1). */
	async function create(user: TestUser, draft: (workflowId: string) => WorkflowDefinition, name = "Orders"): Promise<string> {
		const res = await as(user, "post", "/workflows", { name, definition: draft(id(900)) });
		expect(res.status, res.text).toBe(201);
		return res.body.id;
	}
	async function credential(user: TestUser, name: string, allowedHosts = ["api.stripe.com"]): Promise<string> {
		const res = await as(user, "post", "/credentials", { name, allowedHosts, secret: SECRET });
		expect(res.status, res.text).toBe(201);
		return res.body.id;
	}
	const save = (user: TestUser, workflowId: string, revision: number, draft: (workflowId: string) => WorkflowDefinition) =>
		as(user, "put", `/workflows/${workflowId}/draft`, { definition: draft(workflowId), revision });
	const validateDraft = (user: TestUser, workflowId: string) => as(user, "post", `/workflows/${workflowId}/draft/validate`);
	const publish = (user: TestUser, workflowId: string) => as(user, "post", `/workflows/${workflowId}/publish`);
	const testRun = (user: TestUser, workflowId: string) => as(user, "post", `/workflows/${workflowId}/draft/runs`);
	const remove = (user: TestUser, credentialId: string) => as(user, "delete", `/credentials/${credentialId}`);
	const archive = (user: TestUser, workflowId: string) => as(user, "patch", `/workflows/${workflowId}`, { archived: true });

	beforeAll(async () => {
		keys = makeCredentialKeys();
		t = await createTestDatabase(url as string);
		({ app, alice, bob } = await makeDatabaseTestApp(t, { credentialsKey: keys.sealing }));
	});

	afterAll(async () => {
		await t?.destroy();
	});

	beforeEach(async () => {
		await t.pool.query("TRUNCATE workflows CASCADE");
		await t.pool.query("DELETE FROM credentials");
	});

	describe("a draft that names a credential", () => {
		it("validates, publishes, and runs as a test when the user has the credential and the URL is one of its hosts", async () => {
			await credential(alice, "stripe_live");
			const workflowId = await create(alice, stripeCall);

			expect((await validateDraft(alice, workflowId)).body).toEqual({ valid: true, errors: [] });
			expect((await publish(alice, workflowId)).status).toBe(201);
			expect((await testRun(alice, workflowId)).status).toBe(202);
		});

		it("is refused at validation, publish, and test run when the user has no credential of that name", async () => {
			const workflowId = await create(alice, stripeCall);

			const validation = await validateDraft(alice, workflowId);
			expect(validation.status).toBe(200);
			expect(validation.body.valid).toBe(false);
			expect(codesOf(validation.body)).toEqual(["CREDENTIAL_NOT_FOUND"]);

			for (const res of [await publish(alice, workflowId), await testRun(alice, workflowId)]) {
				expect(res.status).toBe(422);
				expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
				expect(res.body.code).toBe("WORKFLOW_INVALID");
				expect(res.body.details).toEqual(validation.body.errors);
			}
			expect((await t.pool.query("SELECT count(*)::int AS n FROM workflow_versions")).rows[0].n).toBe(0);
			expect((await t.pool.query("SELECT count(*)::int AS n FROM runs")).rows[0].n).toBe(0);
		});

		it("is refused when the credential of that name is another user's", async () => {
			await credential(bob, "stripe_live");
			const workflowId = await create(alice, stripeCall);

			expect(codesOf((await validateDraft(alice, workflowId)).body)).toEqual(["CREDENTIAL_NOT_FOUND"]);
			expect((await publish(alice, workflowId)).status).toBe(422);
		});

		it("is refused when its URL is written out and is not one of the credential's hosts", async () => {
			await credential(alice, "stripe_live", ["api.stripe.com"]);
			const workflowId = await create(alice, (workflowId) => stripeCall(workflowId, "https://api.example.com/v1"));

			const validation = await validateDraft(alice, workflowId);
			expect(codesOf(validation.body)).toEqual(["CREDENTIAL_HOST_NOT_ALLOWED"]);
			expect((await publish(alice, workflowId)).status).toBe(422);
			expect((await publish(alice, workflowId)).body.details).toEqual(validation.body.errors);
		});

		it("is refused when the credential stands where none may: the URL, the body, a Set node", async () => {
			await credential(alice, "stripe_live");
			const workflowId = await create(alice, (workflowId) => callingDraft(workflowId, { url: `https://api.stripe.com/${REFERENCE}` }));

			expect(codesOf((await validateDraft(alice, workflowId)).body)).toEqual(["CREDENTIAL_NOT_ALLOWED"]);
			expect((await publish(alice, workflowId)).status).toBe(422);
			expect((await testRun(alice, workflowId)).status).toBe(422);
		});

		it("publishes once the credential is made", async () => {
			const workflowId = await create(alice, stripeCall);
			expect((await publish(alice, workflowId)).status).toBe(422);

			await credential(alice, "stripe_live");

			expect((await publish(alice, workflowId)).status).toBe(201);
		});

		it("starts a run of a published version without looking at the credential again: a missing one fails the step, not the start", async () => {
			const credentialId = await credential(alice, "stripe_live");
			const workflowId = await create(alice, stripeCall);
			expect((await publish(alice, workflowId)).status).toBe(201);
			await archive(alice, workflowId);
			expect((await remove(alice, credentialId)).status).toBe(204);
			await as(alice, "patch", `/workflows/${workflowId}`, { archived: false });

			const res = await as(alice, "post", `/workflows/${workflowId}/runs`);

			expect(res.status).toBe(202);
		});
	});

	// Decision C11.
	describe("DELETE /api/credentials/:id for a credential a workflow refers to", () => {
		it("answers 409 CREDENTIAL_IN_USE with the workflows whose latest published version refers to it, and keeps the credential", async () => {
			const credentialId = await credential(alice, "stripe_live");
			const orders = await create(alice, stripeCall, "Orders");
			const invoices = await create(alice, stripeCall, "Invoices");
			const other = await create(alice, (workflowId) => callingDraft(workflowId, { url: "https://api.stripe.com" }), "Other");
			for (const workflowId of [orders, invoices, other]) expect((await publish(alice, workflowId)).status).toBe(201);

			const res = await remove(alice, credentialId);

			expect(res.status).toBe(409);
			expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toMatchObject({ code: "CREDENTIAL_IN_USE", error: expect.stringContaining("stripe_live") });
			expect(res.body.details).toEqual([
				{ id: invoices, name: "Invoices", version: 1 },
				{ id: orders, name: "Orders", version: 1 },
			]);
			for (const detail of res.body.details) expect(CredentialInUseDetailSchema.strict().safeParse(detail).success).toBe(true);
			expect((await as(alice, "get", "/credentials")).body.credentials).toHaveLength(1);
		});

		it.each([
			["an archived workflow", async (user: TestUser, workflowId: string) => (await publish(user, workflowId), await archive(user, workflowId))],
			[
				"an older version",
				async (user: TestUser, workflowId: string) => {
					await publish(user, workflowId);
					await save(user, workflowId, 1, (id) => callingDraft(id, { url: "https://api.stripe.com" }));
					await publish(user, workflowId);
				},
			],
			["the draft only", async () => {}],
			["a test run of the draft", async (user: TestUser, workflowId: string) => expect((await testRun(user, workflowId)).status).toBe(202)],
		])("answers 204 when only %s refers to it", async (_what, arrange) => {
			const credentialId = await credential(alice, "stripe_live");
			const workflowId = await create(alice, stripeCall);
			await arrange(alice, workflowId);

			expect((await remove(alice, credentialId)).status).toBe(204);
			expect((await as(alice, "get", "/credentials")).body.credentials).toEqual([]);
		});

		it("answers 204 when the workflow that refers to the name is another user's", async () => {
			const ofAlice = await credential(alice, "stripe_live");
			await credential(bob, "stripe_live");
			const ofBobsWorkflow = await create(bob, stripeCall);
			expect((await publish(bob, ofBobsWorkflow)).status).toBe(201);

			expect((await remove(alice, ofAlice)).status).toBe(204);
		});
	});
});
