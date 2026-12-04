import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { z } from "zod";
import { ApiErrorResponseSchema } from "@tinyflow/schemas";
import { ApiError, errorHandler } from "../errors.js";
import { JSON_BODY_LIMIT_BYTES, assertStorable, asyncHandler, notFound, parseBody, parseQuery, uuidParam } from "../http.js";
import { SESSION, definition, id, makeTestApp, node } from "./test-helpers.js";

const VALIDATE = "/api/workflows/validate";
const validBody = { definition: definition([node(1, "manualTrigger")], []) };

afterEach(() => {
	vi.restoreAllMocks();
});

describe("error format", () => {
	// One request per status the conventions name (system-design §11.2) that exists so far.
	const cases: { name: string; send: (app: express.Express) => request.Test; status: number; code: string }[] = [
		{
			name: "a body that is not JSON",
			send: (app) => request(app).post(VALIDATE).set("Cookie", SESSION).set("Content-Type", "application/json").send('{"definition": '),
			status: 400,
			code: "MALFORMED_JSON",
		},
		{
			name: "a body of the wrong shape",
			send: (app) => request(app).post(VALIDATE).set("Cookie", SESSION).send({ definition: { schemaVersion: 2 } }),
			status: 400,
			code: "VALIDATION_FAILED",
		},
		{
			name: "no session",
			send: (app) => request(app).get("/api/node-types"),
			status: 401,
			code: "UNAUTHENTICATED",
		},
		{
			name: "wrong credentials",
			send: (app) => request(app).post("/auth/login").send({ username: "nobody", password: "wrong" }),
			status: 401,
			code: "INVALID_CREDENTIALS",
		},
		{
			name: "an unknown route",
			send: (app) => request(app).get("/api/no-such-thing").set("Cookie", SESSION),
			status: 404,
			code: "NOT_FOUND",
		},
		{
			name: "a body over the limit",
			send: (app) =>
				request(app)
					.post(VALIDATE)
					.set("Cookie", SESSION)
					.send({ definition: validBody.definition, padding: "x".repeat(JSON_BODY_LIMIT_BYTES) }),
			status: 413,
			code: "PAYLOAD_TOO_LARGE",
		},
		{
			name: "a body that is not declared as JSON",
			send: (app) => request(app).post(VALIDATE).set("Cookie", SESSION).set("Content-Type", "text/plain").send(JSON.stringify(validBody)),
			status: 415,
			code: "UNSUPPORTED_MEDIA_TYPE",
		},
	];

	it.each(cases)("answers $name with $status $code as { error, code, details? }", async ({ send, status, code }) => {
		const res = await send(makeTestApp().app);

		expect(res.status).toBe(status);
		expect(res.headers["content-type"]).toMatch(/^application\/json/);
		expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
		expect(res.body.code).toBe(code);
		expect(res.body.error).toEqual(expect.any(String));
		expect(res.body.error).not.toBe("");
	});
});

