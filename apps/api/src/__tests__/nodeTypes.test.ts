import { describe, it, expect } from "vitest";
import request from "supertest";
import { NodeRegistry } from "@tinyflow/engine";
import { builtinNodes } from "@tinyflow/nodes";
import { DEFAULT_RETRY_POLICY, NodeKindSchema, NodeTypesResponseSchema, type NodeType } from "@tinyflow/schemas";
import { createApp } from "../main.js";
import { SESSION, allowEveryLogin, makeTestApp } from "./test-helpers.js";

async function catalog(): Promise<NodeType[]> {
	const res = await request(makeTestApp().app).get("/api/node-types").set("Cookie", SESSION);
	expect(res.status).toBe(200);
	return res.body.nodeTypes;
}

const entry = async (kind: string): Promise<NodeType> => {
	const found = (await catalog()).find((type) => type.kind === kind);
	expect(found).toBeDefined();
	return found as NodeType;
};

describe("GET /api/node-types", () => {
	it("requires a session", async () => {
		const res = await request(makeTestApp().app).get("/api/node-types");

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Authentication required", code: "UNAUTHENTICATED" });
	});

	it("answers in the documented shape", async () => {
		const res = await request(makeTestApp().app).get("/api/node-types").set("Cookie", SESSION);

		expect(res.status).toBe(200);
		expect(Object.keys(res.body)).toEqual(["nodeTypes"]);
		expect(NodeTypesResponseSchema.strict().safeParse(res.body).success).toBe(true);
		for (const type of res.body.nodeTypes) {
			expect(Object.keys(type).sort()).toEqual(["category", "configSchema", "defaultRetry", "kind", "ports", "secretFields"]);
		}
	});

	it("has one entry per registered node, in registration order", async () => {
		expect((await catalog()).map((type) => type.kind)).toEqual(builtinNodes.map((node) => node.kind));
	});

	it("offers no kind that has no implementation", async () => {
		const offered = new Set((await catalog()).map((type) => type.kind));
		const unimplemented = NodeKindSchema.options.filter((kind) => !builtinNodes.some((node) => node.kind === kind));

		expect(unimplemented).toEqual(["scheduleTrigger"]);
		for (const kind of unimplemented) {
			expect(offered.has(kind)).toBe(false);
		}
	});

	it("follows the registry it was given", async () => {
		const registry = new NodeRegistry();
		registry.register(builtinNodes[0]);
		const sessions = { create: async () => ({ token: "t", expiresAt: new Date() }), validate: async () => "user-1", destroy: async () => {} };
		const app = createApp({ db: {} as never, store: {} as never, sessions, registry, loginLimiter: allowEveryLogin });

		const res = await request(app).get("/api/node-types").set("Cookie", "tinyflow_session=t");

		expect(res.body.nodeTypes.map((type: NodeType) => type.kind)).toEqual([builtinNodes[0].kind]);
	});

	it("reports the category and the ports of every node", async () => {
		const summary = (await catalog()).map(({ kind, category, ports }) => ({ kind, category, ports }));

		expect(summary).toEqual([
			{ kind: "manualTrigger", category: "trigger", ports: { inputs: [], outputs: ["default"] } },
			{ kind: "webhookTrigger", category: "trigger", ports: { inputs: [], outputs: ["default"] } },
			{ kind: "set", category: "transform", ports: { inputs: ["default"], outputs: ["default"] } },
			{ kind: "ifElse", category: "control", ports: { inputs: ["default"], outputs: ["true", "false"] } },
			{ kind: "filter", category: "control", ports: { inputs: ["default"], outputs: ["pass"] } },
			{ kind: "delay", category: "control", ports: { inputs: ["default"], outputs: ["default"] } },
			{ kind: "httpRequest", category: "action", ports: { inputs: ["default"], outputs: ["default"] } },
			{ kind: "log", category: "utility", ports: { inputs: ["default"], outputs: ["default"] } },
			{ kind: "end", category: "control", ports: { inputs: ["default"], outputs: [] } },
		]);
	});

	describe("defaultRetry (decision F42)", () => {
		it("is one attempt for every node that calls no other system: none of them is retried", async () => {
			const local = (await catalog()).filter((type) => type.kind !== "httpRequest");

			expect(local).toHaveLength(builtinNodes.length - 1);
			for (const type of local) {
				expect(type.defaultRetry).toEqual(DEFAULT_RETRY_POLICY);
				expect(type.defaultRetry.maxAttempts).toBe(1);
			}
		});

		it("is three attempts for the HTTP Request node, on the errors that trying again can fix (decision F17)", async () => {
			expect((await entry("httpRequest")).defaultRetry).toEqual({
				maxAttempts: 3,
				initialDelayMs: 1000,
				multiplier: 2,
				maxDelayMs: 60_000,
				jitter: "full",
				retryOn: ["timeout", "network", "rate_limited", "server_error"],
			});
		});

		it("is the policy a node kind states", async () => {
			const defaultRetry = { maxAttempts: 3, initialDelayMs: 1000, multiplier: 2, maxDelayMs: 60_000, jitter: "full" as const, retryOn: ["timeout" as const, "network" as const] };
			const registry = new NodeRegistry();
			registry.register({ ...builtinNodes[0], defaultRetry });
			const sessions = { create: async () => ({ token: "t", expiresAt: new Date() }), validate: async () => "user-1", destroy: async () => {} };
			const app = createApp({ db: {} as never, store: {} as never, sessions, registry, loginLimiter: allowEveryLogin });

			const res = await request(app).get("/api/node-types").set("Cookie", "tinyflow_session=t");

			expect(res.body.nodeTypes[0].defaultRetry).toEqual(defaultRetry);
		});
	});

	// Decision F28: where a config may name a credential, for the form that offers one.
	describe("secretFields", () => {
		it("is the values of the headers for the HTTP Request node, and nothing for every other node", async () => {
			for (const type of await catalog()) {
				expect(type.secretFields, type.kind).toEqual(type.kind === "httpRequest" ? ["headers.*"] : []);
			}
		});

		it("is what a node kind states", async () => {
			const registry = new NodeRegistry();
			registry.register({ ...builtinNodes[0], secretFields: ["token", "auth.*"] });
			const sessions = { create: async () => ({ token: "t", expiresAt: new Date() }), validate: async () => "user-1", destroy: async () => {} };
			const app = createApp({ db: {} as never, store: {} as never, sessions, registry, loginLimiter: allowEveryLogin });

			const res = await request(app).get("/api/node-types").set("Cookie", "tinyflow_session=t");

			expect(res.body.nodeTypes[0].secretFields).toEqual(["token", "auth.*"]);
		});
	});

	describe("configSchema", () => {
		it("is a JSON Schema object for every node, closed to unknown keys like the Zod schema", async () => {
			for (const type of await catalog()) {
				expect(type.configSchema).toMatchObject({ type: "object", additionalProperties: false });
				expect(type.configSchema).not.toHaveProperty("$schema");
			}
		});

		it("describes the ifElse condition and marks it required", async () => {
			const { configSchema } = await entry("ifElse");

			expect(configSchema.required).toEqual(["condition"]);
			expect(configSchema.properties).toEqual({ condition: { type: ["boolean", "string"] } });
		});

		it("describes the filter condition like the ifElse one, and marks it required (decision F2)", async () => {
			const { configSchema } = await entry("filter");

			expect(configSchema.required).toEqual(["condition"]);
			expect(configSchema.properties).toEqual({ condition: { type: ["boolean", "string"] } });
		});

		it("describes the set fields, their limit, and the default mode", async () => {
			const { configSchema } = await entry("set");

			expect(configSchema.required).toEqual(["fields"]);
			expect(configSchema.properties).toMatchObject({
				mode: { type: "string", enum: ["merge", "replace"], default: "merge" },
				fields: {
					type: "array",
					maxItems: 100,
					items: { type: "object", properties: { name: { type: "string" }, value: {} }, additionalProperties: false },
				},
			});
		});

		it("describes the log levels and marks nothing required", async () => {
			const { configSchema } = await entry("log");

			expect(configSchema).not.toHaveProperty("required");
			expect(configSchema.properties).toMatchObject({
				level: { type: "string", enum: ["debug", "info", "warn", "error"], default: "info" },
				message: { type: "string" },
				fields: { type: "array", items: { type: "string" }, maxItems: 100 },
			});
		});

		it("describes the two forms of a delay, a duration and a time, and marks neither required (decision F21)", async () => {
			const { configSchema } = await entry("delay");

			expect(configSchema).not.toHaveProperty("required");
			expect(configSchema.properties).toMatchObject({
				duration: {
					type: "object",
					properties: { amount: { type: "integer", minimum: 1 }, unit: { type: "string", enum: ["seconds", "minutes", "hours", "days"] } },
					required: ["amount", "unit"],
					additionalProperties: false,
				},
				until: { type: "string" },
			});
		});

		it("describes an HTTP request: its method, its limits, and what it does by default (decision F24)", async () => {
			const { configSchema } = await entry("httpRequest");

			expect(configSchema.required).toEqual(["url"]);
			expect(Object.keys(configSchema.properties as object).sort()).toEqual(
				["body", "failOnErrorStatus", "followRedirects", "headers", "idempotencyKey", "method", "query", "timeoutMs", "url"].sort(),
			);
			expect(configSchema.properties).toMatchObject({
				method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"], default: "GET" },
				url: { type: "string" },
				query: { type: "object", additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] } },
				headers: { type: "object", additionalProperties: { type: "string" } },
				body: {},
				timeoutMs: { type: "integer", minimum: 100, maximum: 120_000, default: 30_000 },
				followRedirects: { type: "boolean", default: true },
				failOnErrorStatus: { type: "boolean", default: true },
				idempotencyKey: {
					type: "object",
					properties: { enabled: { type: "boolean", default: true }, header: { type: "string", default: "Idempotency-Key" } },
					additionalProperties: false,
					default: {},
				},
			});
		});

		it("describes the signature and the delivery ID of a webhook, and marks nothing required (decisions F32, F33)", async () => {
			const { configSchema } = await entry("webhookTrigger");

			expect(configSchema).not.toHaveProperty("required");
			expect(configSchema.properties).toMatchObject({
				signature: {
					type: "object",
					properties: { header: { type: "string" }, prefix: { type: "string", maxLength: 32 }, encoding: { type: "string", enum: ["hex", "base64"], default: "hex" } },
					required: ["header"],
					additionalProperties: false,
				},
				deliveryIdHeader: { type: "string" },
			});
		});

		it("leaves a value that may be any JSON unconstrained", async () => {
			expect((await entry("manualTrigger")).configSchema.properties).toEqual({ defaultPayload: {} });
			expect((await entry("end")).configSchema.properties).toEqual({ output: {} });
		});

		it("contains no references, so each entry can be used on its own", async () => {
			expect(JSON.stringify(await catalog())).not.toContain("$ref");
		});
	});

	it("gives the same answer every time", async () => {
		expect(await catalog()).toEqual(await catalog());
	});
});
