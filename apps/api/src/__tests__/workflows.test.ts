import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, afterEach } from "vitest";
import type { Express } from "express";
import request from "supertest";
import { createTestDatabase, type TestDatabase } from "@tinyflow/database/testing";
import {
	ApiErrorResponseSchema,
	DraftResponseSchema,
	SaveDraftResponseSchema,
	WorkflowListResponseSchema,
	WorkflowMetadataSchema,
	type WorkflowDefinition,
	type WorkflowListResponse,
	type WorkflowMetadata,
	type WorkflowNode,
} from "@tinyflow/schemas";
import { JSON_BODY_LIMIT_BYTES } from "../http.js";
import { SESSION, definition, edge, id, makeDatabaseTestApp, makeTestApp, node, type TestUser } from "./test-helpers.js";

// The routes are tested against a real PostgreSQL (decision P1). Those tests are
// skipped unless TEST_DATABASE_URL points at a disposable server.
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = id(404);
const NOT_FOUND = { error: "Workflow not found", code: "NOT_FOUND" };

type Method = "get" | "post" | "patch" | "put";

/** The six routes of this step, each with a body it would accept. */
const routes: { name: string; method: Method; path: (workflowId: string) => string; body?: (workflowId: string) => object }[] = [
	{ name: "GET /api/workflows", method: "get", path: () => "/api/workflows" },
	{ name: "POST /api/workflows", method: "post", path: () => "/api/workflows", body: () => ({ name: "Orders" }) },
	{ name: "GET /api/workflows/:id", method: "get", path: (workflowId) => `/api/workflows/${workflowId}` },
	{ name: "PATCH /api/workflows/:id", method: "patch", path: (workflowId) => `/api/workflows/${workflowId}`, body: () => ({ name: "Renamed" }) },
	{ name: "GET /api/workflows/:id/draft", method: "get", path: (workflowId) => `/api/workflows/${workflowId}/draft` },
	{
		name: "PUT /api/workflows/:id/draft",
		method: "put",
		path: (workflowId) => `/api/workflows/${workflowId}/draft`,
		body: (workflowId) => ({ definition: draftOf(workflowId), revision: 1 }),
	},
];
const routesWithId = routes.filter((route) => route.name.includes(":id"));

/** A definition for the draft of this workflow: a trigger wired to an end node unless told otherwise. */
function draftOf(workflowId: string, nodes: WorkflowNode[] = [node(1, "manualTrigger"), node(2, "end")], edges = [edge(1, 1, 2)]): WorkflowDefinition {
	return { ...definition(nodes, edges), id: workflowId };
}

function send(app: Express, cookie: string | null, method: Method, path: string, body?: unknown): request.Test {
	const req = request(app)[method](path);
	if (cookie !== null) req.set("Cookie", cookie);
	return body === undefined ? req : req.send(body as object);
}

afterEach(() => {
	vi.restoreAllMocks();
});

