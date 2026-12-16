import { describe, it, expect, vi, afterEach } from "vitest";
import { ExpressionError } from "@tinyflow/expressions";
import { LIMITS } from "@tinyflow/engine";
import { NodeConfigError } from "@tinyflow/schemas";
import { logNode } from "../log.js";
import { runError, runOk } from "./test-helpers.js";

const valid = (config: unknown): boolean => logNode.configSchema.safeParse(config).success;
const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

afterEach(() => {
	vi.restoreAllMocks();
});

describe("log — record", () => {
	it("declares one input and one output", () => {
		expect(logNode.kind).toBe("log");
		expect(logNode.ports).toEqual({ inputs: ["default"], outputs: ["default"] });
	});

	it("writes exactly one structured record to the injected logger", async () => {
		const { logs } = await runOk(logNode, { message: "checkpoint" }, { id: 7 }, { context: { runId: "run-9", nodeId: "node-3", attempt: 2 } });

		expect(logs).toEqual([{ level: "info", message: "checkpoint", data: { id: 7 }, runId: "run-9", nodeId: "node-3", attempt: 2 }]);
	});

	it("works without any config: empty message, whole input as data", async () => {
		const { logs } = await runOk(logNode, {}, { id: 7 });
		expect(logs).toEqual([expect.objectContaining({ level: "info", message: "", data: { id: 7 } })]);
	});

	it.each(["debug", "info", "warn", "error"])("uses the configured level %s", async (level) => {
		const { logs } = await runOk(logNode, { level }, {});
		expect(logs[0].level).toBe(level);
	});

	it("never writes to the console itself", async () => {
		const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
		await runOk(logNode, { message: "quiet", level: "error" }, { id: 7 });
		for (const spy of spies) expect(spy).not.toHaveBeenCalled();
	});

	it("passes the input through unchanged and unredacted", async () => {
		const input = { user: "ada", password: "hunter2", note: "line1\nline2", big: "y".repeat(5000) };
		const { output, selectedPort } = await runOk(logNode, { message: "seen" }, input);

		expect(output).toEqual(input);
		expect(selectedPort).toBe("default");
	});
});

describe("log — message template", () => {
	it("renders references into the message", async () => {
		const { logs } = await runOk(logNode, { message: "Order {{ input.id }} for {{ input.user.name }} (vip: {{ input.vip }})" }, { id: 7, user: { name: "Ada" }, vip: true });
		expect(logs[0].message).toBe("Order 7 for Ada (vip: true)");
	});

	it("renders objects as compact JSON and null as null", async () => {
		const { logs } = await runOk(logNode, { message: "user={{ input.user }} note={{ input.note }}" }, { user: { name: "Ada", tags: ["a"] }, note: null });
		expect(logs[0].message).toBe('user={"name":"Ada","tags":["a"]} note=null');
	});

	it("reads the trigger payload and upstream node outputs", async () => {
		const { logs } = await runOk(
			logNode,
			{ message: "{{ trigger.user }} / {{ nodes.fetch.output.status }}" },
			{},
			{ trigger: { user: "ada" }, nodes: { fetch: { output: { status: 200 } } } },
		);
		expect(logs[0].message).toBe("ada / 200");
	});

	it("fails with a terminal expression error when the message references something missing", async () => {
		const error = await runError(logNode, { message: "id: {{ input.id }}" }, {});
		expect(error).toBeInstanceOf(ExpressionError);
		expect((error as ExpressionError).code).toBe("EXPR_MISSING_REFERENCE");
	});

	it("renders the default of a reference that is missing or null", async () => {
		const { logs } = await runOk(logNode, { message: 'coupon={{ input.coupon ?? "none" }} qty={{ input.qty ?? 1 }} note={{ input.note ?? "-" }}' }, { qty: 0, note: null });
		expect(logs[0].message).toBe("coupon=none qty=0 note=-");
	});

	it("does not log anything when the message cannot be rendered", async () => {
		const logs: unknown[] = [];
		await runError(logNode, { message: "{{ input.id }}" }, {}, { context: { logger: { log: (record) => logs.push(record) } } });
		expect(logs).toEqual([]);
	});

	it("refuses a credential in the message: a log record is no place for one (decision F28)", async () => {
		const logs: unknown[] = [];
		const error = await runError(logNode, { message: "key {{ credentials.stripe_live }}" }, {}, { context: { logger: { log: (record) => logs.push(record) } } });

		expect(error).toMatchObject({ code: "EXPR_CREDENTIAL_NOT_ALLOWED" });
		expect(logs).toEqual([]);
	});

	it("truncates a long message", async () => {
		const { logs } = await runOk(logNode, { message: "{{ input.text }}" }, { text: "z".repeat(5000) });
		expect(logs[0].message.length).toBeLessThanOrEqual(LIMITS.logStringLength + 40);
		expect(logs[0].message).toContain("truncated");
	});
});

