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
			expect(Object.keys(type).sort()).toEqual(["category", "configSchema", "defaultRetry", "kind", "ports"]);
		}
	});

	it("has one entry per registered node, in registration order", async () => {
		expect((await catalog()).map((type) => type.kind)).toEqual(builtinNodes.map((node) => node.kind));
	});

	it("offers no kind that has no implementation", async () => {
		const offered = new Set((await catalog()).map((type) => type.kind));
		const unimplemented = NodeKindSchema.options.filter((kind) => !builtinNodes.some((node) => node.kind === kind));

		expect(unimplemented).toEqual(["webhookTrigger", "scheduleTrigger", "filter", "httpRequest"]);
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
			{ kind: "set", category: "transform", ports: { inputs: ["default"], outputs: ["default"] } },
			{ kind: "ifElse", category: "control", ports: { inputs: ["default"], outputs: ["true", "false"] } },
			{ kind: "delay", category: "control", ports: { inputs: ["default"], outputs: ["default"] } },
			{ kind: "log", category: "utility", ports: { inputs: ["default"], outputs: ["default"] } },
			{ kind: "end", category: "control", ports: { inputs: ["default"], outputs: [] } },
		]);
	});

	describe("defaultRetry (decision F42)", () => {
		it("is one attempt for every node there is today: none of them is retried", async () => {
			for (const type of await catalog()) {
				expect(type.defaultRetry).toEqual(DEFAULT_RETRY_POLICY);
				expect(type.defaultRetry.maxAttempts).toBe(1);
			}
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