// What is decided before a workflow is looked up. The store of this app is an
// empty object: a request that reached it would be answered with a 500.
describe("workflow routes, before the database", () => {
	const app = makeTestApp().app;

	it.each(routes)("$name requires a session", async ({ method, path, body }) => {
		const res = await send(app, null, method, path(id(1)), body?.(id(1)));

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Authentication required", code: "UNAUTHENTICATED" });
	});

	it.each(routesWithId)("$name answers an id that is not a UUID like a workflow that does not exist", async ({ method, path, body }) => {
		const res = await send(app, SESSION, method, path("42"), body?.(id(1)));

		expect(res.status).toBe(404);
		expect(res.body.code).toBe("NOT_FOUND");
	});

	it.each([
		["limit=0", ["limit"]],
		["limit=201", ["limit"]],
		["limit=ten", ["limit"]],
		["limit=10&limit=20", ["limit"]],
		["cursor=abc", ["cursor"]],
		["cursor=", ["cursor"]],
		["archived=yes", ["archived"]],
		["archived=", ["archived"]],
		["archived=TRUE", ["archived"]],
		["sort=name", []],
	])("GET /api/workflows?%s is a 400 that names the parameter", async (query, path) => {
		const res = await send(app, SESSION, "get", `/api/workflows?${query}`);

		expect(res.status).toBe(400);
		expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
		expect(res.body).toMatchObject({ error: "Query string is not valid", code: "VALIDATION_FAILED" });
		expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
	});

	it.each([
		["no name", {}, ["name"]],
		["an empty name", { name: "" }, ["name"]],
		["a name of spaces", { name: " \t " }, ["name"]],
		["a name of 256 characters", { name: "n".repeat(256) }, ["name"]],
		["a name that is not text", { name: 7 }, ["name"]],
		["a key it does not know", { name: "Orders", ownerId: id(1) }, []],
		["a definition of the wrong shape", { name: "Orders", definition: { schemaVersion: 1, id: id(1), version: 0, nodes: "none", edges: [] } }, ["definition", "nodes"]],
		["a definition whose id is not a UUID", { name: "Orders", definition: { ...draftOf(id(1)), id: "new" } }, ["definition", "id"]],
		["a NUL character in the name", { name: "Or\u0000ders" }, ["name"]],
		["an unpaired surrogate in the name", { name: "Orders \ud83d" }, ["name"]],
		["a NUL character in the definition", { name: "Orders", definition: draftOf(id(1), [node(1, "log", { config: { message: "a\u0000b" } })], []) }, ["definition"]],
	])("POST /api/workflows with %s is a 400 that says where", async (_label, body, path) => {
		const res = await send(app, SESSION, "post", "/api/workflows", body);

		expect(res.status).toBe(400);
		expect(res.body).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
		expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
	});

	it.each([
		["an empty body", {}, []],
		["a key it does not know", { name: "Renamed", ownerId: id(1) }, []],
		["an empty name", { name: "  " }, ["name"]],
		["a name of 256 characters", { name: "n".repeat(256) }, ["name"]],
		["archived as text", { archived: "true" }, ["archived"]],
		["archived as null", { archived: null }, ["archived"]],
		["a NUL character in the name", { name: "Re\u0000named" }, ["name"]],
	])("PATCH /api/workflows/:id with %s is a 400 that says where", async (_label, body, path) => {
		const res = await send(app, SESSION, "patch", `/api/workflows/${id(1)}`, body);

		expect(res.status).toBe(400);
		expect(res.body).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
		expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
	});

	it.each([
		["no revision", { definition: draftOf(id(1)) }, ["revision"]],
		["revision 0", { definition: draftOf(id(1)), revision: 0 }, ["revision"]],
		["a revision that is text", { definition: draftOf(id(1)), revision: "1" }, ["revision"]],
		["a revision with a fraction", { definition: draftOf(id(1)), revision: 1.5 }, ["revision"]],
		["a revision larger than the column holds", { definition: draftOf(id(1)), revision: 2_147_483_648 }, ["revision"]],
		["no definition", { revision: 1 }, ["definition"]],
		["a key it does not know", { definition: draftOf(id(1)), revision: 1, force: true }, []],
		["a node of a kind that does not exist", { definition: draftOf(id(1), [node(1, "teleport" as never)], []), revision: 1 }, ["definition", "nodes", 0, "kind"]],
		["the id of another workflow in the definition", { definition: draftOf(id(2)), revision: 1 }, ["definition", "id"]],
		["a NUL character in a node's config", { definition: draftOf(id(1), [node(1, "log", { config: { message: "a\u0000b" } })], []), revision: 1 }, ["definition"]],
		["an unpaired surrogate in a node's config", { definition: draftOf(id(1), [node(1, "end", { config: { output: ["end \udc00"] } })], []), revision: 1 }, ["definition"]],
	])("PUT /api/workflows/:id/draft with %s is a 400 that says where", async (_label, body, path) => {
		const res = await send(app, SESSION, "put", `/api/workflows/${id(1)}/draft`, body);

		expect(res.status).toBe(400);
		expect(res.body).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
		expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
	});

	it("says where in the definition a string that cannot be stored is", async () => {
		const nodes = [node(1, "manualTrigger"), node(2, "log", { config: { message: "fine", data: { list: ["ok", "a\u0000b"] } } })];

		const res = await send(app, SESSION, "put", `/api/workflows/${id(1)}/draft`, { definition: draftOf(id(1), nodes, []), revision: 1 });

		expect(res.status).toBe(400);
		expect(res.body.details).toEqual([{ path: ["definition"], message: expect.stringContaining("$.nodes[1].config.data.list[1]: string contains a NUL character") }]);
	});

	// The schema would drop such a key from a config without a word; a nested one it would keep.
	it.each([
		["directly in a node's config", { PLACEHOLDER: { admin: true }, message: "m" }, "$.nodes[0].config"],
		["deeper inside a node's config", { defaultPayload: { PLACEHOLDER: { admin: true } } }, "$.nodes[0].config.defaultPayload"],
	])("refuses a __proto__ key %s", async (_label, config, location) => {
		const body = JSON.stringify({ definition: draftOf(id(1), [node(1, "manualTrigger", { config })], []), revision: 1 });

		const res = await request(app)
			.put(`/api/workflows/${id(1)}/draft`)
			.set("Cookie", SESSION)
			.set("Content-Type", "application/json")
			.send(body.replace("PLACEHOLDER", "__proto__"));

		expect(res.status).toBe(400);
		expect(res.body.details).toEqual([{ path: ["definition"], message: `${location}: key "__proto__" is not allowed` }]);
	});

	it("refuses a draft over 1 MB", async () => {
		const nodes = [node(1, "log", { config: { message: "x".repeat(JSON_BODY_LIMIT_BYTES) } })];

		const res = await send(app, SESSION, "put", `/api/workflows/${id(1)}/draft`, { definition: draftOf(id(1), nodes, []), revision: 1 });

		expect(res.status).toBe(413);
		expect(res.body.code).toBe("PAYLOAD_TOO_LARGE");
	});
});

