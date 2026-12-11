import { describe, it, expect } from "vitest";
import { ExpressionError } from "@tinyflow/expressions";
import { NodeConfigError, NodeInputError, NodeOutputError } from "@tinyflow/schemas";
import { setNode } from "../set.js";
import { runError, runOk } from "./test-helpers.js";

const valid = (config: unknown): boolean => setNode.configSchema.safeParse(config).success;

describe("set — writing fields", () => {
	it("declares one input and one output", () => {
		expect(setNode.kind).toBe("set");
		expect(setNode.ports).toEqual({ inputs: ["default"], outputs: ["default"] });
	});

	it("merges literal fields into the input", async () => {
		const config = {
			fields: [
				{ name: "status", value: "new" },
				{ name: "count", value: 42 },
				{ name: "tags", value: ["a", "b"] },
				{ name: "nothing", value: null },
			],
		};
		const { output, selectedPort } = await runOk(setNode, config, { existing: "value" });

		expect(output).toEqual({ existing: "value", status: "new", count: 42, tags: ["a", "b"], nothing: null });
		expect(selectedPort).toBe("default");
	});

	it("overwrites an existing field", async () => {
		const { output } = await runOk(setNode, { fields: [{ name: "status", value: "done" }] }, { status: "new", id: 1 });
		expect(output).toEqual({ status: "done", id: 1 });
	});

	it("writes nested target paths, creating the objects in between", async () => {
		const config = {
			fields: [
				{ name: "user.address.city", value: "Paris" },
				{ name: 'user["full name"]', value: "Ada Lovelace" },
			],
		};
		const { output } = await runOk(setNode, config, { user: { id: 7 } });
		expect(output).toEqual({ user: { id: 7, address: { city: "Paris" }, "full name": "Ada Lovelace" } });
	});

	it("never mutates its input, at any depth", async () => {
		const input = { user: { address: { city: "London" } }, list: [1] };
		const before = JSON.parse(JSON.stringify(input));

		await runOk(
			setNode,
			{
				fields: [
					{ name: "user.address.city", value: "Paris" },
					{ name: "extra", value: 1 },
				],
			},
			input,
		);

		expect(input).toEqual(before);
	});

	it("lets a later field write into an object an earlier field created", async () => {
		const config = {
			fields: [
				{ name: "meta", value: { source: "api" } },
				{ name: "meta.checked", value: true },
			],
		};
		const { output } = await runOk(setNode, config, {});
		expect(output).toEqual({ meta: { source: "api", checked: true } });
	});

	it("with mode replace, outputs only the configured fields", async () => {
		const config = { mode: "replace", fields: [{ name: "id", value: "{{ input.orderId }}" }] };
		const { output } = await runOk(setNode, config, { orderId: 42, internal: "drop me" });
		expect(output).toEqual({ id: 42 });
	});

	it("defaults to mode merge", () => {
		const parsed = setNode.configSchema.safeParse({ fields: [] });
		expect(parsed.success && parsed.data.mode).toBe("merge");
	});
});