describe("log — fields", () => {
	const input = { id: 7, user: { email: "ada@example.com", name: "Ada" }, items: [{ sku: "A-1" }, { sku: "B-2" }], internal: { huge: "…" } };

	it("logs the whole input when fields is not configured", async () => {
		const { logs } = await runOk(logNode, {}, input);
		expect(logs[0].data).toEqual(input);
	});

	it("logs only the selected paths, keyed by the path", async () => {
		const { logs } = await runOk(logNode, { fields: ["id", "user.email", "items[1].sku"] }, input);
		expect(logs[0].data).toEqual({ id: 7, "user.email": "ada@example.com", "items[1].sku": "B-2" });
	});

	it("can select a whole object or array", async () => {
		const { logs } = await runOk(logNode, { fields: ["user", "items"] }, input);
		expect(logs[0].data).toEqual({ user: input.user, items: input.items });
	});

	it("logs nothing but the message for an empty fields list", async () => {
		const { logs } = await runOk(logNode, { message: "only this", fields: [] }, input);
		expect(logs[0].data).toEqual({});
	});

	it("marks a selected path that does not exist instead of failing the step", async () => {
		const { logs, output } = await runOk(logNode, { fields: ["id", "user.phone", "items[5].sku"] }, input);
		expect(logs[0].data).toEqual({ id: 7, "user.phone": "[missing]", "items[5].sku": "[missing]" });
		expect(output).toEqual(input);
	});

	it("distinguishes null from missing", async () => {
		const { logs } = await runOk(logNode, { fields: ["a", "b"] }, { a: null });
		expect(logs[0].data).toEqual({ a: null, b: "[missing]" });
	});

	it("selects nothing from an input that is not an object", async () => {
		const { logs } = await runOk(logNode, { fields: ["id"] }, "plain text");
		expect(logs[0].data).toEqual({ id: "[missing]" });
	});
});

