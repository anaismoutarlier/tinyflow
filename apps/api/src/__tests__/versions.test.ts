import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, afterEach } from "vitest";
import type { Express } from "express";
import request from "supertest";
import { createTestDatabase, type TestDatabase } from "@tinyflow/database/testing";
import {
	ApiErrorResponseSchema,
	ValidateWorkflowResponseSchema,
	VersionListResponseSchema,
	VersionResponseSchema,
	VersionSummarySchema,
	type VersionListResponse,
	type WorkflowDefinition,
	type WorkflowEdge,
	type WorkflowMetadata,
	type WorkflowNode,
} from "@tinyflow/schemas";
import { encodeCursor } from "../pagination.js";
import { SESSION, definition, edge, id, makeDatabaseTestApp, makeTestApp, node, type TestUser } from "./test-helpers.js";

// The routes are tested against a real PostgreSQL (decision P1). Those tests are
// skipped unless TEST_DATABASE_URL points at a disposable server.
const url = process.env.TEST_DATABASE_URL;

const UNKNOWN_ID = id(404);
const WORKFLOW_NOT_FOUND = { error: "Workflow not found", code: "NOT_FOUND" };
const VERSION_NOT_FOUND = { error: "Version not found", code: "NOT_FOUND" };

type Method = "get" | "post" | "put" | "patch";

/** The four routes of this step. None of them needs a body. */
const routes: { name: string; method: Method; path: (workflowId: string) => string }[] = [
	{ name: "POST /api/workflows/:id/draft/validate", method: "post", path: (workflowId) => `/api/workflows/${workflowId}/draft/validate` },
	{ name: "POST /api/workflows/:id/publish", method: "post", path: (workflowId) => `/api/workflows/${workflowId}/publish` },
	{ name: "GET /api/workflows/:id/versions", method: "get", path: (workflowId) => `/api/workflows/${workflowId}/versions` },
	{ name: "GET /api/workflows/:id/versions/:version", method: "get", path: (workflowId) => `/api/workflows/${workflowId}/versions/1` },
];

/** A definition for the draft of this workflow: a trigger wired to an end node unless told otherwise. */
function draftOf(workflowId: string, nodes: WorkflowNode[] = [node(1, "manualTrigger"), node(2, "end")], edges: WorkflowEdge[] = [edge(1, 1, 2)]): WorkflowDefinition {
	return { ...definition(nodes, edges), id: workflowId };
}

/** A draft that can be saved and not published: its `set` node has no config, and nothing leads to its end node. */
const brokenDraftOf = (workflowId: string) => draftOf(workflowId, [node(1, "manualTrigger"), node(2, "set"), node(3, "end")], [edge(1, 1, 2)]);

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
describe("validate, publish and version routes, before the database", () => {
	const app = makeTestApp().app;

	it.each(routes)("$name requires a session", async ({ method, path }) => {
		const res = await send(app, null, method, path(id(1)));

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Authentication required", code: "UNAUTHENTICATED" });
	});

	it.each(routes)("$name answers an id that is not a UUID like a workflow that does not exist", async ({ method, path }) => {
		const res = await send(app, SESSION, method, path("42"));

		expect(res.status).toBe(404);
		expect(res.body.code).toBe("NOT_FOUND");
	});

	it.each([
		["a definition: the route validates the saved draft", { definition: draftOf(id(1)) }],
		["a revision", { revision: 1 }],
		["an array", []],
	])("POST /api/workflows/:id/draft/validate with %s is a 400", async (_label, body) => {
		const res = await send(app, SESSION, "post", `/api/workflows/${id(1)}/draft/validate`, body);

		expect(res.status).toBe(400);
		expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
		expect(res.body).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
		expect(res.body.details).toEqual([{ path: [], message: expect.any(String) }]);
	});

	it.each([
		["revision 0", { revision: 0 }, ["revision"]],
		["a revision that is text", { revision: "1" }, ["revision"]],
		["a revision with a fraction", { revision: 1.5 }, ["revision"]],
		["a revision that is null", { revision: null }, ["revision"]],
		["a revision larger than the column holds", { revision: 2_147_483_648 }, ["revision"]],
		["a key it does not know", { revision: 1, force: true }, []],
		["a definition: what is published is the saved draft", { definition: draftOf(id(1)) }, []],
		["an array", [], []],
	])("POST /api/workflows/:id/publish with %s is a 400 that says where", async (_label, body, path) => {
		const res = await send(app, SESSION, "post", `/api/workflows/${id(1)}/publish`, body);

		expect(res.status).toBe(400);
		expect(res.body).toMatchObject({ error: "Request body is not valid", code: "VALIDATION_FAILED" });
		expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
	});

	it("POST /api/workflows/:id/publish refuses a body that is not JSON", async () => {
		const res = await request(app).post(`/api/workflows/${id(1)}/publish`).set("Cookie", SESSION).set("Content-Type", "text/plain").send("revision=1");

		expect(res.status).toBe(415);
		expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
	});

	it.each([
		["limit=0", ["limit"]],
		["limit=201", ["limit"]],
		["limit=ten", ["limit"]],
		["cursor=abc", ["cursor"]],
		["cursor=", ["cursor"]],
		["cursor=2", ["cursor"]],
		// A cursor of the workflow list is not one of this list.
		[`cursor=${encodeCursor({ createdAt: "2026-12-03T03:25:28.463401Z", id: id(1) })}`, ["cursor"]],
		["archived=true", []],
	])("GET /api/workflows/:id/versions?%s is a 400 that names the parameter", async (query, path) => {
		const res = await send(app, SESSION, "get", `/api/workflows/${id(1)}/versions?${query}`);

		expect(res.status).toBe(400);
		expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
		expect(res.body).toMatchObject({ error: "Query string is not valid", code: "VALIDATION_FAILED" });
		expect(res.body.details).toEqual([{ path, message: expect.any(String) }]);
	});
});

