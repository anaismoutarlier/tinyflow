import { describe, it, expect } from "vitest";
import type { NodeLogRecord } from "@tinyflow/schemas";
import { createNodeLogger, createWorkerLog } from "../logger.js";

const record: NodeLogRecord = { level: "warn", message: "large order", data: { total: 250 }, runId: "run-1", nodeId: "node-1", attempt: 2 };

function capture() {
	const lines: string[] = [];
	return { lines, write: (line: string) => void lines.push(line) };
}

describe("createNodeLogger", () => {
	it("writes each record as one JSON line marked as coming from a node", () => {
		const { lines, write } = capture();
		createNodeLogger(write).log(record);

		expect(lines).toHaveLength(1);
		const entry = JSON.parse(lines[0]);
		expect(entry).toMatchObject({ source: "node", ...record });
		expect(new Date(entry.time).toISOString()).toBe(entry.time);
	});

	it("keeps a message with line breaks on one line", () => {
		const { lines, write } = capture();
		createNodeLogger(write).log({ ...record, message: 'first\nsecond {"level":"error"}' });

		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain("\n");
		expect(JSON.parse(lines[0]).message).toBe('first\nsecond {"level":"error"}');
	});

	it.each([
		["a BigInt", 10n],
		["a circular structure", (() => {
			const loop: Record<string, unknown> = {};
			loop.self = loop;
			return loop;
		})()],
	])("still writes the message when the data is %s", (_label, data) => {
		const { lines, write } = capture();
		createNodeLogger(write).log({ ...record, data });

		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0])).toMatchObject({ source: "node", level: "warn", message: "large order", runId: "run-1", nodeId: "node-1" });
	});

	it("never throws, because a node must not fail over a broken log sink", () => {
		const logger = createNodeLogger(() => {
			throw new Error("EPIPE");
		});

		expect(() => logger.log(record)).not.toThrow();
	});
});

describe("createWorkerLog", () => {
	it("writes each entry as one JSON line marked as coming from the worker", () => {
		const { lines, write } = capture();
		createWorkerLog(write)({ level: "info", message: "Worker started", workerId: "w1" });

		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0])).toMatchObject({ source: "worker", level: "info", message: "Worker started", workerId: "w1" });
	});

	it("never throws", () => {
		const log = createWorkerLog(() => {
			throw new Error("EPIPE");
		});

		expect(() => log({ level: "error", message: "boom" })).not.toThrow();
	});
});