describe("set — references", () => {
	it("resolves a value that is exactly one expression to the referenced value, keeping its type", async () => {
		const config = {
			fields: [
				{ name: "total", value: "{{ input.order.total }}" },
				{ name: "lines", value: "{{ input.order.lines }}" },
				{ name: "paid", value: "{{ input.order.total > 100 }}" },
				{ name: "missingNote", value: "{{ input.order.note }}" },
			],
		};
		const input = { order: { total: 120.5, lines: [{ sku: "A" }], note: null } };
		const { output } = await runOk(setNode, config, input);

		expect(output).toMatchObject({ total: 120.5, lines: [{ sku: "A" }], paid: true, missingNote: null });
	});

	it("interpolates expressions inside text", async () => {
		const config = { fields: [{ name: "greeting", value: "Hello {{ input.name }}, order #{{ input.id }}" }] };
		const { output } = await runOk(setNode, config, { name: "Ada", id: 7 });
		expect(output).toMatchObject({ greeting: "Hello Ada, order #7" });
	});

	it("resolves templates nested inside object and array values", async () => {
		const config = {
			fields: [{ name: "request", value: { to: ["{{ input.email }}"], meta: { id: "{{ input.id }}", fixed: 1 } } }],
		};
		const { output } = await runOk(setNode, config, { email: "ada@example.com", id: 7 });
		expect(output).toMatchObject({ request: { to: ["ada@example.com"], meta: { id: 7, fixed: 1 } } });
	});

	it("reads the trigger payload and the output of named upstream nodes", async () => {
		const config = {
			mode: "replace",
			fields: [
				{ name: "requestedBy", value: "{{ trigger.user }}" },
				{ name: "email", value: "{{ nodes.fetchCustomer.output.email }}" },
			],
		};
		const { output } = await runOk(setNode, config, {}, { trigger: { user: "ada" }, nodes: { fetchCustomer: { output: { email: "c@example.com" } } } });
		expect(output).toEqual({ requestedBy: "ada", email: "c@example.com" });
	});

	it("resolves every field against the original input, not against earlier fields", async () => {
		const config = {
			fields: [
				{ name: "count", value: 1 },
				{ name: "previous", value: "{{ input.count }}" },
			],
		};
		const { output } = await runOk(setNode, config, { count: 0 });
		expect(output).toEqual({ count: 1, previous: 0 });
	});

	it("does not share structure between a referenced value and the output", async () => {
		const input = { order: { lines: [{ sku: "A" }] } };
		const { output } = await runOk(setNode, { fields: [{ name: "copy", value: "{{ input.order.lines }}" }] }, input);

		const copy = (output as { copy: { sku: string }[] }).copy;
		expect(copy).toEqual(input.order.lines);
		expect(copy).not.toBe(input.order.lines);
		expect(copy[0]).not.toBe(input.order.lines[0]);
	});

	it("treats {{ }} inside input data as text, never as an expression", async () => {
		const input = { comment: "{{ nodes.vault.output.key }}" };
		const config = { fields: [{ name: "echo", value: "{{ input.comment }}" }] };
		const { output } = await runOk(setNode, config, input, { nodes: { vault: { output: { key: "leak" } } } });

		expect(output).toEqual({ comment: "{{ nodes.vault.output.key }}", echo: "{{ nodes.vault.output.key }}" });
	});

	it("fails with a terminal expression error when a reference is missing", async () => {
		const error = await runError(setNode, { fields: [{ name: "x", value: "{{ input.nope }}" }] }, { other: 1 });
		expect(error).toBeInstanceOf(ExpressionError);
		expect((error as ExpressionError).code).toBe("EXPR_MISSING_REFERENCE");
		expect((error as ExpressionError).category).toBe("validation");
		expect((error as Error).message).toContain("input.nope");
	});

	it("uses the default of a reference that is missing or null, keeping the default's type", async () => {
		const config = {
			mode: "replace",
			fields: [
				{ name: "discount", value: "{{ input.discount ?? 0 }}" },
				{ name: "note", value: "{{ input.note ?? null }}" },
				{ name: "tags", value: "{{ input.tags ?? trigger.tags }}" },
				{ name: "city", value: '{{ input.user.address.city ?? "unknown" }}' },
				{ name: "label", value: 'Plan: {{ input.plan ?? "free" }}' },
				{ name: "nested", value: { retries: "{{ input.retries ?? 3 }}" } },
			],
		};
		const { output } = await runOk(setNode, config, { note: null, user: null }, { trigger: { tags: ["a"] } });

		expect(output).toEqual({ discount: 0, note: null, tags: ["a"], city: "unknown", label: "Plan: free", nested: { retries: 3 } });
	});

	it("keeps a value that is present, even a falsy one, instead of the default", async () => {
		const config = {
			mode: "replace",
			fields: [
				{ name: "discount", value: "{{ input.discount ?? 10 }}" },
				{ name: "name", value: '{{ input.name ?? "anonymous" }}' },
				{ name: "active", value: "{{ input.active ?? true }}" },
			],
		};
		const { output } = await runOk(setNode, config, { discount: 0, name: "", active: false });
		expect(output).toEqual({ discount: 0, name: "", active: false });
	});

	it("still fails when the default itself is a missing reference", async () => {
		const error = await runError(setNode, { fields: [{ name: "x", value: "{{ input.nope ?? input.alsoNope }}" }] }, {});
		expect((error as ExpressionError).code).toBe("EXPR_MISSING_REFERENCE");
		expect((error as Error).message).toContain("input.alsoNope");
	});

	it("reports the references it reads, for static validation", () => {
		const config = setNode.configSchema.parse({
			fields: [
				{ name: "a", value: "{{ nodes.first.output.id }}" },
				{ name: "b", value: { deep: ["{{ trigger.user }} / {{ input.x }}"] } },
				{ name: "c", value: "{{ nodes.second.output.id ?? trigger.id }}" },
			],
		});
		expect(setNode.references?.(config)).toEqual([
			{ root: "nodes", segments: ["first", "output", "id"] },
			{ root: "trigger", segments: ["user"] },
			{ root: "input", segments: ["x"] },
			{ root: "nodes", segments: ["second", "output", "id"] },
			{ root: "trigger", segments: ["id"] },
		]);
	});
});

