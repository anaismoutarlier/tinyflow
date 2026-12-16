import { describe, it, expect } from "vitest";
import { NodeInputError } from "@tinyflow/schemas";
import { webhookTriggerNode, type WebhookTriggerConfig } from "../webhookTrigger.js";
import { runError, runOk } from "./test-helpers.js";

// The webhook trigger (decisions F32, F33): its config says how the receiver
// reads a signature and a delivery ID; the node itself passes the payload the
// receiver built on to the run.

const valid = (config: unknown): boolean => webhookTriggerNode.configSchema.safeParse(config).success;
const issuePaths = (config: unknown): string[] => {
	const parsed = webhookTriggerNode.configSchema.safeParse(config);
	return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join("."));
};

describe("webhookTrigger", () => {
	it("is a trigger with no input and one output", () => {
		expect(webhookTriggerNode.kind).toBe("webhookTrigger");
		expect(webhookTriggerNode.category).toBe("trigger");
		expect(webhookTriggerNode.ports).toEqual({ inputs: [], outputs: ["default"] });
		expect(webhookTriggerNode.secretFields).toBeUndefined();
		expect(webhookTriggerNode.defaultRetry).toBeUndefined();
	});

	describe("config", () => {
		it("needs nothing: a webhook without a signature and without a delivery ID", () => {
			expect(webhookTriggerNode.configSchema.parse({})).toEqual({});
		});

		it("takes a signature: the header, an optional prefix, and the encoding, hex unless said otherwise (decision F32)", () => {
			const parsed: WebhookTriggerConfig = webhookTriggerNode.configSchema.parse({ signature: { header: "X-Hub-Signature-256", prefix: "sha256=" } });

			expect(parsed).toEqual({ signature: { header: "X-Hub-Signature-256", prefix: "sha256=", encoding: "hex" } });
			expect(webhookTriggerNode.configSchema.parse({ signature: { header: "X-Signature", encoding: "base64" } })).toEqual({ signature: { header: "X-Signature", encoding: "base64" } });
		});

		it("takes the header that carries the delivery ID (decision F33)", () => {
			expect(webhookTriggerNode.configSchema.parse({ deliveryIdHeader: "X-GitHub-Delivery" })).toEqual({ deliveryIdHeader: "X-GitHub-Delivery" });
		});

		it.each([
			["a signature without a header", { signature: { prefix: "sha256=" } }, "signature.header"],
			["a header name with a space", { signature: { header: "X Signature" } }, "signature.header"],
			["an empty header name", { deliveryIdHeader: "" }, "deliveryIdHeader"],
			["a header name with a colon", { deliveryIdHeader: "X-Id:" }, "deliveryIdHeader"],
			["an encoding it does not know", { signature: { header: "X-Signature", encoding: "base32" } }, "signature.encoding"],
			["a prefix longer than 32 characters", { signature: { header: "X-Signature", prefix: "p".repeat(33) } }, "signature.prefix"],
			["a prefix with a line break", { signature: { header: "X-Signature", prefix: "sha256=\n" } }, "signature.prefix"],
			["a key it does not know", { secret: "s" }, ""],
			["a key it does not know inside the signature", { signature: { header: "X-Signature", algorithm: "sha1" } }, "signature"],
			["a signature that is not an object", { signature: "X-Signature" }, "signature"],
		])("refuses %s", (_what, config, path) => {
			expect(issuePaths(config)).toEqual([path]);
		});

		it("refuses a config that is not an object", () => {
			for (const config of [null, undefined, "text", 5, []]) expect(valid(config)).toBe(false);
		});
	});

	describe("execute", () => {
		const payload = { body: { event: "order.paid", id: 7 }, headers: { "content-type": "application/json", "x-github-delivery": "d-1" }, query: { v: "2" } };

		it("passes the payload the receiver built on as its output", async () => {
			const { output, selectedPort } = await runOk(webhookTriggerNode, {}, payload);

			expect(output).toEqual(payload);
			expect(selectedPort).toBe("default");
		});

		it("passes any JSON payload on, as a test run of the draft hands one over by hand", async () => {
			expect((await runOk(webhookTriggerNode, { signature: { header: "X-Signature" } }, { body: "text" })).output).toEqual({ body: "text" });
			expect((await runOk(webhookTriggerNode, {}, [1, 2])).output).toEqual([1, 2]);
			expect((await runOk(webhookTriggerNode, {}, 0)).output).toBe(0);
		});

		it.each([[undefined], [null]])("produces an empty object when the run has no payload (%s)", async (given) => {
			expect((await runOk(webhookTriggerNode, {}, given)).output).toEqual({});
		});

		it("treats {{ }} in the payload as data, not as an expression", async () => {
			const planted = { body: { note: "{{ credentials.stripe_live }}" } };

			expect((await runOk(webhookTriggerNode, {}, planted)).output).toEqual(planted);
		});

		it.each([
			["a Date", { at: new Date(0) }],
			["NaN", { n: NaN }],
			["a NUL character", { s: "a\u0000b" }],
		])("refuses a payload that is not JSON-safe: %s", async (_label, given) => {
			const error = await runError(webhookTriggerNode, {}, given);

			expect(error).toBeInstanceOf(NodeInputError);
		});
	});
});