describe.skipIf(!url)("validate, publish and version routes", () => {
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

	/** A workflow of this user. Its draft (revision 1) can be published unless another one is given. */
	async function create(user: TestUser, draft: (workflowId: string) => WorkflowDefinition = draftOf): Promise<WorkflowMetadata> {
		const res = await as(user, "post", "/workflows", { name: "Orders", definition: draft(id(900)) });
		expect(res.status).toBe(201);
		return res.body;
	}

	const workflow = async (user: TestUser, workflowId: string): Promise<WorkflowMetadata> => (await as(user, "get", `/workflows/${workflowId}`)).body;
	const draft = async (user: TestUser, workflowId: string) => (await as(user, "get", `/workflows/${workflowId}/draft`)).body;
	const save = (user: TestUser, workflowId: string, revision: number, definition: unknown = draftOf(workflowId)) =>
		as(user, "put", `/workflows/${workflowId}/draft`, { definition, revision });
	const archive = (user: TestUser, workflowId: string, archived = true) => as(user, "patch", `/workflows/${workflowId}`, { archived });

	const validate = (user: TestUser, workflowId: string, body?: unknown) => as(user, "post", `/workflows/${workflowId}/draft/validate`, body);
	const publish = (user: TestUser, workflowId: string, body?: unknown) => as(user, "post", `/workflows/${workflowId}/publish`, body);
	const version = (user: TestUser, workflowId: string, number: number | string) => as(user, "get", `/workflows/${workflowId}/versions/${number}`);

	async function versions(user: TestUser, workflowId: string, query = ""): Promise<VersionListResponse> {
		const res = await as(user, "get", `/workflows/${workflowId}/versions${query}`);
		expect(res.status).toBe(200);
		expect(VersionListResponseSchema.strict().safeParse(res.body).success).toBe(true);
		return res.body;
	}

	const numbers = (page: VersionListResponse) => page.versions.map((entry) => entry.version);

	/** Replaces the stored draft with something no save would have let in. */
	const corruptDraft = (workflowId: string) =>
		t.pool.query(`UPDATE workflow_drafts SET definition_json = '{"schemaVersion": 1, "nodes": "none"}'::jsonb WHERE workflow_id = $1`, [workflowId]);

	describe("every route", () => {
		it.each(routes)("$name answers another user's workflow exactly like one that does not exist", async ({ method, path }) => {
			const theirs = await create(alice);
			expect((await publish(alice, theirs.id)).status).toBe(201);

			const foreign = await send(app, bob.cookie, method, path(theirs.id));
			const missing = await send(app, bob.cookie, method, path(UNKNOWN_ID));

			expect(foreign.status).toBe(404);
			expect(foreign.body).toEqual(WORKFLOW_NOT_FOUND);
			expect(missing.status).toBe(404);
			expect(missing.body).toEqual(foreign.body);
			// Nothing of alice's changed.
			expect(numbers(await versions(alice, theirs.id))).toEqual([1]);
		});
	});

	describe("POST /api/workflows/:id/draft/validate", () => {
		it("answers a draft that can be published with 200 { valid: true, errors: [] }", async () => {
			const { id: workflowId } = await create(alice);

			const res = await validate(alice, workflowId);

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ valid: true, errors: [] });
		});

		it("answers a draft that cannot be published with 200 and the errors as data", async () => {
			const { id: workflowId } = await create(alice, brokenDraftOf);

			const res = await validate(alice, workflowId);

			expect(res.status).toBe(200);
			expect(ValidateWorkflowResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body.valid).toBe(false);
			expect(res.body.errors).toEqual([
				{ code: "UNREACHABLE_NODE", message: expect.any(String), nodeId: id(3) },
				{ code: "INVALID_NODE_CONFIG", message: expect.any(String), nodeId: id(2) },
			]);
		});

		it("finds the empty draft of a new workflow invalid: it has no trigger", async () => {
			const created = await as(alice, "post", "/workflows", { name: "Orders" });

			const res = await validate(alice, created.body.id);

			expect(res.body).toEqual({ valid: false, errors: [{ code: "NO_TRIGGER", message: "Workflow must have exactly one trigger node" }] });
		});

		it("gives the answer POST /api/workflows/validate gives for the same definition", async () => {
			const { id: workflowId } = await create(alice, brokenDraftOf);

			const saved = await validate(alice, workflowId);
			const sent = await as(alice, "post", "/workflows/validate", { definition: brokenDraftOf(workflowId) });

			expect(saved.body).toEqual(sent.body);
		});

		it("validates the draft as it was saved last", async () => {
			const { id: workflowId } = await create(alice);
			expect((await save(alice, workflowId, 1, brokenDraftOf(workflowId))).status).toBe(200);
			expect((await validate(alice, workflowId)).body.valid).toBe(false);

			expect((await save(alice, workflowId, 2, draftOf(workflowId))).status).toBe(200);
			expect((await validate(alice, workflowId)).body.valid).toBe(true);
		});

		it("takes no body, or an empty object", async () => {
			const { id: workflowId } = await create(alice);

			expect((await validate(alice, workflowId)).status).toBe(200);
			expect((await validate(alice, workflowId, {})).status).toBe(200);
		});

		it("validates the draft of an archived workflow", async () => {
			const { id: workflowId } = await create(alice);
			await archive(alice, workflowId);

			const res = await validate(alice, workflowId);

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ valid: true, errors: [] });
		});

		it("changes nothing", async () => {
			const created = await create(alice);
			const before = await draft(alice, created.id);

			await validate(alice, created.id);

			expect(await workflow(alice, created.id)).toEqual(created);
			expect(await draft(alice, created.id)).toEqual(before);
			expect(numbers(await versions(alice, created.id))).toEqual([]);
		});

		it("answers a stored draft that is not a definition with a 500, and logs it", async () => {
			const { id: workflowId } = await create(alice);
			await corruptDraft(workflowId);
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});

			const res = await validate(alice, workflowId);

			expect(res.status).toBe(500);
			expect(res.body).toEqual({ error: "Internal server error", code: "INTERNAL_ERROR" });
			expect(logged).toHaveBeenCalledTimes(1);
		});
	});

	describe("POST /api/workflows/:id/publish", () => {
		it("publishes the draft as version 1 and says where the version is", async () => {
			const { id: workflowId } = await create(alice);
			const before = Date.now();

			const res = await publish(alice, workflowId);

			expect(res.status).toBe(201);
			expect(VersionSummarySchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body.version).toBe(1);
			expect(Math.abs(new Date(res.body.publishedAt).getTime() - before)).toBeLessThan(60_000);
			expect(res.headers.location).toBe(`/api/workflows/${workflowId}/versions/1`);

			const stored = await send(app, alice.cookie, "get", res.headers.location);
			expect(stored.status).toBe(200);
			expect(stored.body).toEqual({ version: 1, publishedAt: res.body.publishedAt, definition: { ...draftOf(workflowId), version: 1 } });
		});

		it("takes no body, an empty object, or the revision of the draft, and publishes an unchanged draft again", async () => {
			const { id: workflowId } = await create(alice);

			const results = [await publish(alice, workflowId), await publish(alice, workflowId, {}), await publish(alice, workflowId, { revision: 1 })];

			expect(results.map((res) => res.status)).toEqual([201, 201, 201]);
			expect(results.map((res) => res.body.version)).toEqual([1, 2, 3]);
			expect(results.map((res) => res.headers.location)).toEqual([1, 2, 3].map((n) => `/api/workflows/${workflowId}/versions/${n}`));
		});

		it("shows as the latest version of the workflow", async () => {
			const created = await create(alice);
			expect(created.latestVersion).toBeNull();

			await publish(alice, created.id);
			await publish(alice, created.id);

			expect((await workflow(alice, created.id)).latestVersion).toBe(2);
			const list = await as(alice, "get", "/workflows");
			expect(list.body.workflows[0]).toMatchObject({ id: created.id, latestVersion: 2 });
		});

		it("changes nothing but the versions: the draft keeps its revision, and the workflow its updatedAt", async () => {
			const created = await create(alice);
			await t.pool.query("UPDATE workflows SET updated_at = '2020-01-01T00:00:00Z' WHERE id = $1", [created.id]);
			await t.pool.query("UPDATE workflow_drafts SET updated_at = '2020-01-01T00:00:00Z' WHERE workflow_id = $1", [created.id]);
			const workflowBefore = await workflow(alice, created.id);
			const draftBefore = await draft(alice, created.id);

			expect((await publish(alice, created.id)).status).toBe(201);

			expect(await workflow(alice, created.id)).toEqual({ ...workflowBefore, latestVersion: 1 });
			expect(await draft(alice, created.id)).toEqual(draftBefore);
			expect(draftBefore).toMatchObject({ revision: 1, definition: { version: 0 } });
		});

		it("keeps a version as it was published when the draft is saved again", async () => {
			const { id: workflowId } = await create(alice);
			await publish(alice, workflowId);
			const changed = draftOf(workflowId, [node(1, "manualTrigger"), node(2, "log", { config: { message: "changed" } })]);

			expect((await save(alice, workflowId, 1, changed)).status).toBe(200);

			expect((await version(alice, workflowId, 1)).body.definition).toEqual({ ...draftOf(workflowId), version: 1 });

			expect((await publish(alice, workflowId)).body.version).toBe(2);
			expect((await version(alice, workflowId, 1)).body.definition).toEqual({ ...draftOf(workflowId), version: 1 });
			expect((await version(alice, workflowId, 2)).body.definition).toEqual({ ...changed, version: 2 });
		});

		describe("a draft that is not valid", () => {
			it("is refused with 422 and the error list the validate route returns", async () => {
				const { id: workflowId } = await create(alice, brokenDraftOf);
				const validation = await validate(alice, workflowId);

				const res = await publish(alice, workflowId);

				expect(res.status).toBe(422);
				expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
				expect(res.body).toMatchObject({ error: expect.any(String), code: "WORKFLOW_INVALID" });
				expect(res.body.details).toHaveLength(2);
				expect(res.body.details).toEqual(validation.body.errors);
				expect(res.headers.location).toBeUndefined();
			});

			it("is not published", async () => {
				const { id: workflowId } = await create(alice, brokenDraftOf);

				await publish(alice, workflowId);

				expect(await versions(alice, workflowId)).toEqual({ versions: [], nextCursor: null });
				expect((await workflow(alice, workflowId)).latestVersion).toBeNull();
			});

			it("is what a new workflow starts with: its empty draft has no trigger", async () => {
				const created = await as(alice, "post", "/workflows", { name: "Orders" });

				const res = await publish(alice, created.body.id);

				expect(res.status).toBe(422);
				expect(res.body.details).toEqual([{ code: "NO_TRIGGER", message: "Workflow must have exactly one trigger node" }]);
			});

			it("is published once it is repaired", async () => {
				const { id: workflowId } = await create(alice, brokenDraftOf);
				expect((await publish(alice, workflowId)).status).toBe(422);

				expect((await save(alice, workflowId, 1)).status).toBe(200);

				expect((await publish(alice, workflowId)).status).toBe(201);
			});
		});

		describe("with a revision", () => {
			it.each([
				["older than the draft", 1],
				["newer than the draft", 9],
			])("refuses a revision that is %s with 409 and names the current one", async (_label, revision) => {
				const { id: workflowId } = await create(alice);
				expect((await save(alice, workflowId, 1)).status).toBe(200);

				const res = await publish(alice, workflowId, { revision });

				expect(res.status).toBe(409);
				expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
				expect(res.body).toEqual({ error: expect.any(String), code: "DRAFT_CONFLICT", details: [{ revision: 2 }] });
				expect(numbers(await versions(alice, workflowId))).toEqual([]);
			});

			it("publishes when the draft is at that revision", async () => {
				const { id: workflowId } = await create(alice);
				expect((await save(alice, workflowId, 1)).status).toBe(200);

				const res = await publish(alice, workflowId, { revision: 2 });

				expect(res.status).toBe(201);
				expect(res.body.version).toBe(1);
			});

			it("never publishes a draft other than the one at that revision, however a save falls", async () => {
				for (let round = 0; round < 8; round++) {
					const { id: workflowId } = await create(alice);
					const changed = draftOf(workflowId, [node(1, "manualTrigger"), node(2, "log", { config: { message: `round ${round}` } })]);

					const [published, saved] = await Promise.all([publish(alice, workflowId, { revision: 1 }), save(alice, workflowId, 1, changed)]);

					expect(saved.status).toBe(200);
					if (published.status === 201) {
						// The publish came first: the version holds the draft as it was at revision 1.
						expect((await version(alice, workflowId, 1)).body.definition).toEqual({ ...draftOf(workflowId), version: 1 });
					} else {
						expect(published.status).toBe(409);
						expect(published.body).toMatchObject({ code: "DRAFT_CONFLICT", details: [{ revision: 2 }] });
						expect(numbers(await versions(alice, workflowId))).toEqual([]);
					}
				}
			});
		});

		describe("an archived workflow", () => {
			it("is refused with 409", async () => {
				const { id: workflowId } = await create(alice);
				await archive(alice, workflowId);

				const res = await publish(alice, workflowId);

				expect(res.status).toBe(409);
				expect(res.body).toEqual({ error: expect.any(String), code: "WORKFLOW_ARCHIVED" });
				expect(numbers(await versions(alice, workflowId))).toEqual([]);
			});

			it("is published again once it is restored", async () => {
				const { id: workflowId } = await create(alice);
				await archive(alice, workflowId);
				await archive(alice, workflowId, false);

				expect((await publish(alice, workflowId)).status).toBe(201);
			});
		});

		describe("the order of refusals", () => {
			it("names the archive before a stale revision and an invalid draft", async () => {
				const { id: workflowId } = await create(alice, brokenDraftOf);
				await archive(alice, workflowId);

				const res = await publish(alice, workflowId, { revision: 7 });

				expect(res.status).toBe(409);
				expect(res.body.code).toBe("WORKFLOW_ARCHIVED");
			});

			it("names a stale revision before an invalid draft", async () => {
				const { id: workflowId } = await create(alice, brokenDraftOf);

				const res = await publish(alice, workflowId, { revision: 7 });

				expect(res.status).toBe(409);
				expect(res.body).toMatchObject({ code: "DRAFT_CONFLICT", details: [{ revision: 1 }] });
			});
		});

		it("gives publishes made at the same moment the versions n and n + 1, never a duplicate or an error", async () => {
			// Repeated, because a single round can pass by luck when the publishes do not overlap.
			for (let round = 0; round < 3; round++) {
				const { id: workflowId } = await create(alice);
				await publish(alice, workflowId);

				const results = await Promise.all([1, 2, 3, 4, 5, 6].map(() => publish(alice, workflowId)));

				expect(results.map((res) => res.status)).toEqual(Array(6).fill(201));
				expect(results.map((res) => res.body.version).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6, 7]);
				expect(numbers(await versions(alice, workflowId))).toEqual([7, 6, 5, 4, 3, 2, 1]);
			}
		});

		it("answers a stored draft that is not a definition with a 500, logs it, and publishes nothing", async () => {
			const { id: workflowId } = await create(alice);
			await corruptDraft(workflowId);
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});

			const res = await publish(alice, workflowId);

			expect(res.status).toBe(500);
			expect(res.body).toEqual({ error: "Internal server error", code: "INTERNAL_ERROR" });
			expect(logged).toHaveBeenCalledTimes(1);
			expect(numbers(await versions(alice, workflowId))).toEqual([]);
		});
	});

	describe("GET /api/workflows/:id/versions", () => {
		/** A workflow of alice with this many versions. */
		async function publishedTimes(count: number): Promise<string> {
			const { id: workflowId } = await create(alice);
			for (let n = 0; n < count; n++) expect((await publish(alice, workflowId)).status).toBe(201);
			return workflowId;
		}

		it("returns an empty list for a workflow that was never published", async () => {
			const { id: workflowId } = await create(alice);

			expect(await versions(alice, workflowId)).toEqual({ versions: [], nextCursor: null });
		});

		it("lists the versions newest first, each with the time it was published and without its definition", async () => {
			const { id: workflowId } = await create(alice);
			const first = (await publish(alice, workflowId)).body;
			const second = (await publish(alice, workflowId)).body;

			expect(await versions(alice, workflowId)).toEqual({ versions: [second, first], nextCursor: null });
			expect(second.version).toBe(2);
		});

		it("lists the versions of this workflow only", async () => {
			const workflowId = await publishedTimes(2);
			const other = await publishedTimes(3);

			expect(numbers(await versions(alice, workflowId))).toEqual([2, 1]);
			expect(numbers(await versions(alice, other))).toEqual([3, 2, 1]);
		});

		it("still lists the versions of an archived workflow", async () => {
			const workflowId = await publishedTimes(2);
			await archive(alice, workflowId);

			expect(numbers(await versions(alice, workflowId))).toEqual([2, 1]);
		});

		it("pages through the versions with limit and cursor", async () => {
			const workflowId = await publishedTimes(5);

			const first = await versions(alice, workflowId, "?limit=2");
			expect(numbers(first)).toEqual([5, 4]);
			expect(first.nextCursor).toEqual(expect.any(String));

			const second = await versions(alice, workflowId, `?limit=2&cursor=${first.nextCursor}`);
			expect(numbers(second)).toEqual([3, 2]);

			const third = await versions(alice, workflowId, `?limit=2&cursor=${second.nextCursor}`);
			expect(third).toEqual({ versions: [{ version: 1, publishedAt: expect.any(String) }], nextCursor: null });
		});

		it("has no next page when the last page is exactly full", async () => {
			const workflowId = await publishedTimes(2);

			expect((await versions(alice, workflowId, "?limit=2")).nextCursor).toBeNull();
		});

		it("continues where the page ended when a version is published in the meantime", async () => {
			const workflowId = await publishedTimes(3);
			const first = await versions(alice, workflowId, "?limit=2");

			await publish(alice, workflowId);

			expect(numbers(await versions(alice, workflowId, `?limit=2&cursor=${first.nextCursor}`))).toEqual([1]);
		});
	});

	describe("GET /api/workflows/:id/versions/:version", () => {
		it("returns the version with its definition, which carries the workflow's id and the version's number", async () => {
			const { id: workflowId } = await create(alice);
			const published = (await publish(alice, workflowId)).body;

			const res = await version(alice, workflowId, 1);

			expect(res.status).toBe(200);
			expect(VersionResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toEqual({ version: 1, publishedAt: published.publishedAt, definition: { ...draftOf(workflowId), version: 1 } });
		});

		it("still returns a version of an archived workflow", async () => {
			const { id: workflowId } = await create(alice);
			await publish(alice, workflowId);
			await archive(alice, workflowId);

			expect((await version(alice, workflowId, 1)).status).toBe(200);
		});

		it.each([2, 2_147_483_647])("answers version %d, which does not exist, with a 404 that says so", async (number) => {
			const { id: workflowId } = await create(alice);
			await publish(alice, workflowId);

			const res = await version(alice, workflowId, number);

			expect(res.status).toBe(404);
			expect(res.body).toEqual(VERSION_NOT_FOUND);
		});

		it.each(["0", "01", "1.0", "1e0", "+1", "-1", "0x1", "1%20", "one", "latest", "2147483648", "99999999999999999999"])(
			"answers %j, which is not a version number, like a version that does not exist",
			async (text) => {
				const { id: workflowId } = await create(alice);
				await publish(alice, workflowId);

				const res = await version(alice, workflowId, text);

				expect(res.status).toBe(404);
				expect(res.body).toEqual(VERSION_NOT_FOUND);
			},
		);

		it("does not say whether a workflow of another user has a version, or what a version number is", async () => {
			const { id: workflowId } = await create(alice);
			await publish(alice, workflowId);

			for (const number of ["1", "2", "latest"]) {
				const foreign = await version(bob, workflowId, number);
				const missing = await version(bob, UNKNOWN_ID, number);

				expect(foreign.status).toBe(404);
				expect(foreign.body).toEqual(WORKFLOW_NOT_FOUND);
				expect(missing.body).toEqual(WORKFLOW_NOT_FOUND);
			}
		});

		it("does not reach a version of another workflow", async () => {
			const { id: workflowId } = await create(alice);
			const other = await create(alice);
			await publish(alice, other.id);

			expect((await version(alice, workflowId, 1)).body).toEqual(VERSION_NOT_FOUND);
		});
	});
});
