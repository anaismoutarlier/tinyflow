import { describe, it, expect } from "vitest";
import request from "supertest";
import { ValidateWorkflowResponseSchema, type WorkflowDefinition } from "@tinyflow/schemas";
import { SESSION, definition, edge, id, makeTestApp, node } from "./test-helpers.js";

const VALIDATE = "/api/workflows/validate";

// The store as far as this route reads it: the user has one credential, for one host (decisions F28, F29).
const store = { listCredentials: async () => [{ id: id(1), name: "stripe_live", kind: "apiKey", allowedHosts: ["api.stripe.com"], keyId: "k", createdAt: new Date(), updatedAt: new Date() }] } as never;

const validate = (body: unknown) => request(makeTestApp(undefined, { store }).app).post(VALIDATE).set("Cookie", SESSION).send(body as object);

/** Validates a definition that is well-formed and returns the codes the validator reported. */
async function codesFor(workflow: WorkflowDefinition): Promise<string[]> {
	const res = await validate({ definition: workflow });
	expect(res.status).toBe(200);
	expect(res.body.valid).toBe(res.body.errors.length === 0);
	return res.body.errors.map((error: { code: string }) => error.code);
}

// trigger -> set -> ifElse -> (true) log -> end, (false) end
const valid = definition(
	[
		node(1, "manualTrigger", { name: "start", config: { defaultPayload: { n: 1 } } }),
		node(2, "set", { name: "shape", config: { fields: [{ name: "total", value: "{{ trigger.n }}" }] } }),
		node(3, "ifElse", { config: { condition: "{{ nodes.shape.output.total }}" } }),
		node(4, "log", { config: { message: "total is {{ input.total }}" } }),
		node(5, "end"),
		node(6, "end", { config: { output: { skipped: true } } }),
	],
	[edge(1, 1, 2), edge(2, 2, 3), edge(3, 3, 4, { from: "true" }), edge(4, 4, 5), edge(5, 3, 6, { from: "false" })],
);