describe("log — sanitizing", () => {
	it("redacts values under secret-looking keys, at any depth", async () => {
		const input = {
			user: "ada",
			password: "hunter2",
			headers: { Authorization: "Bearer abc.def", "x-api-key": "k-123", accept: "json" },
			sessions: [{ refreshToken: "r-456", device: "phone" }],
		};
		const { logs } = await runOk(logNode, {}, input);

		expect(logs[0].data).toEqual({
			user: "ada",
			password: "[REDACTED]",
			headers: { Authorization: "[REDACTED]", "x-api-key": "[REDACTED]", accept: "json" },
			sessions: [{ refreshToken: "[REDACTED]", device: "phone" }],
		});
		expect(JSON.stringify(logs)).not.toMatch(/hunter2|abc\.def|k-123|r-456/);
	});

	it("redacts a selected field whose path names a secret", async () => {
		const { logs } = await runOk(logNode, { fields: ["user.password", "user.name"] }, { user: { password: "hunter2", name: "Ada" } });
		expect(logs[0].data).toEqual({ "user.password": "[REDACTED]", "user.name": "Ada" });
	});

	it("redacts a message reference whose path names a secret", async () => {
		const { logs } = await runOk(logNode, { message: "token={{ input.auth.token }} user={{ input.user }}" }, { auth: { token: "t-789" }, user: "ada" });
		expect(logs[0].message).toBe("token=[REDACTED] user=ada");
	});

	it("redacts a message expression when either side of a default names a secret", async () => {
		const input = { auth: { token: "t-789" }, fallbackToken: "t-000", user: "ada" };
		const first = await runOk(logNode, { message: 'token={{ input.auth.token ?? "none" }}' }, input);
		expect(first.logs[0].message).toBe("token=[REDACTED]");

		const second = await runOk(logNode, { message: "token={{ input.session ?? input.fallbackToken }}" }, input);
		expect(second.logs[0].message).toBe("token=[REDACTED]");

		// Decided by the paths, not by which side was used: the literal is hidden too.
		const third = await runOk(logNode, { message: 'token={{ input.auth.token ?? "none" }}' }, {});
		expect(third.logs[0].message).toBe("token=[REDACTED]");
	});

	it("redacts secret keys inside an object rendered into the message", async () => {
		const { logs } = await runOk(logNode, { message: "request: {{ input.request }}" }, { request: { url: "/x", headers: { cookie: "sid=1" } } });
		expect(logs[0].message).toContain('"url":"/x"');
		expect(logs[0].message).not.toContain("sid=1");
	});

	it("redacts credentials that appear in free text", async () => {
		const { logs } = await runOk(logNode, { message: "calling {{ input.url }} with {{ input.header }}" }, { url: "https://ada:pw123@example.com/x", header: "Bearer abc.def.ghi" });
		expect(logs[0].message).not.toMatch(/pw123|abc\.def\.ghi/);
	});

	it("neutralizes control characters so input cannot forge log lines", async () => {
		const input = { comment: "ok\n2026-01-01 ERROR forged entry", "key\r\nX": 1 };
		const { logs } = await runOk(logNode, { message: "comment: {{ input.comment }}" }, input);

		expect(logs[0].message).toBe("comment: ok\\n2026-01-01 ERROR forged entry");
		expect(logs[0].message).not.toContain("\n");
		expect((logs[0].data as Record<string, unknown>).comment).toBe("ok\\n2026-01-01 ERROR forged entry");
		expect(Object.keys(logs[0].data as object)).toContain("key\\r\\nX");
	});

	it("bounds the size of the record without touching the output", async () => {
		const input = { rows: Array.from({ length: 5000 }, (_, i) => ({ i, text: "lorem ipsum dolor sit amet" })) };
		const { logs, output } = await runOk(logNode, {}, input);

		expect(bytes(logs[0].data)).toBeLessThanOrEqual(LIMITS.logEntryBytes);
		expect(logs[0].data).toMatchObject({ truncated: true });
		expect(output).toEqual(input);
	});

	it("truncates long strings and deep nesting in the data", async () => {
		let deep: unknown = "bottom";
		for (let i = 0; i < 20; i++) deep = { next: deep };
		const { logs } = await runOk(logNode, {}, { text: "y".repeat(5000), deep });

		const data = logs[0].data as { text: string };
		expect(data.text.length).toBeLessThan(1100);
		expect(JSON.stringify(data)).toContain("TRUNCATED");
		expect(JSON.stringify(data)).not.toContain("bottom");
	});
});

describe("log — config validation", () => {
	it.each([[{}], [{ level: "warn" }], [{ message: "plain" }], [{ message: "{{ input.a }} and {{ trigger.b }}" }], [{ message: '{{ input.a ?? "none" }}' }], [{ fields: ["a", "b.c", 'd["e f"]', "g[0]"] }]])(
		"accepts %j",
		(config) => {
			expect(valid(config)).toBe(true);
		},
	);

	it.each([
		["an unknown key", { mesage: "typo" }],
		["an unknown level", { level: "verbose" }],
		["a message that is not a string", { message: 5 }],
		["a message template that does not parse", { message: "id: {{ input. }}" }],
		["an unterminated message template", { message: "id: {{ input.id" }],
		["a message that references env", { message: "{{ env.HOME }}" }],
		["fields that is not an array", { fields: "id" }],
		["a field that is not a string", { fields: [1] }],
		["an empty field path", { fields: [""] }],
		["a malformed field path", { fields: ["a..b"] }],
		["a field path with a root expression", { fields: ["{{ input.a }}"] }],
		["a forbidden field path segment", { fields: ["a.__proto__"] }],
		["a duplicate field path", { fields: ["a.b", 'a["b"]'] }],
		["more than 100 fields", { fields: Array.from({ length: 101 }, (_, i) => `f${i}`) }],
	])("rejects %s", (_label, config) => {
		expect(valid(config)).toBe(false);
	});

	it("reports an invalid config as a terminal config error", async () => {
		const error = await runError(logNode, { fields: ["a..b"] }, {});
		expect(error).toBeInstanceOf(NodeConfigError);
		expect((error as Error).message).toContain("fields.0");
	});

	it("reports the references in its message, for static validation", () => {
		const config = logNode.configSchema.parse({ message: "{{ nodes.fetch.output.status }} {{ input.id }}", fields: ["id"] });
		expect(logNode.references?.(config)).toEqual([
			{ root: "nodes", segments: ["fetch", "output", "status"] },
			{ root: "input", segments: ["id"] },
		]);
		expect(logNode.references?.(logNode.configSchema.parse({}))).toEqual([]);
	});
});