describe.skipIf(!url)("workflow routes", () => {
	let t: TestDatabase;
	let app: Express;
	let alice: TestUser;
	let bob: TestUser;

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

	const as = (user: TestUser, method: Method, path: string, body?: unknown) => send(app, user.cookie, method, `/api${path}`, body);

	async function create(user: TestUser, body: object = { name: "Orders" }): Promise<WorkflowMetadata> {
		const res = await as(user, "post", "/workflows", body);
		expect(res.status).toBe(201);
		return res.body;
	}

	async function list(user: TestUser, query = ""): Promise<WorkflowListResponse> {
		const res = await as(user, "get", `/workflows${query}`);
		expect(res.status).toBe(200);
		expect(WorkflowListResponseSchema.strict().safeParse(res.body).success).toBe(true);
		return res.body;
	}

	async function draft(user: TestUser, workflowId: string): Promise<{ definition: WorkflowDefinition; revision: number; updatedAt: string }> {
		const res = await as(user, "get", `/workflows/${workflowId}/draft`);
		expect(res.status).toBe(200);
		return res.body;
	}

	const save = (user: TestUser, workflowId: string, revision: number, definition: unknown = draftOf(workflowId)) =>
		as(user, "put", `/workflows/${workflowId}/draft`, { definition, revision });

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await t.pool.query(sql, params)).rows[0] as T;
	const workflowCount = async () => (await one<{ n: number }>("SELECT count(*)::int AS n FROM workflows")).n;
	const publish = (workflowId: string, version: number) =>
		t.pool.query("INSERT INTO workflow_versions (workflow_id, owner_id, version, definition_json) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), $2, '{}'::jsonb)", [workflowId, version]);

	const names = (page: WorkflowListResponse) => page.workflows.map((workflow) => workflow.name);

	describe("POST /api/workflows", () => {
		it("creates a workflow with an empty draft and says where it is", async () => {
			const before = Date.now();

			const res = await as(alice, "post", "/workflows", { name: "Orders" });

			expect(res.status).toBe(201);
			expect(WorkflowMetadataSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.headers.location).toBe(`/api/workflows/${res.body.id}`);
			expect(res.body).toMatchObject({ name: "Orders", archivedAt: null, latestVersion: null, draftRevision: 1 });
			expect(res.body.updatedAt).toBe(res.body.createdAt);
			expect(Math.abs(new Date(res.body.createdAt).getTime() - before)).toBeLessThan(60_000);

			expect(await draft(alice, res.body.id)).toMatchObject({
				definition: { schemaVersion: 1, id: res.body.id, version: 0, nodes: [], edges: [] },
				revision: 1,
			});
		});

		it("stores a given definition as the first draft, under the new workflow's id and as version 0", async () => {
			const given = { ...draftOf(id(900)), version: 7 };

			const workflow = await create(alice, { name: "Imported", definition: given });

			expect(workflow.id).not.toBe(id(900));
			expect(workflow.draftRevision).toBe(1);
			expect((await draft(alice, workflow.id)).definition).toEqual({ ...given, id: workflow.id, version: 0 });
		});

		it("trims the name and keeps what is inside it", async () => {
			const workflow = await create(alice, { name: "  Orders 🎉 — nightly  " });

			expect(workflow.name).toBe("Orders 🎉 — nightly");
		});

		it("accepts a name of 255 characters", async () => {
			const workflow = await create(alice, { name: "n".repeat(255) });

			expect(workflow.name).toHaveLength(255);
		});

		it("allows two workflows with the same name", async () => {
			const first = await create(alice, { name: "Orders" });
			const second = await create(alice, { name: "Orders" });

			expect(second.id).not.toBe(first.id);
			expect(await workflowCount()).toBe(2);
		});

		it("gives the workflow to the user who created it", async () => {
			const workflow = await create(alice);

			expect((await as(alice, "get", `/workflows/${workflow.id}`)).status).toBe(200);
			expect((await as(bob, "get", `/workflows/${workflow.id}`)).status).toBe(404);
			expect((await one<{ owner_id: string }>("SELECT owner_id FROM workflows WHERE id = $1", [workflow.id])).owner_id).toBe(alice.id);
		});

		it("creates nothing when the body is refused", async () => {
			const res = await as(alice, "post", "/workflows", { name: "Or\u0000ders" });

			expect(res.status).toBe(400);
			expect(await workflowCount()).toBe(0);
		});
	});

	describe("GET /api/workflows/:id", () => {
		it("returns the workflow's metadata, without the definition", async () => {
			const workflow = await create(alice);

			const res = await as(alice, "get", `/workflows/${workflow.id}`);

			expect(res.status).toBe(200);
			expect(WorkflowMetadataSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toEqual(workflow);
		});

		it("reports the latest published version and the revision of the draft", async () => {
			const workflow = await create(alice);
			await publish(workflow.id, 1);
			await publish(workflow.id, 2);
			expect((await save(alice, workflow.id, 1)).status).toBe(200);

			const res = await as(alice, "get", `/workflows/${workflow.id}`);

			expect(res.body).toMatchObject({ latestVersion: 2, draftRevision: 2 });
		});

		it("answers 404 for a workflow that does not exist", async () => {
			const res = await as(alice, "get", `/workflows/${UNKNOWN_ID}`);

			expect(res.status).toBe(404);
			expect(res.body).toEqual(NOT_FOUND);
		});
	});

	describe("another user's workflow", () => {
		it.each(routesWithId)("$name answers it exactly like a workflow that does not exist", async ({ method, path, body }) => {
			const workflow = await create(alice);

			const theirs = await send(app, bob.cookie, method, path(workflow.id), body?.(workflow.id));
			const missing = await send(app, bob.cookie, method, path(UNKNOWN_ID), body?.(UNKNOWN_ID));

			expect(theirs.status).toBe(404);
			expect(theirs.body).toEqual(NOT_FOUND);
			expect(missing.status).toBe(404);
			expect(missing.body).toEqual(theirs.body);
			expect(missing.headers["content-type"]).toBe(theirs.headers["content-type"]);
		});

		it("is not changed by a request of someone else", async () => {
			const workflow = await create(alice);

			await as(bob, "patch", `/workflows/${workflow.id}`, { name: "Taken over", archived: true });
			await save(bob, workflow.id, 1, draftOf(workflow.id, [node(1, "end")], []));

			expect((await as(alice, "get", `/workflows/${workflow.id}`)).body).toEqual(workflow);
			expect(await draft(alice, workflow.id)).toMatchObject({ definition: { nodes: [], edges: [] }, revision: 1 });
		});

		it("is answered with the same 400 as a missing one when the body is not valid", async () => {
			const workflow = await create(alice);

			const theirs = await as(bob, "put", `/workflows/${workflow.id}/draft`, { definition: draftOf(workflow.id) });
			const missing = await as(bob, "put", `/workflows/${UNKNOWN_ID}/draft`, { definition: draftOf(UNKNOWN_ID) });

			expect(theirs.status).toBe(400);
			expect(missing.body).toEqual(theirs.body);
		});

		it("does not show up in the list", async () => {
			await create(alice, { name: "Alice's" });
			await create(bob, { name: "Bob's" });

			expect(names(await list(alice))).toEqual(["Alice's"]);
			expect(names(await list(bob))).toEqual(["Bob's"]);
		});
	});

	describe("PATCH /api/workflows/:id", () => {
		it("renames the workflow", async () => {
			const workflow = await create(alice);

			const res = await as(alice, "patch", `/workflows/${workflow.id}`, { name: "  Invoices " });

			expect(res.status).toBe(200);
			expect(WorkflowMetadataSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toMatchObject({ id: workflow.id, name: "Invoices", archivedAt: null, createdAt: workflow.createdAt });
			expect(new Date(res.body.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(workflow.updatedAt).getTime());
			expect((await as(alice, "get", `/workflows/${workflow.id}`)).body).toEqual(res.body);
		});

		it("archives the workflow and restores it", async () => {
			const workflow = await create(alice);

			const archived = await as(alice, "patch", `/workflows/${workflow.id}`, { archived: true });
			const again = await as(alice, "patch", `/workflows/${workflow.id}`, { archived: true });
			const restored = await as(alice, "patch", `/workflows/${workflow.id}`, { archived: false });

			expect(archived.status).toBe(200);
			expect(archived.body.archivedAt).toEqual(expect.any(String));
			expect(archived.body.name).toBe("Orders");
			// Archiving what is archived already is not an error and keeps the first time.
			expect(again.status).toBe(200);
			expect(again.body.archivedAt).toBe(archived.body.archivedAt);
			expect(restored.status).toBe(200);
			expect(restored.body.archivedAt).toBeNull();
		});

		it("renames an archived workflow and leaves it archived", async () => {
			const workflow = await create(alice);
			const archived = await as(alice, "patch", `/workflows/${workflow.id}`, { archived: true });

			const res = await as(alice, "patch", `/workflows/${workflow.id}`, { name: "Old orders" });

			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({ name: "Old orders", archivedAt: archived.body.archivedAt });
		});

		it("takes a name and an archive state in one request", async () => {
			const workflow = await create(alice);

			const res = await as(alice, "patch", `/workflows/${workflow.id}`, { name: "Old orders", archived: true });

			expect(res.body).toMatchObject({ name: "Old orders", archivedAt: expect.any(String) });
		});

		it("leaves the draft alone", async () => {
			const workflow = await create(alice, { name: "Orders", definition: draftOf(id(900)) });
			const before = await draft(alice, workflow.id);

			await as(alice, "patch", `/workflows/${workflow.id}`, { name: "Invoices", archived: true });

			expect(await draft(alice, workflow.id)).toEqual(before);
		});

		it("changes nothing when the body is refused", async () => {
			const workflow = await create(alice);

			const res = await as(alice, "patch", `/workflows/${workflow.id}`, {});

			expect(res.status).toBe(400);
			expect((await as(alice, "get", `/workflows/${workflow.id}`)).body).toEqual(workflow);
		});

		it("answers 404 for a workflow that does not exist", async () => {
			const res = await as(alice, "patch", `/workflows/${UNKNOWN_ID}`, { name: "Renamed" });

			expect(res.status).toBe(404);
			expect(res.body).toEqual(NOT_FOUND);
		});
	});

	describe("GET /api/workflows/:id/draft", () => {
		it("returns the definition, its revision and the time of the last save", async () => {
			const workflow = await create(alice, { name: "Orders", definition: draftOf(id(900)) });

			const res = await as(alice, "get", `/workflows/${workflow.id}/draft`);

			expect(res.status).toBe(200);
			expect(DraftResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toEqual({ definition: draftOf(workflow.id), revision: 1, updatedAt: workflow.createdAt });
		});

		it("still returns the draft of an archived workflow", async () => {
			const workflow = await create(alice, { name: "Orders", definition: draftOf(id(900)) });
			await as(alice, "patch", `/workflows/${workflow.id}`, { archived: true });

			expect((await draft(alice, workflow.id)).definition).toEqual(draftOf(workflow.id));
		});

		it("answers 404 for a workflow that does not exist", async () => {
			const res = await as(alice, "get", `/workflows/${UNKNOWN_ID}/draft`);

			expect(res.status).toBe(404);
			expect(res.body).toEqual(NOT_FOUND);
		});
	});

	describe("PUT /api/workflows/:id/draft", () => {
		it("saves the definition and answers with the new revision", async () => {
			const workflow = await create(alice);
			const nodes = [
				node(1, "manualTrigger", { name: "start", config: { defaultPayload: { n: 1, tags: ["a", null, 2.5], text: "zażółć 🎉\n" } } }),
				node(2, "end", { position: { x: 240.5, y: -10 } }),
			];

			const res = await save(alice, workflow.id, 1, draftOf(workflow.id, nodes, [edge(1, 1, 2)]));

			expect(res.status).toBe(200);
			expect(SaveDraftResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body.revision).toBe(2);

			const stored = await draft(alice, workflow.id);
			expect(stored).toEqual({ definition: draftOf(workflow.id, nodes, [edge(1, 1, 2)]), revision: 2, updatedAt: res.body.updatedAt });
			expect(new Date(stored.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(workflow.createdAt).getTime());
		});

		it("accepts one save after another, each with the revision the last one returned", async () => {
			const workflow = await create(alice);

			const first = await save(alice, workflow.id, 1);
			const second = await save(alice, workflow.id, first.body.revision, draftOf(workflow.id, [], []));

			expect(second.status).toBe(200);
			expect(second.body.revision).toBe(3);
			expect((await draft(alice, workflow.id)).definition.nodes).toEqual([]);
		});

		it("saves a graph that would not pass validation: a draft is work in progress", async () => {
			const workflow = await create(alice);
			// No trigger, a cycle, an edge to a node that is not there, a config its node would refuse.
			const unfinished = draftOf(workflow.id, [node(1, "set"), node(2, "ifElse", { config: { nonsense: true } })], [edge(1, 1, 2), edge(2, 2, 1), edge(3, 2, 77)]);
			const verdict = await as(alice, "post", "/workflows/validate", { definition: unfinished });
			expect(verdict.body.valid).toBe(false);

			const res = await save(alice, workflow.id, 1, unfinished);

			expect(res.status).toBe(200);
			expect((await draft(alice, workflow.id)).definition).toEqual(unfinished);
		});

		it("drops keys it does not know inside the definition, a node and an edge", async () => {
			const workflow = await create(alice);
			const sent = {
				...draftOf(workflow.id),
				viewport: { zoom: 2 },
				nodes: [
					{ ...node(1, "manualTrigger"), selected: true },
					{ ...node(2, "end"), position: { x: 1, y: 2, z: 3 } },
				],
				edges: [{ ...edge(1, 1, 2), animated: true }],
			};

			const res = await save(alice, workflow.id, 1, sent);

			expect(res.status).toBe(200);
			expect((await draft(alice, workflow.id)).definition).toEqual(draftOf(workflow.id, [node(1, "manualTrigger"), node(2, "end", { position: { x: 1, y: 2 } })]));
		});

		it("stores version 0, whatever the definition says", async () => {
			const workflow = await create(alice);

			const res = await save(alice, workflow.id, 1, { ...draftOf(workflow.id), version: 12 });

			expect(res.status).toBe(200);
			expect((await draft(alice, workflow.id)).definition.version).toBe(0);
		});

		it("refuses a definition that carries the id of another workflow and saves nothing", async () => {
			const workflow = await create(alice);
			const other = await create(alice, { name: "Other" });

			const res = await save(alice, workflow.id, 1, draftOf(other.id));

			expect(res.status).toBe(400);
			expect(res.body).toEqual({
				error: "Request body is not valid",
				code: "VALIDATION_FAILED",
				details: [{ path: ["definition", "id"], message: expect.stringContaining(workflow.id) }],
			});
			expect(await draft(alice, workflow.id)).toMatchObject({ revision: 1, definition: { nodes: [] } });
			expect(await draft(alice, other.id)).toMatchObject({ revision: 1, definition: { nodes: [] } });
		});

		it("accepts the workflow's id in capital letters, in the URL and in the definition", async () => {
			const workflow = await create(alice);
			const upper = workflow.id.toUpperCase();

			const res = await as(alice, "put", `/workflows/${upper}/draft`, { definition: draftOf(upper), revision: 1 });

			expect(res.status).toBe(200);
			expect((await draft(alice, workflow.id)).definition.id).toBe(workflow.id);
		});

		it("refuses a save based on a revision that is no longer the current one", async () => {
			const workflow = await create(alice);
			const current = draftOf(workflow.id, [node(1, "manualTrigger")], []);
			expect((await save(alice, workflow.id, 1, current)).status).toBe(200);

			const res = await save(alice, workflow.id, 1, draftOf(workflow.id, [node(9, "end")], []));

			expect(res.status).toBe(409);
			expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toEqual({ error: expect.any(String), code: "DRAFT_CONFLICT", details: [{ revision: 2 }] });
			expect(await draft(alice, workflow.id)).toMatchObject({ definition: current, revision: 2 });
		});

		it("refuses a save based on a revision the draft has not reached", async () => {
			const workflow = await create(alice);

			const res = await save(alice, workflow.id, 5);

			expect(res.status).toBe(409);
			expect(res.body).toMatchObject({ code: "DRAFT_CONFLICT", details: [{ revision: 1 }] });
			expect((await draft(alice, workflow.id)).revision).toBe(1);
		});

		it("lets exactly one of two saves of the same revision win", async () => {
			const workflow = await create(alice);

			for (let revision = 1; revision <= 8; revision++) {
				const left = draftOf(workflow.id, [node(1, "log", { config: { message: `left ${revision}` } })], []);
				const right = draftOf(workflow.id, [node(2, "log", { config: { message: `right ${revision}` } })], []);

				const results = await Promise.all([save(alice, workflow.id, revision, left), save(alice, workflow.id, revision, right)]);

				expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
				const winner = results[0].status === 200 ? left : right;
				const loser = results.find((res) => res.status === 409);
				expect(loser?.body).toMatchObject({ code: "DRAFT_CONFLICT", details: [{ revision: revision + 1 }] });
				expect(await draft(alice, workflow.id)).toMatchObject({ definition: winner, revision: revision + 1 });
			}
		});

		it("refuses to save into an archived workflow, and saves again once it is restored", async () => {
			const workflow = await create(alice);
			await as(alice, "patch", `/workflows/${workflow.id}`, { archived: true });

			const refused = await save(alice, workflow.id, 1);
			const stale = await save(alice, workflow.id, 7);

			expect(refused.status).toBe(409);
			expect(ApiErrorResponseSchema.strict().safeParse(refused.body).success).toBe(true);
			expect(refused.body).toEqual({ error: expect.any(String), code: "WORKFLOW_ARCHIVED" });
			// The archive state is reported before the revision is looked at.
			expect(stale.body.code).toBe("WORKFLOW_ARCHIVED");
			expect(await draft(alice, workflow.id)).toMatchObject({ revision: 1, definition: { nodes: [] } });

			await as(alice, "patch", `/workflows/${workflow.id}`, { archived: false });
			expect((await save(alice, workflow.id, 1)).status).toBe(200);
		});

		it("saves a definition of 2,000 nodes: only the size of the body is limited", async () => {
			const workflow = await create(alice);
			const nodes = Array.from({ length: 2000 }, (_, n) => node(n + 1, n === 0 ? "manualTrigger" : "log", { config: { message: `step ${n}` } }));
			const edges = Array.from({ length: 1999 }, (_, n) => edge(n + 1, n + 1, n + 2));
			const large = draftOf(workflow.id, nodes, edges);
			expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThan(JSON_BODY_LIMIT_BYTES);

			const res = await save(alice, workflow.id, 1, large);

			expect(res.status).toBe(200);
			const stored = (await draft(alice, workflow.id)).definition;
			expect(stored.nodes).toHaveLength(2000);
			expect(stored).toEqual(large);
		});

		it("saves nothing when the body is refused", async () => {
			const workflow = await create(alice);

			const res = await save(alice, workflow.id, 1, draftOf(workflow.id, [node(1, "log", { config: { message: "a\u0000b" } })], []));

			expect(res.status).toBe(400);
			expect(await draft(alice, workflow.id)).toMatchObject({ revision: 1, definition: { nodes: [] } });
		});

		it("answers 404 for a workflow that does not exist", async () => {
			const res = await save(alice, UNKNOWN_ID, 1);

			expect(res.status).toBe(404);
			expect(res.body).toEqual(NOT_FOUND);
		});
	});

	describe("GET /api/workflows", () => {
		/** Inserts a workflow and its draft with a creation time the test chooses. The draft counts as saved at that time too. */
		async function insertWorkflow(owner: TestUser, name: string, createdAt: string): Promise<string> {
			const { id: workflowId } = await one<{ id: string }>("INSERT INTO workflows (owner_id, name, created_at) VALUES ($1, $2, $3::timestamptz) RETURNING id", [
				owner.id,
				name,
				createdAt,
			]);
			await t.pool.query("INSERT INTO workflow_drafts (workflow_id, owner_id, definition_json, updated_at) VALUES ($1, $2, $3::jsonb, $4::timestamptz)", [
				workflowId,
				owner.id,
				JSON.stringify(draftOf(workflowId, [], [])),
				createdAt,
			]);
			return workflowId;
		}

		/** Inserts `count` workflows named 1..count, each a minute newer than the one before. */
		async function insertMany(owner: TestUser, count: number): Promise<void> {
			await t.pool.query(
				`WITH w AS (
					INSERT INTO workflows (owner_id, name, created_at)
					SELECT $1::uuid, n::text, '2026-01-01T00:00:00Z'::timestamptz + n * INTERVAL '1 minute' FROM generate_series(1, $2::int) AS n
					RETURNING id, owner_id
				)
				INSERT INTO workflow_drafts (workflow_id, owner_id, definition_json) SELECT id, owner_id, '{}'::jsonb FROM w`,
				[owner.id, count],
			);
		}

		/** Reads the whole list page by page and returns the names per page. */
		async function pages(user: TestUser, query: string): Promise<string[][]> {
			const result: string[][] = [];
			let cursor: string | null = null;
			do {
				const page: WorkflowListResponse = await list(user, `?${query}${cursor ? `&cursor=${cursor}` : ""}`);
				result.push(names(page));
				cursor = page.nextCursor;
			} while (cursor);
			return result;
		}

		const countdown = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, n) => String(from - n));

		it("returns an empty list to a user without workflows", async () => {
			const res = await as(alice, "get", "/workflows");

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ workflows: [], nextCursor: null });
		});

		it("lists the workflows newest first, each with its name, state and times", async () => {
			const older = await insertWorkflow(alice, "older", "2026-01-01T10:00:00Z");
			const newer = await create(alice, { name: "newer" });
			await publish(older, 1);
			await publish(older, 2);
			const saved = await save(alice, newer.id, 1);

			const page = await list(alice);

			expect(page.nextCursor).toBeNull();
			expect(page.workflows).toEqual([
				{ id: newer.id, name: "newer", createdAt: newer.createdAt, archivedAt: null, latestVersion: null, draftUpdatedAt: saved.body.updatedAt, active: true, lastRun: null },
				{
					id: older,
					name: "older",
					createdAt: "2026-01-01T10:00:00.000Z",
					archivedAt: null,
					latestVersion: 2,
					draftUpdatedAt: "2026-01-01T10:00:00.000Z",
					active: true,
					lastRun: null,
				},
			]);
		});

		it("reports the run created last, with its status and mode, and counts test runs", async () => {
			const ran = await insertWorkflow(alice, "ran", "2026-01-01T10:00:00Z");
			const tested = await insertWorkflow(alice, "tested", "2026-01-02T10:00:00Z");
			const version = (await one<{ id: string }>("INSERT INTO workflow_versions (workflow_id, owner_id, version, definition_json) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), 1, '{}'::jsonb) RETURNING id", [ran])).id;
			const testedVersion = (
				await one<{ id: string }>("INSERT INTO workflow_versions (workflow_id, owner_id, version, definition_json) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), 1, '{}'::jsonb) RETURNING id", [tested])
			).id;
			const snapshot = (await one<{ id: string }>("INSERT INTO draft_snapshots (workflow_id, owner_id, definition_json) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), '{}'::jsonb) RETURNING id", [tested])).id;
			const run = async (workflowId: string, reference: { version?: string; snapshot?: string }, status: string, createdAt: string) =>
				(
					await one<{ id: string }>(
						"INSERT INTO runs (workflow_id, owner_id, workflow_version_id, draft_snapshot_id, status, created_at) VALUES ($1, (SELECT owner_id FROM workflows WHERE id = $1), $2, $3, $4, $5::timestamptz) RETURNING id",
						[workflowId, reference.version ?? null, reference.snapshot ?? null, status, createdAt],
					)
				).id;
			await run(ran, { version }, "failed", "2026-02-01T10:00:00Z");
			const publishedRun = await run(ran, { version }, "succeeded", "2026-02-02T10:00:00Z");
			await run(tested, { version: testedVersion }, "succeeded", "2026-02-01T10:00:00Z");
			const testRun = await run(tested, { snapshot }, "running", "2026-02-03T10:00:00Z");

			const page = await list(alice);

			expect(page.workflows.map((workflow) => [workflow.name, workflow.lastRun])).toEqual([
				["tested", { id: testRun, status: "running", mode: "test", createdAt: "2026-02-03T10:00:00.000Z" }],
				["ran", { id: publishedRun, status: "succeeded", mode: "published", createdAt: "2026-02-02T10:00:00.000Z" }],
			]);
		});

		it("lists the active workflows unless asked for the archived ones", async () => {
			const active = await create(alice, { name: "active" });
			const archived = await create(alice, { name: "archived" });
			const patched = await as(alice, "patch", `/workflows/${archived.id}`, { archived: true });

			expect(names(await list(alice))).toEqual(["active"]);
			expect(names(await list(alice, "?archived=false"))).toEqual(["active"]);
			const archivedPage = await list(alice, "?archived=true");
			expect(archivedPage.workflows.map((workflow) => [workflow.id, workflow.archivedAt])).toEqual([[archived.id, patched.body.archivedAt]]);

			await as(alice, "patch", `/workflows/${archived.id}`, { archived: false });
			expect((await list(alice)).workflows.map((workflow) => workflow.id).sort()).toEqual([active.id, archived.id].sort());
			expect(names(await list(alice, "?archived=true"))).toEqual([]);
		});

		it("returns 50 workflows per page unless told otherwise", async () => {
			await insertMany(alice, 51);

			const first = await list(alice);
			const second = await list(alice, `?cursor=${first.nextCursor}`);

			expect(names(first)).toEqual(countdown(51, 2));
			expect(first.nextCursor).toEqual(expect.any(String));
			expect(names(second)).toEqual(["1"]);
			expect(second.nextCursor).toBeNull();
		});

		it("returns as many as the limit says, up to 200", async () => {
			await insertMany(alice, 201);

			expect(names(await list(alice, "?limit=3"))).toEqual(["201", "200", "199"]);
			const largest = await list(alice, "?limit=200");
			expect(names(largest)).toEqual(countdown(201, 2));
			expect(largest.nextCursor).toEqual(expect.any(String));
			expect((await as(alice, "get", "/workflows?limit=201")).status).toBe(400);
		});

		it("pages through the list without repeating or skipping a workflow", async () => {
			await insertMany(alice, 7);

			expect(await pages(alice, "limit=3")).toEqual([["7", "6", "5"], ["4", "3", "2"], ["1"]]);
			expect(await pages(alice, "limit=7")).toEqual([countdown(7, 1)]);
		});

		it("hands out a cursor that goes into a URL as it is", async () => {
			await insertMany(alice, 2);

			const { nextCursor } = await list(alice, "?limit=1");

			expect(nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
		});

		it("continues where the page ended when workflows are created in the meantime", async () => {
			await insertMany(alice, 5);
			const first = await list(alice, "?limit=2");
			expect(names(first)).toEqual(["5", "4"]);

			await create(alice, { name: "created between two pages" });
			await create(alice, { name: "another one" });
			const second = await list(alice, `?limit=2&cursor=${first.nextCursor}`);
			const third = await list(alice, `?limit=2&cursor=${second.nextCursor}`);

			expect(names(second)).toEqual(["3", "2"]);
			expect(names(third)).toEqual(["1"]);
			expect(third.nextCursor).toBeNull();
			// A reader that starts over sees the new ones first.
			expect(names(await list(alice, "?limit=3"))).toEqual(["another one", "created between two pages", "5"]);
		});

		it("continues where the page ended when the workflow the cursor names is archived", async () => {
			await insertMany(alice, 4);
			const first = await list(alice, "?limit=2");
			const last = first.workflows[1];

			await as(alice, "patch", `/workflows/${last.id}`, { archived: true });

			expect(names(await list(alice, `?limit=2&cursor=${first.nextCursor}`))).toEqual(["2", "1"]);
		});

		it("pages through workflows created at the same instant", async () => {
			for (const name of ["a", "b", "c", "d", "e"]) {
				await insertWorkflow(alice, name, "2026-01-01T10:00:00.123456Z");
			}

			const all = (await pages(alice, "limit=2")).flat();

			expect([...all].sort()).toEqual(["a", "b", "c", "d", "e"]);
		});

		it("treats a cursor as a position only: it opens nobody else's list", async () => {
			await insertMany(alice, 3);
			await insertWorkflow(bob, "bob's oldest", "2025-01-01T10:00:00Z");
			const { nextCursor } = await list(alice, "?limit=1");

			const page = await list(bob, `?cursor=${nextCursor}`);

			expect(names(page)).toEqual(["bob's oldest"]);
		});

		it("applies the archived filter on every page", async () => {
			await insertMany(alice, 6);
			await t.pool.query("UPDATE workflows SET archived_at = NOW() WHERE name IN ('2', '4', '6')");

			expect(await pages(alice, "limit=2")).toEqual([["5", "3"], ["1"]]);
			expect(await pages(alice, "limit=2&archived=true")).toEqual([["6", "4"], ["2"]]);
		});
	});
});