describe("POST /api/workflows/validate", () => {
	it("requires a session", async () => {
		const res = await request(makeTestApp().app).post(VALIDATE).send({ definition: valid });

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Authentication required", code: "UNAUTHENTICATED" });
	});

	it("answers a valid definition with 200 { valid: true, errors: [] }", async () => {
		const res = await validate({ definition: valid });

		expect(res.status).toBe(200);
		expect(res.body).toEqual({ valid: true, errors: [] });
	});

	it("answers a structurally invalid definition with 200 and the errors as data", async () => {
		const res = await validate({ definition: definition([node(1, "set", { config: { fields: [] } }), node(2, "end")], [edge(1, 1, 2)]) });

		expect(res.status).toBe(200);
		expect(ValidateWorkflowResponseSchema.strict().safeParse(res.body).success).toBe(true);
		expect(res.body).toEqual({ valid: false, errors: [{ code: "NO_TRIGGER", message: "Workflow must have exactly one trigger node" }] });
	});

	it("names the node and the edge an error is about", async () => {
		const res = await validate({ definition: definition([node(1, "manualTrigger"), node(2, "end")], [edge(1, 1, 2, { from: "maybe" })]) });

		expect(res.body.errors).toEqual([{ code: "INVALID_SOURCE_PORT", message: expect.stringContaining('"maybe"'), nodeId: id(1), edgeId: id(501) }]);
	});

	it("reports all errors of a definition, not only the first", async () => {
		// scheduleTrigger is the one kind without an implementation; as a second trigger it adds an error of its own,
		// and with two triggers the validator does not ask what is reachable.
		const codes = await codesFor(definition([node(1, "manualTrigger"), node(2, "set"), node(3, "scheduleTrigger")], [edge(1, 1, 2)]));

		expect(codes.sort()).toEqual(["INVALID_NODE_CONFIG", "MULTIPLE_TRIGGERS", "UNKNOWN_NODE_KIND"]);
	});

	it("accepts the empty draft a new workflow starts with, and reports the missing trigger", async () => {
		expect(await codesFor(definition([], []))).toEqual(["NO_TRIGGER"]);
	});

	it("does not need the workflow to exist", async () => {
		// The id inside the definition is not looked up anywhere: the route is stateless.
		const res = await validate({ definition: { ...valid, id: id(123456) } });

		expect(res.body).toEqual({ valid: true, errors: [] });
	});

	describe("an HTTP request (decisions F25 and F47)", () => {
		const calling = (config: Record<string, unknown>): WorkflowDefinition =>
			definition([node(1, "manualTrigger", { name: "start" }), node(2, "httpRequest", { config }), node(3, "end")], [edge(1, 1, 2), edge(2, 2, 3)]);

		it("is valid for a public address, written out or with a part read from the run", async () => {
			expect(await codesFor(calling({ url: "https://api.example.com/orders" }))).toEqual([]);
			expect(await codesFor(calling({ method: "POST", url: "https://api.example.com/orders/{{ trigger.id }}", body: { total: "{{ input.total }}" } }))).toEqual([]);
		});

		it.each([
			"http://localhost:8080/orders",
			"http://127.0.0.1/",
			"http://10.0.0.5/internal",
			"http://169.254.169.254/latest/meta-data",
			"http://[::1]:3000/",
			"ftp://files.example.com/report.csv",
			"https://user:secret@api.example.com/",
		])("is an error of the node's config for %s", async (url) => {
			const res = await validate({ definition: calling({ url }) });

			expect(res.status).toBe(200);
			expect(res.body.errors).toEqual([{ code: "INVALID_NODE_CONFIG", message: expect.stringContaining("url: "), nodeId: id(2) }]);
			// The error says what is wrong with the URL and never repeats what stands before the @.
			expect(res.body.errors[0].message).not.toContain("secret");
		});

		it("is valid for a private address that the installation states as an exception, and for no other", async () => {
			const { app } = makeTestApp({ allowedPrivateHosts: ["localhost:8080", "10.0.0.5:80"] });
			const codes = async (url: string): Promise<string[]> => {
				const res = await request(app).post(VALIDATE).set("Cookie", SESSION).send({ definition: calling({ url }) });
				expect(res.status).toBe(200);
				return res.body.errors.map((error: { code: string }) => error.code);
			};

			expect(await codes("http://localhost:8080/orders")).toEqual([]);
			expect(await codes("http://10.0.0.5/internal")).toEqual([]);
			// The exception is a host and a port: another port of the same host is not one.
			expect(await codes("http://localhost:8081/orders")).toEqual(["INVALID_NODE_CONFIG"]);
			expect(await codes("http://10.0.0.6/internal")).toEqual(["INVALID_NODE_CONFIG"]);
		});
	});

	describe("every validator code can be reached through the route", () => {
		const trigger = node(1, "manualTrigger");
		const cases: [code: string, workflow: WorkflowDefinition][] = [
			["NO_TRIGGER", definition([node(2, "end")], [])],
			["MULTIPLE_TRIGGERS", definition([trigger, node(2, "manualTrigger")], [])],
			["TRIGGER_HAS_INCOMING", definition([trigger, node(2, "log")], [edge(1, 1, 2), edge(2, 2, 1)])],
			["DUPLICATE_NODE_ID", definition([trigger, node(2, "end"), node(2, "end")], [edge(1, 1, 2)])],
			["DUPLICATE_NODE_NAME", definition([trigger, node(2, "log", { name: "twice" }), node(3, "end", { name: "twice" })], [edge(1, 1, 2), edge(2, 2, 3)])],
			["DUPLICATE_EDGE_ID", definition([trigger, node(2, "log"), node(3, "end")], [edge(1, 1, 2), { ...edge(2, 2, 3), id: id(501) }])],
			["INVALID_EDGE_SOURCE", definition([trigger, node(2, "end")], [edge(1, 1, 2), edge(2, 99, 2)])],
			["INVALID_EDGE_TARGET", definition([trigger], [edge(1, 1, 99)])],
			["CYCLE_DETECTED", definition([trigger, node(2, "log"), node(3, "log")], [edge(1, 1, 2), edge(2, 2, 3), edge(3, 3, 2)])],
			["UNREACHABLE_NODE", definition([trigger, node(2, "end")], [])],
			[
				"MULTIPLE_INCOMING_EDGES",
				definition(
					[trigger, node(2, "ifElse", { config: { condition: true } }), node(3, "end")],
					[edge(1, 1, 2), edge(2, 2, 3, { from: "true" }), edge(3, 2, 3, { from: "false" })],
				),
			],
			["UNKNOWN_NODE_KIND", definition([node(1, "scheduleTrigger")], [])],
			["INVALID_NODE_CONFIG", definition([trigger, node(2, "ifElse", { config: { condition: "{{ input.a" } })], [edge(1, 1, 2)])],
			["INVALID_REFERENCE", definition([trigger, node(2, "end", { config: { output: "{{ nodes.missing.output }}" } })], [edge(1, 1, 2)])],
			["INVALID_SOURCE_PORT", definition([trigger, node(2, "end")], [edge(1, 1, 2, { from: "true" })])],
			["INVALID_TARGET_PORT", definition([trigger, node(2, "end")], [edge(1, 1, 2, { to: "left" })])],
			["CREDENTIAL_NOT_ALLOWED", definition([trigger, node(2, "end", { config: { output: "{{ credentials.stripe_live }}" } })], [edge(1, 1, 2)])],
			["CREDENTIAL_NOT_FOUND", definition([trigger, node(2, "httpRequest", { config: { url: "https://api.stripe.com", headers: { "X-Key": "{{ credentials.github }}" } } })], [edge(1, 1, 2)])],
			["CREDENTIAL_HOST_NOT_ALLOWED", definition([trigger, node(2, "httpRequest", { config: { url: "https://api.example.com", headers: { "X-Key": "{{ credentials.stripe_live }}" } } })], [edge(1, 1, 2)])],
		];

		it.each(cases)("%s", async (code, workflow) => {
			const res = await validate({ definition: workflow });

			expect(res.status).toBe(200);
			expect(res.body.valid).toBe(false);
			expect(res.body.errors.map((error: { code: string }) => error.code)).toContain(code);
			for (const error of res.body.errors) {
				expect(error.message).toEqual(expect.any(String));
			}
		});

		it("covers the codes the validator can produce", () => {
			// The codes are part of the API contract. A new one belongs in the list above.
			expect(cases.map(([code]) => code)).toHaveLength(19);
			expect(new Set(cases.map(([code]) => code)).size).toBe(19);
		});
	});

	describe("a body of the wrong shape is a 400, not an answer", () => {
		const wrong: [name: string, body: unknown, path: (string | number)[]][] = [
			["no definition", {}, ["definition"]],
			["a definition that is not an object", { definition: "nodes" }, ["definition"]],
			["an unknown schema version", { definition: { ...valid, schemaVersion: 2 } }, ["definition", "schemaVersion"]],
			["a workflow id that is not a UUID", { definition: { ...valid, id: "wf-1" } }, ["definition", "id"]],
			["a negative version", { definition: { ...valid, version: -1 } }, ["definition", "version"]],
			["nodes that are not a list", { definition: { ...valid, nodes: {} } }, ["definition", "nodes"]],
			["a node kind that does not exist", { definition: definition([node(1, "teleport" as never)], []) }, ["definition", "nodes", 0, "kind"]],
			["a node id that is not a UUID", { definition: definition([{ ...node(1, "end"), id: "n1" }], []) }, ["definition", "nodes", 0, "id"]],
			["a node name that is not an identifier", { definition: definition([node(1, "end", { name: "my node" })], []) }, ["definition", "nodes", 0, "name"]],
			["a reserved node name", { definition: definition([node(1, "end", { name: "__proto__" })], []) }, ["definition", "nodes", 0, "name"]],
			["a config that is not an object", { definition: definition([node(1, "end", { config: [] as never })], []) }, ["definition", "nodes", 0, "config"]],
			["a node without a position", { definition: definition([{ ...node(1, "end"), position: undefined as never }], []) }, ["definition", "nodes", 0, "position"]],
			["an edge without a target", { definition: definition([node(1, "end")], [{ ...edge(1, 1, 2), to: undefined as never }]) }, ["definition", "edges", 0, "to"]],
			["a key next to the definition", { definition: valid, revision: 3 }, []],
		];

		it.each(wrong)("%s", async (_name, body, path) => {
			const res = await validate(body);

			expect(res.status).toBe(400);
			expect(res.body.code).toBe("VALIDATION_FAILED");
			expect(res.body.error).toEqual(expect.any(String));
			expect(res.body.details).toContainEqual({ path, message: expect.any(String) });
			expect(res.body).not.toHaveProperty("valid");
		});

		it.each([
			["an empty list", []],
			["a list around a valid body", [{ definition: valid }]],
		])("%s", async (_name, body) => {
			const res = await validate(body);

			expect(res.status).toBe(400);
			expect(res.body.code).toBe("VALIDATION_FAILED");
		});

		it("an empty body", async () => {
			const res = await request(makeTestApp().app).post(VALIDATE).set("Cookie", SESSION);

			expect(res.status).toBe(400);
			expect(res.body.code).toBe("VALIDATION_FAILED");
		});
	});

	describe("hostile input", () => {
		// The validator runs on the API's only thread. These fail by timing out if
		// its cost grows faster than the body limit allows for.
		const chain = (count: number, config: Record<string, unknown> = {}) => ({
			nodes: [node(1, "manualTrigger", { name: "start" }), ...Array.from({ length: count }, (_, i) => node(i + 2, "log", { config }))],
			edges: Array.from({ length: count }, (_, i) => edge(i, i + 1, i + 2)),
		});

		it("validates a chain of thousands of nodes", async () => {
			const { nodes, edges } = chain(3000);

			const res = await validate({ definition: definition(nodes, edges) });

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ valid: true, errors: [] });
		});

		it("validates a long chain in which every node reads the output of the first", async () => {
			const { nodes, edges } = chain(2000, { message: "{{ nodes.start.output.n }}" });

			const res = await validate({ definition: definition(nodes, edges) });

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ valid: true, errors: [] });
		});

		it("reports a cycle that runs through thousands of nodes", async () => {
			const { nodes, edges } = chain(3000);

			const res = await validate({ definition: definition(nodes, [...edges, edge(3000, 3001, 2)]) });

			expect(res.status).toBe(200);
			expect(res.body.errors.map((error: { code: string }) => error.code).sort()).toEqual(["CYCLE_DETECTED", "MULTIPLE_INCOMING_EDGES"]);
		});

		it("is not polluted by a __proto__ key in a config", async () => {
			const body = JSON.stringify({ definition: definition([node(1, "manualTrigger")], []) }).replace('"config":{}', '"config":{"__proto__":{"polluted":true}}');

			const res = await request(makeTestApp().app).post(VALIDATE).set("Cookie", SESSION).set("Content-Type", "application/json").send(body);

			expect(res.status).toBe(200);
			expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		});
	});
});