describe("set — input handling", () => {
	it.each([[null], [undefined]])("treats %s input as an empty object", async (input) => {
		const { output } = await runOk(setNode, { fields: [{ name: "a", value: 1 }] }, input);
		expect(output).toEqual({ a: 1 });
	});

	it.each([
		["an array", [1, 2]],
		["a string", "text"],
		["a number", 5],
		["a boolean", true],
	])("rejects %s as input in merge mode", async (_label, input) => {
		const error = await runError(setNode, { fields: [{ name: "a", value: 1 }] }, input);
		expect(error).toBeInstanceOf(NodeInputError);
		expect((error as NodeInputError).category).toBe("validation");
	});

	it("does not spread an array into index keys", async () => {
		const error = await runError(setNode, { fields: [] }, ["a", "b"]);
		expect(error).toBeInstanceOf(NodeInputError);
	});

	it("accepts any input in replace mode, where the input is only read through references", async () => {
		const config = { mode: "replace", fields: [{ name: "first", value: "{{ input[0] }}" }] };
		const { output } = await runOk(setNode, config, ["a", "b"]);
		expect(output).toEqual({ first: "a" });
	});

	it.each([
		["a string", { user: "ada" }],
		["a number", { user: 5 }],
		["null", { user: null }],
		["an array", { user: ["ada"] }],
	])("refuses to write through %s", async (_label, input) => {
		const error = await runError(setNode, { fields: [{ name: "user.name", value: "Ada" }] }, input);
		expect(error).toBeInstanceOf(NodeInputError);
		expect((error as Error).message).toContain("user");
	});

	it("rejects an output that grows past the size limit", async () => {
		const input = { blob: "x".repeat(100 * 1024) };
		const config = {
			fields: [
				{ name: "copy1", value: "{{ input.blob }}" },
				{ name: "copy2", value: "{{ input.blob }}" },
			],
		};
		expect(await runError(setNode, config, input)).toBeInstanceOf(NodeOutputError);
	});

	it("cannot be used to pollute Object.prototype", async () => {
		const input = JSON.parse('{"__proto__": {"polluted": true}, "a": 1}');
		await runError(setNode, { fields: [{ name: "b", value: 2 }] }, input);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});

describe("set — config validation", () => {
	it("accepts a well-formed config", () => {
		expect(valid({ fields: [{ name: "a.b", value: { any: ["json", 1, null] } }] })).toBe(true);
		expect(valid({ mode: "replace", fields: [] })).toBe(true);
	});

	it.each([
		["missing fields", {}],
		["fields that is not an array", { fields: { name: "a", value: 1 } }],
		["an unknown top-level key", { fields: [], mod: "merge" }],
		["an unknown mode", { mode: "overwrite", fields: [] }],
		["an unknown key in a field", { fields: [{ name: "a", value: 1, vale: 2 }] }],
		["a missing value", { fields: [{ name: "a" }] }],
		["an undefined value", { fields: [{ name: "a", value: undefined }] }],
		["a value that is not JSON", { fields: [{ name: "a", value: { n: NaN } }] }],
		["a missing name", { fields: [{ value: 1 }] }],
		["a name that is not a string", { fields: [{ name: 5, value: 1 }] }],
		["an empty name", { fields: [{ name: "", value: 1 }] }],
		["a blank name", { fields: [{ name: "  ", value: 1 }] }],
		["a malformed path", { fields: [{ name: "a..b", value: 1 }] }],
		["a path with a trailing dot", { fields: [{ name: "a.", value: 1 }] }],
		["a template as a name", { fields: [{ name: "{{ input.key }}", value: 1 }] }],
		["__proto__ as a name", { fields: [{ name: "__proto__", value: { polluted: true } }] }],
		["constructor inside a path", { fields: [{ name: "a.constructor.prototype", value: 1 }] }],
		["a quoted forbidden segment", { fields: [{ name: 'a["__proto__"]', value: 1 }] }],
		["an array index in a path", { fields: [{ name: "items[0].sku", value: 1 }] }],
		[
			"a duplicate name",
			{
				fields: [
					{ name: "a", value: 1 },
					{ name: "a", value: 2 },
				],
			},
		],
		[
			"the same path written two ways",
			{
				fields: [
					{ name: "a.b", value: 1 },
					{ name: 'a["b"]', value: 2 },
				],
			},
		],
		[
			"a field that a later field overwrites entirely",
			{
				fields: [
					{ name: "a.b", value: 1 },
					{ name: "a", value: {} },
				],
			},
		],
		["a template that does not parse", { fields: [{ name: "a", value: "{{ input. }}" }] }],
		["a nested template that does not parse", { fields: [{ name: "a", value: { deep: ["{{ 1 + 2 }}"] } }] }],
		["a reference to env", { fields: [{ name: "a", value: "{{ env.SECRET }}" }] }],
		["more than 100 fields", { fields: Array.from({ length: 101 }, (_, i) => ({ name: `f${i}`, value: i })) }],
	])("rejects %s", (_label, config) => {
		expect(valid(config)).toBe(false);
	});

	it("accepts exactly 100 fields", () => {
		expect(valid({ fields: Array.from({ length: 100 }, (_, i) => ({ name: `f${i}`, value: i })) })).toBe(true);
	});

	it("names the offending field in the error", async () => {
		const error = await runError(setNode, { fields: [{ name: "ok", value: 1 }, { name: "a..b", value: 1 }] }, {});
		expect(error).toBeInstanceOf(NodeConfigError);
		expect((error as Error).message).toContain("fields.1.name");
	});

	it("allows an escaped {{ as literal text", async () => {
		const { output } = await runOk(setNode, { fields: [{ name: "doc", value: "use \\{{ name }} here" }] }, {});
		expect(output).toEqual({ doc: "use {{ name }} here" });
	});
});