describe("request bodies", () => {
	it("reads a body that is exactly as large as the limit", async () => {
		const body = { definition: validBody.definition, padding: "" };
		body.padding = "x".repeat(JSON_BODY_LIMIT_BYTES - Buffer.byteLength(JSON.stringify(body)));
		expect(Buffer.byteLength(JSON.stringify(body))).toBe(JSON_BODY_LIMIT_BYTES);

		const res = await request(makeTestApp().app).post(VALIDATE).set("Cookie", SESSION).send(body);

		// Read in full, then refused for the extra key: the size was not the problem.
		expect(res.status).toBe(400);
		expect(res.body.code).toBe("VALIDATION_FAILED");
	});

	it("sets the limit to 1 MB", () => {
		expect(JSON_BODY_LIMIT_BYTES).toBe(1024 * 1024);
	});

	it("refuses a body one byte over the limit and says what the limit is", async () => {
		const body = { definition: validBody.definition, padding: "" };
		body.padding = "x".repeat(JSON_BODY_LIMIT_BYTES - Buffer.byteLength(JSON.stringify(body)) + 1);

		const res = await request(makeTestApp().app).post(VALIDATE).set("Cookie", SESSION).send(body);

		expect(res.status).toBe(413);
		expect(res.body.code).toBe("PAYLOAD_TOO_LARGE");
		expect(res.body.error).toContain(String(JSON_BODY_LIMIT_BYTES));
	});

	it("accepts application/json with a charset parameter", async () => {
		const res = await request(makeTestApp().app)
			.post(VALIDATE)
			.set("Cookie", SESSION)
			.set("Content-Type", "application/json; charset=utf-8")
			.send(JSON.stringify(validBody));

		expect(res.status).toBe(200);
	});

	it.each(["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonp", "application/merge-patch+json"])(
		"refuses a body sent as %s",
		async (contentType) => {
			const res = await request(makeTestApp().app).post(VALIDATE).set("Cookie", SESSION).set("Content-Type", contentType).send(JSON.stringify(validBody));

			expect(res.status).toBe(415);
			expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
		},
	);

	it("refuses a body sent without any content type", async () => {
		// A Buffer is the one thing supertest sends without choosing a content type itself.
		const res = await request(makeTestApp().app)
			.post(VALIDATE)
			.set("Cookie", SESSION)
			.send(Buffer.from(JSON.stringify(validBody)) as never);

		expect(res.status).toBe(415);
		expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
	});

	it("applies the content type rule to the auth routes too", async () => {
		const res = await request(makeTestApp().app).post("/auth/login").set("Content-Type", "text/plain").send('{"username":"a","password":"b"}');

		expect(res.status).toBe(415);
		expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
	});

	it("does not ask for a content type when a POST has no body", async () => {
		// Publish and cancel will be such requests. Logout is the one that exists today.
		const res = await request(makeTestApp().app).post("/auth/logout").set("Cookie", SESSION);

		expect(res.status).toBe(200);
	});

	it("does not ask a GET for a content type", async () => {
		const res = await request(makeTestApp().app).get("/api/node-types").set("Cookie", SESSION).set("Content-Type", "text/plain");

		expect(res.status).toBe(200);
	});

	it.each(['"just a string"', "42", "null", "{'single': 'quotes'}", "{"])("answers the non-JSON body %s with 400 MALFORMED_JSON, without echoing it", async (body) => {
		const res = await request(makeTestApp().app).post(VALIDATE).set("Cookie", SESSION).set("Content-Type", "application/json").send(body);

		expect(res.status).toBe(400);
		expect(res.body).toEqual({ error: expect.any(String), code: "MALFORMED_JSON" });
		expect(res.text).not.toContain("single");
	});

	it("answers a body nested thousands of levels deep without failing", async () => {
		const deep = `${"[".repeat(50_000)}${"]".repeat(50_000)}`;
		const body = `{"definition":${JSON.stringify(definition([node(1, "manualTrigger")], [])).replace('"config":{}', `"config":{"defaultPayload":${deep}}`)}}`;

		const res = await request(makeTestApp().app).post(VALIDATE).set("Cookie", SESSION).set("Content-Type", "application/json").send(body);

		// Either the parser gives up (400) or the validator reports the config (200); never a 500.
		expect([200, 400]).toContain(res.status);
		if (res.status === 200) {
			expect(res.body.valid).toBe(false);
			expect(res.body.errors.map((e: { code: string }) => e.code)).toEqual(["INVALID_NODE_CONFIG"]);
		}
	});

	it("does not read the body of a request without a session", async () => {
		const malformed = await request(makeTestApp().app).post(VALIDATE).set("Content-Type", "application/json").send("{");
		const wrongType = await request(makeTestApp().app).post(VALIDATE).set("Content-Type", "text/plain").send("hello");

		expect(malformed.status).toBe(401);
		expect(wrongType.status).toBe(401);
	});
});

describe("unknown routes", () => {
	it("answers with a JSON 404 outside /api", async () => {
		const res = await request(makeTestApp().app).get("/no-such-page");

		expect(res.status).toBe(404);
		expect(res.body).toEqual({ error: "Not found", code: "NOT_FOUND" });
	});

	it("answers a known path with the wrong method like an unknown route", async () => {
		const res = await request(makeTestApp().app).delete("/api/node-types").set("Cookie", SESSION);

		expect(res.status).toBe(404);
		expect(res.body.code).toBe("NOT_FOUND");
	});

	it("does not tell a caller without a session which /api routes exist", async () => {
		const unknown = await request(makeTestApp().app).get("/api/no-such-thing");
		const known = await request(makeTestApp().app).get("/api/node-types");

		expect(unknown.status).toBe(401);
		expect(unknown.body).toEqual(known.body);
	});

	it("keeps /health open", async () => {
		const res = await request(makeTestApp().app).get("/health");

		expect(res.status).toBe(200);
		expect(res.body).toEqual({ status: "ok" });
	});
});

