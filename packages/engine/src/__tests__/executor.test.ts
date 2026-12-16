import { describe, it, expect } from "vitest";
import { z } from "zod";
import { NodeConfigError, NodeOutputError, type NodeDefinition, type NodeExecutionContext, type NodeResult } from "@tinyflow/schemas";
import { NodeExecutor } from "../executor.js";
import { NodeRegistry } from "../registry.js";

const context: NodeExecutionContext = {
	runId: "run-1",
	nodeId: "node-1",
	attempt: 1,
	idempotencyKey: "run-1:node-1",
	signal: new AbortController().signal,
	scope: { input: null, trigger: null, nodes: {} },
	logger: { log: () => {} },
	credentials: { resolve: () => Promise.reject(new Error("These tests name no credential")) },
};

// A node whose result is whatever the test hands it, registered under an existing kind.
function executorReturning(result: NodeResult, outputs: string[] = ["default"]): NodeExecutor {
	const registry = new NodeRegistry();
	registry.register({
		kind: "set",
		category: "transform",
		configSchema: z.object({}).strict(),
		ports: { inputs: ["default"], outputs },
		execute: async () => result,
	});
	return new NodeExecutor(registry);
}

describe("NodeExecutor", () => {
	it("passes the parsed config (defaults applied), the input, and the context to the node", async () => {
		const seen: unknown[] = [];
		const node: NodeDefinition<{ greeting: string }> = {
			kind: "set",
			category: "transform",
			configSchema: z.object({ greeting: z.string().default("hello") }).strict(),
			ports: { inputs: ["default"], outputs: ["default"] },
			async execute(config, input, ctx) {
				seen.push(config, input, ctx);
				return { type: "success", output: { greeting: config.greeting }, selectedPort: "default" };
			},
		};
		const registry = new NodeRegistry();
		registry.register(node);

		const result = await new NodeExecutor(registry).execute("set", {}, { a: 1 }, context);

		expect(result).toEqual({ type: "success", output: { greeting: "hello" }, selectedPort: "default" });
		expect(seen).toEqual([{ greeting: "hello" }, { a: 1 }, context]);
	});

	it("rejects an unknown node kind with a terminal config error", async () => {
		const executor = new NodeExecutor(new NodeRegistry());
		await expect(executor.execute("teleport", {}, {}, context)).rejects.toThrow(NodeConfigError);
		await expect(executor.execute("teleport", {}, {}, context)).rejects.toThrow(/teleport/);
	});

	it("rejects an invalid config with a terminal config error that names the field", async () => {
		const registry = new NodeRegistry();
		registry.register({
			kind: "set",
			category: "transform",
			configSchema: z.object({ limits: z.object({ max: z.number() }) }).strict(),
			ports: { inputs: ["default"], outputs: ["default"] },
			execute: async () => ({ type: "success", output: null, selectedPort: "default" }),
		});
		const executor = new NodeExecutor(registry);

		const error = await executor.execute("set", { limits: { max: "ten" } }, {}, context).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(NodeConfigError);
		expect((error as NodeConfigError).category).toBe("configuration");
		expect((error as NodeConfigError).message).toContain("limits.max");
	});

	it("does not run the node when its config is invalid", async () => {
		let ran = false;
		const registry = new NodeRegistry();
		registry.register({
			kind: "set",
			category: "transform",
			configSchema: z.object({}).strict(),
			ports: { inputs: ["default"], outputs: ["default"] },
			execute: async () => {
				ran = true;
				return { type: "success", output: null, selectedPort: "default" };
			},
		});

		await expect(new NodeExecutor(registry).execute("set", { typo: 1 }, {}, context)).rejects.toThrow(NodeConfigError);
		expect(ran).toBe(false);
	});

	it.each([
		["undefined", undefined],
		["a nested undefined", { a: undefined }],
		["NaN", { n: NaN }],
		["a Date", { at: new Date(0) }],
		["a BigInt", 1n],
	])("rejects an output that is not JSON-safe: %s", async (_label, output) => {
		const executor = executorReturning({ type: "success", output, selectedPort: "default" });
		await expect(executor.execute("set", {}, {}, context)).rejects.toThrow(NodeOutputError);
	});

	it("rejects an output larger than the limit", async () => {
		const executor = executorReturning({ type: "success", output: { blob: "x".repeat(300 * 1024) }, selectedPort: "default" });
		await expect(executor.execute("set", {}, {}, context)).rejects.toThrow(/bytes/);
	});

	it("rejects a selected port the node does not declare", async () => {
		const executor = executorReturning({ type: "success", output: {}, selectedPort: "maybe" }, ["true", "false"]);
		const error = await executor.execute("set", {}, {}, context).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NodeOutputError);
		expect((error as Error).message).toContain("maybe");
	});

	it("lets a node with outputs select none, which continues on no port (decision F36), and refuses a port from a node that has none", async () => {
		const noPort = executorReturning({ type: "success", output: {}, selectedPort: null }, ["default"]);
		await expect(noPort.execute("set", {}, {}, context)).resolves.toMatchObject({ type: "success", selectedPort: null });

		const terminal = executorReturning({ type: "success", output: {}, selectedPort: null }, []);
		await expect(terminal.execute("set", {}, {}, context)).resolves.toMatchObject({ type: "success", selectedPort: null });

		const terminalWithPort = executorReturning({ type: "success", output: {}, selectedPort: "default" }, []);
		await expect(terminalWithPort.execute("set", {}, {}, context)).rejects.toThrow(NodeOutputError);
	});

	it("passes a skipped result through untouched", async () => {
		const skipped: NodeResult = { type: "skipped", reason: "nothing to do" };
		await expect(executorReturning(skipped).execute("set", {}, {}, context)).resolves.toEqual(skipped);
	});

	describe("a node that asks to wait (decision F21)", () => {
		it("passes the result through, with a delay or with a time", async () => {
			const delayed: NodeResult = { type: "wait", output: { order: 7 }, delayMs: 90_000 };
			await expect(executorReturning(delayed).execute("set", {}, {}, context)).resolves.toEqual(delayed);

			const until: NodeResult = { type: "wait", output: null, resumeAt: new Date(0) };
			await expect(executorReturning(until).execute("set", {}, {}, context)).resolves.toEqual(until);

			// A node without outputs may wait too: nothing follows it.
			await expect(executorReturning(delayed, []).execute("set", {}, {}, context)).resolves.toEqual(delayed);
		});

		it("checks the output like that of a success: it is stored when the wait begins", async () => {
			const notJson = executorReturning({ type: "wait", output: { at: new Date(0) }, delayMs: 1000 });
			await expect(notJson.execute("set", {}, {}, context)).rejects.toThrow(NodeOutputError);

			const tooLarge = executorReturning({ type: "wait", output: { blob: "x".repeat(300 * 1024) }, delayMs: 1000 });
			await expect(tooLarge.execute("set", {}, {}, context)).rejects.toThrow(/bytes/);
		});

		it.each([
			["a delay below zero", { delayMs: -1 }],
			["a delay that is not a number", { delayMs: NaN }],
			["a delay without an end", { delayMs: Infinity }],
			["a time that is no time", { resumeAt: new Date("never") }],
			["neither a delay nor a time", {}],
			["both a delay and a time", { delayMs: 1000, resumeAt: new Date(0) }],
		])("rejects %s", async (_label, wait) => {
			const executor = executorReturning({ type: "wait", output: {}, ...wait } as NodeResult);
			await expect(executor.execute("set", {}, {}, context)).rejects.toThrow(NodeOutputError);
		});

		it("rejects a wait from a node with several output ports: nothing records which one it chose", async () => {
			const executor = executorReturning({ type: "wait", output: {}, delayMs: 1000 }, ["true", "false"]);
			const error = await executor.execute("set", {}, {}, context).catch((e: unknown) => e);

			expect(error).toBeInstanceOf(NodeOutputError);
			expect((error as Error).message).toContain("true, false");
		});
	});

	it("lets errors thrown by the node propagate unchanged", async () => {
		const boom = new Error("socket hang up");
		const registry = new NodeRegistry();
		registry.register({
			kind: "set",
			category: "transform",
			configSchema: z.object({}).strict(),
			ports: { inputs: ["default"], outputs: ["default"] },
			execute: async () => {
				throw boom;
			},
		});
		await expect(new NodeExecutor(registry).execute("set", {}, {}, context)).rejects.toBe(boom);
	});
});