// The helpers below are for the routes of the following steps; they are tested on a small app of their own.
describe("route helpers", () => {
	function miniApp(): express.Express {
		const app = express();
		app.use(express.json());

		const router = express.Router();
		router.param("id", uuidParam);
		router.get("/things/:id", (req, res) => {
			res.json({ id: req.params.id });
		});
		router.get(
			"/async/:outcome",
			asyncHandler(async (req, res) => {
				await Promise.resolve();
				if (req.params.outcome === "missing") throw new ApiError(404, "NOT_FOUND", "Workflow not found", [{ hint: "check the id" }]);
				if (req.params.outcome === "crash") throw new Error("connection to 10.0.0.5:5432 refused");
				res.json({ ok: true });
			}),
		);
		router.get(
			"/sync-throw",
			asyncHandler(() => {
				throw new Error("thrown before the first await");
			}),
		);
		router.post("/parse", (req, res) => {
			res.json(parseBody(z.object({ name: z.string().min(1), tags: z.array(z.string()).optional() }).strict(), req.body));
		});
		router.get("/query", (req, res) => {
			res.json(parseQuery(z.object({ q: z.string().min(2).optional(), page: z.string().optional() }).strict(), req.query));
		});
		router.post("/storable", (req, res) => {
			assertStorable(req.body.value, ["value"]);
			res.json({ ok: true });
		});
		router.get("/stored", () => {
			// Data of our own that does not match a schema is not the caller's mistake.
			z.object({ definition: z.string() }).parse({ definition: 42 });
		});
		router.get("/half-sent", (req, res, next) => {
			res.write("partial");
			next(new Error("failed after the response started"));
		});

		app.use(router);
		app.use(notFound);
		app.use(errorHandler);
		return app;
	}

	describe("uuidParam", () => {
		it("lets a UUID through", async () => {
			const res = await request(miniApp()).get(`/things/${id(1)}`);

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ id: id(1) });
		});

		it.each(["42", "not-a-uuid", "00000000-0000-4000-8000-00000000000", "00000000-0000-4000-8000-0000000000001", `${id(1)}'--`, "%00"])(
			"answers the id %s like a resource that does not exist",
			async (value) => {
				const res = await request(miniApp()).get(`/things/${value}`);

				expect(res.status).toBe(404);
				expect(res.body).toEqual({ error: "Not found", code: "NOT_FOUND" });
			},
		);
	});

	describe("asyncHandler", () => {
		it("sends the response of a handler that resolves", async () => {
			const res = await request(miniApp()).get("/async/fine");

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ ok: true });
		});

		it("turns a rejected ApiError into its status, code, and details", async () => {
			const res = await request(miniApp()).get("/async/missing");

			expect(res.status).toBe(404);
			expect(res.body).toEqual({ error: "Workflow not found", code: "NOT_FOUND", details: [{ hint: "check the id" }] });
		});

		it("turns any other rejection into a generic 500 and logs it", async () => {
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});

			const res = await request(miniApp()).get("/async/crash");

			expect(res.status).toBe(500);
			expect(res.body).toEqual({ error: "Internal server error", code: "INTERNAL_ERROR" });
			expect(res.text).not.toContain("10.0.0.5");
			expect(logged).toHaveBeenCalledTimes(1);
		});

		it("handles a handler that throws before its first await", async () => {
			vi.spyOn(console, "error").mockImplementation(() => {});

			const res = await request(miniApp()).get("/sync-throw");

			expect(res.status).toBe(500);
			expect(res.body.code).toBe("INTERNAL_ERROR");
		});
	});

	describe("parseBody", () => {
		it("returns the parsed body", async () => {
			const res = await request(miniApp()).post("/parse").send({ name: "a", tags: ["x"] });

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ name: "a", tags: ["x"] });
		});

		it("reports every issue with its path and message", async () => {
			const res = await request(miniApp())
				.post("/parse")
				.send({ name: "", tags: ["x", 7], extra: true });

			expect(res.status).toBe(400);
			expect(res.body.code).toBe("VALIDATION_FAILED");
			expect(res.body.details).toHaveLength(3);
			expect(res.body.details).toEqual(
				expect.arrayContaining([
					{ path: ["name"], message: expect.any(String) },
					{ path: ["tags", 1], message: expect.any(String) },
					{ path: [], message: expect.stringContaining("extra") },
				]),
			);
		});

		it("reports at most 100 issues", async () => {
			const res = await request(miniApp())
				.post("/parse")
				.send({ name: "a", tags: Array.from({ length: 500 }, () => 0) });

			expect(res.status).toBe(400);
			expect(res.body.details).toHaveLength(100);
		});
	});

	describe("parseQuery", () => {
		it("returns the parsed query string", async () => {
			const res = await request(miniApp()).get("/query?q=abc&page=2");

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ q: "abc", page: "2" });
		});

		it("answers a query string of the wrong shape with 400 and says it is the query string", async () => {
			const res = await request(miniApp()).get("/query?q=a&sort=name");

			expect(res.status).toBe(400);
			expect(ApiErrorResponseSchema.strict().safeParse(res.body).success).toBe(true);
			expect(res.body).toMatchObject({ error: "Query string is not valid", code: "VALIDATION_FAILED" });
			expect(res.body.details).toEqual(
				expect.arrayContaining([
					{ path: ["q"], message: expect.any(String) },
					{ path: [], message: expect.stringContaining("sort") },
				]),
			);
		});

		it.each(["q=ab&q=cd", "q[a]=b", "q[]=ab"])("refuses the parameter in %s, which does not arrive as text", async (query) => {
			const res = await request(miniApp()).get(`/query?${query}`);

			expect(res.status).toBe(400);
			expect(res.body.details).toEqual([{ path: ["q"], message: expect.any(String) }]);
		});
	});

	describe("assertStorable", () => {
		const store = (value: unknown) => request(miniApp()).post("/storable").send({ value });

		it.each([
			["text with an emoji and a line break", "done 🎉\n"],
			["a nested document", { list: [1, "two", null, { deep: [true] }], empty: {} }],
			["a number", 12.5],
			["null", null],
		])("lets %s through", async (_label, value) => {
			expect((await store(value)).status).toBe(200);
		});

		it.each([
			["a NUL character in a string", "a\u0000b", "$: string contains a NUL character"],
			["a NUL character deep inside", { nodes: [{ config: { text: "a\u0000b" } }] }, "$.nodes[0].config.text: string contains a NUL character"],
			["an unpaired surrogate", { items: ["fine", "broken \ud83d"] }, "$.items[1]: string contains an unpaired surrogate"],
			["a NUL character in a key", { "a\u0000b": 1 }, "$: key"],
		])("refuses %s with a 400 that says where it is", async (_label, value, message) => {
			const res = await store(value);

			expect(res.status).toBe(400);
			expect(res.body).toEqual({ error: "Request body is not valid", code: "VALIDATION_FAILED", details: [{ path: ["value"], message: expect.stringContaining(message) }] });
		});

		it("refuses a __proto__ key", async () => {
			const res = await request(miniApp()).post("/storable").set("Content-Type", "application/json").send('{"value":{"config":{"__proto__":{"admin":true}}}}');

			expect(res.status).toBe(400);
			expect(res.body.details).toEqual([{ path: ["value"], message: '$.config: key "__proto__" is not allowed' }]);
		});
	});

	describe("errorHandler", () => {
		it("does not blame the caller for a schema mismatch that parseBody did not raise", async () => {
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});

			const res = await request(miniApp()).get("/stored");

			expect(res.status).toBe(500);
			expect(res.body).toEqual({ error: "Internal server error", code: "INTERNAL_ERROR" });
			expect(logged).toHaveBeenCalledTimes(1);
		});

		it("does not try to send a second response once one has started", async () => {
			vi.spyOn(console, "error").mockImplementation(() => {});

			// Express closes the connection, which the client sees as an aborted response.
			await expect(request(miniApp()).get("/half-sent")).rejects.toThrow();
		});
	});
});
