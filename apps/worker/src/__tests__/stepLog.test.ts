import { describe, it, expect, afterEach, vi } from "vitest";
import type { StepLogInput } from "@tinyflow/database";
import { LIMITS, REDACTED, jsonByteLength, sanitizeForLog, sanitizeLogMessage } from "@tinyflow/engine";
import type { LogLevel, NodeLogRecord } from "@tinyflow/schemas";
import { MAX_NODE_RECORDS_PER_ATTEMPT, StepLog, type StepLogProblem } from "../stepLog.js";

/** A record as a node hands it to its logger. */
const record = (message: string, data: unknown = null, level: LogLevel = "info"): NodeLogRecord => ({ level, message, data, runId: "run-1", nodeId: "node-1", attempt: 1 });

/** A record as it is written, whatever its age. */
const written = (source: "node" | "worker", level: LogLevel, message: string, data: unknown = null) => ({ source, level, message, data, ageMs: expect.any(Number) });

const HALF_A_PAIR = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** A step log whose batches the test reads, and whose writes the test can make fail or wait. */
function setup() {
	const batches: StepLogInput[][] = [];
	const problems: StepLogProblem[] = [];
	const state = {
		/** An error for the writes to fail with. */
		error: undefined as unknown,
		/** A promise every write waits for before it answers. */
		gate: Promise.resolve(),
		/** How often a write was asked for, the ones that failed included. */
		writes: 0,
	};

	const log = new StepLog(
		async (records) => {
			state.writes++;
			await state.gate;
			if (state.error) throw state.error;
			batches.push(records);
		},
		(problem) => problems.push(problem),
	);

	return { log, batches, problems, state };
}

afterEach(() => {
	vi.useRealTimers();
});

describe("StepLog — what is written", () => {
	it("writes what the node logged as one batch, in the order it was logged", async () => {
		const { log, batches } = setup();
		log.logger.log(record("first", { n: 1 }));
		log.logger.log(record("second", { n: 2 }, "warn"));
		await log.flush();

		// The run, the node, and the attempt are not part of a record: the batch is written for one attempt of one step.
		expect(batches).toEqual([[written("node", "info", "first", { n: 1 }), written("node", "warn", "second", { n: 2 })]]);
		expect(Object.keys(batches[0][0]).sort()).toEqual(["ageMs", "data", "level", "message", "source"]);
	});

	it("writes a record of the worker among those of the node, in the order they were added", async () => {
		const { log, batches } = setup();
		log.logger.log(record("from the node"));
		log.note("warn", "Step failed; it will be retried", { errorCode: "HTTP_503" });
		log.logger.log(record("from the node again"));
		await log.flush();

		expect(batches).toEqual([[written("node", "info", "from the node"), written("worker", "warn", "Step failed; it will be retried", { errorCode: "HTTP_503" }), written("node", "info", "from the node again")]]);
	});

	it("asks for no write when nothing was logged", async () => {
		const { log, state } = setup();
		await log.flush();
		await log.close();

		expect(state.writes).toBe(0);
	});

	it("writes a record once", async () => {
		const { log, batches, state } = setup();
		log.logger.log(record("first"));
		await log.flush();
		await log.flush();
		log.logger.log(record("second"));
		await log.flush();

		expect(batches).toEqual([[written("node", "info", "first")], [written("node", "info", "second")]]);
		expect(state.writes).toBe(2);
	});

	it("says how old each record is when its batch is written: the database dates it on its own clock", async () => {
		vi.useFakeTimers();
		const { log, batches } = setup();

		log.logger.log(record("first"));
		await vi.advanceTimersByTimeAsync(400);
		log.note("info", "second");
		await vi.advanceTimersByTimeAsync(600);
		await log.flush();

		expect(batches[0].map((entry) => entry.ageMs)).toEqual([1000, 600]);
	});

	it("gives a record no age below zero when this machine's clock was set back", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
		const { log, batches } = setup();

		log.logger.log(record("first"));
		vi.setSystemTime(new Date("2026-12-14T11:00:00Z"));
		await log.flush();

		expect(batches[0][0].ageMs).toBe(0);
	});

	it("stores no data for a record without any", async () => {
		const { log, batches } = setup();
		log.logger.log(record("null", null));
		log.logger.log(record("undefined", undefined));
		log.note("info", "from the worker");
		await log.flush();

		expect(batches[0].map((entry) => entry.data)).toEqual([null, null, null]);
	});
});

describe("StepLog — sanitizing (decision F15)", () => {
	it("leaves a record of the Log node as it is", async () => {
		const input = {
			user: "ada",
			password: "hunter2",
			note: "line one\nline two\u0000",
			long: "x".repeat(5_000),
			deep: { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } },
			"key\twith a tab": [1, "two", { token: "abc" }],
		};
		const fromLogNode = record(sanitizeLogMessage(`order of ada\npassword=hunter2 ${"y".repeat(3_000)}`), sanitizeForLog(input));
		const { log, batches } = setup();
		log.logger.log(fromLogNode);
		await log.flush();

		expect(batches[0][0].message).toBe(fromLogNode.message);
		expect(batches[0][0].data).toEqual(fromLogNode.data);
		// What the Log node did is still there to see.
		expect(batches[0][0].data).toMatchObject({ password: REDACTED, note: "line one\\nline two\\u0000" });
	});

	it("leaves the note the Log node puts in the place of data that is too large as it is", async () => {
		const tooLarge = sanitizeForLog({ items: Array.from({ length: 2_000 }, (_, n) => ({ n, text: "some text" })) });
		expect(tooLarge).toMatchObject({ truncated: true });

		const { log, batches } = setup();
		log.logger.log(record("large", tooLarge));
		await log.flush();

		expect(batches[0][0].data).toEqual(tooLarge);
	});

	it("sanitizes a record that was not: secrets and control characters", async () => {
		const { log, batches } = setup();
		log.logger.log(record("login with token=abc123\nnext line", { password: "hunter2", note: "a\nb", nested: [{ apiKey: "k" }] }));
		log.note("error", "Step failed", { errorCode: "HTTP_503", errorCategory: "server_error", error: "Service unavailable" });
		await log.flush();

		expect(batches[0]).toEqual([
			written("node", "info", `login with token=${REDACTED}\\nnext line`, { password: REDACTED, note: "a\\nb", nested: [{ apiKey: REDACTED }] }),
			// The worker's own records go the same way; what they hold was sanitized when the error was classified.
			written("worker", "error", "Step failed", { errorCode: "HTTP_503", errorCategory: "server_error", error: "Service unavailable" }),
		]);
	});

	it("keeps the data of a record within 16 KB", async () => {
		const { log, batches } = setup();
		log.logger.log(record("large", { text: "x".repeat(100_000) }));
		log.logger.log(record("many", Array.from({ length: 5_000 }, (_, n) => ({ n }))));
		await log.flush();

		for (const entry of batches[0]) expect(jsonByteLength(entry.data)).toBeLessThanOrEqual(LIMITS.logEntryBytes);
		expect(batches[0][0].data).toMatchObject({ truncated: true });
		expect(batches[0][1].data).toMatchObject({ truncated: true });
	});

	it("cuts a message that is longer than a sanitized one can be, and says so", async () => {
		const { log, batches } = setup();
		log.logger.log(record("m".repeat(50_000)));
		await log.flush();

		const { message } = batches[0][0];
		expect(message.length).toBeLessThan(2_100);
		expect(message.startsWith("m".repeat(2_000))).toBe(true);
		expect(message).toContain("truncated 48000 chars");
	});

	it("replaces half a surrogate pair, which the database would refuse with the whole batch", async () => {
		const { log, batches } = setup();
		log.logger.log(record("half \ud83d", { text: "\ud83d", "key\udc00": 1, list: ["a\ud83d", "whole 😀"] }));
		await log.flush();

		expect(batches[0]).toEqual([written("node", "info", "half �", { text: "�", "key�": 1, list: ["a�", "whole 😀"] })]);
	});

	it("replaces the half of a pair that a cut of the Log node left behind", async () => {
		// Both are cut in the middle of a pair: the text after 1000 characters, the data in its note.
		const text = sanitizeForLog({ text: `x${"😀".repeat(600)}` });
		const note = sanitizeForLog(Array.from({ length: 4_000 }, () => "😀"));
		expect(JSON.stringify(text)).toMatch(/\\ud83d/);
		expect(JSON.stringify(note)).toMatch(/\\ud83d/);

		const { log, batches } = setup();
		log.logger.log(record(sanitizeLogMessage(`x${"😀".repeat(600)}`), text));
		log.logger.log(record("note", note));
		await log.flush();

		for (const entry of batches[0]) {
			expect(entry.message).not.toMatch(HALF_A_PAIR);
			expect(JSON.stringify(entry.data)).not.toMatch(/\\ud[89a-f]/);
		}
		expect((batches[0][0].data as { text: string }).text).toContain("truncated");
	});

	it("keeps a key named __proto__ as a key", async () => {
		const { log, batches } = setup();
		log.logger.log(record("proto", JSON.parse('{"__proto__": {"polluted": true}, "a\\ud83d": 1}')));
		await log.flush();

		const data = batches[0][0].data as Record<string, unknown>;
		expect(Object.keys(data)).toEqual(["__proto__", "a�"]);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	it("takes a level it does not know for info, and a message that is no text as text", async () => {
		const { log, batches } = setup();
		log.logger.log({ ...record("odd level"), level: "fatal" as LogLevel });
		log.logger.log({ ...record(""), message: 42 as unknown as string });
		await log.flush();

		expect(batches[0]).toEqual([written("node", "info", "odd level"), written("node", "info", "42")]);
	});

	it("never throws at the node, whatever it logs", async () => {
		const { log, batches } = setup();
		const unreadable = {
			get value(): unknown {
				throw new Error("not for reading");
			},
		};

		expect(() => log.logger.log(record("unreadable", unreadable))).not.toThrow();
		expect(() => log.logger.log(record("a BigInt", { n: 10n }))).not.toThrow();
		await log.flush();

		expect(batches[0]).toEqual([written("node", "info", "unreadable", "[unserializable]"), written("node", "info", "a BigInt", { n: "10n" })]);
	});
});

describe("StepLog — 100 records per attempt (decision F22)", () => {
	it("keeps 100 records of the node, then one that says the rest was cut", async () => {
		expect(MAX_NODE_RECORDS_PER_ATTEMPT).toBe(100);

		const { log, batches } = setup();
		for (let n = 1; n <= 150; n++) log.logger.log(record(`record ${n}`));
		await log.flush();

		expect(batches).toHaveLength(1);
		expect(batches[0]).toHaveLength(101);
		expect(batches[0].slice(0, 100).map((entry) => entry.message)).toEqual(Array.from({ length: 100 }, (_, n) => `record ${n + 1}`));
		expect(batches[0][100]).toEqual(written("worker", "warn", expect.stringContaining("more than 100 records")));
	});

	it("says once that the rest was cut, however much follows and in however many batches", async () => {
		const { log, batches } = setup();
		for (let n = 1; n <= 60; n++) log.logger.log(record(`record ${n}`));
		await log.flush();
		for (let n = 61; n <= 120; n++) log.logger.log(record(`record ${n}`));
		await log.flush();
		for (let n = 121; n <= 200; n++) log.logger.log(record(`record ${n}`));
		await log.flush();

		expect(batches.map((batch) => batch.length)).toEqual([60, 41]);
		expect(batches[1][39].message).toBe("record 100");
		expect(batches[1][40].source).toBe("worker");
	});

	it("does not count the worker's records, and writes them after the limit is reached", async () => {
		const { log, batches } = setup();
		log.note("info", "before");
		for (let n = 1; n <= 101; n++) log.logger.log(record(`record ${n}`));
		log.note("error", "Step failed", { errorCode: "HTTP_500" });
		await log.flush();

		expect(batches[0]).toHaveLength(103);
		expect(batches[0][0]).toEqual(written("worker", "info", "before"));
		expect(batches[0][100].message).toBe("record 100");
		expect(batches[0][102]).toEqual(written("worker", "error", "Step failed", { errorCode: "HTTP_500" }));
	});
});

describe("StepLog — writing in batches (decision F22)", () => {
	it("writes one batch at a time, each record in one batch", async () => {
		const { log, batches, state } = setup();
		let open: () => void = () => {};
		state.gate = new Promise<void>((resolve) => (open = resolve));

		const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

		log.logger.log(record("first"));
		const first = log.flush();
		await tick();
		log.logger.log(record("second"));
		const second = log.flush();
		log.logger.log(record("third"));
		const third = log.flush();
		await tick();

		// The first write has not been answered: the next has not been asked for.
		expect(state.writes).toBe(1);

		open();
		await Promise.all([first, second, third]);

		expect(batches.map((batch) => batch.map((entry) => entry.message))).toEqual([["first"], ["second", "third"]]);
		expect(state.writes).toBe(2);
	});

	it("keeps a batch that could not be written for the next one, and reports it", async () => {
		const { log, batches, problems, state } = setup();
		const error = new Error("connection terminated");
		state.error = error;

		log.logger.log(record("first"));
		log.logger.log(record("second"));
		// Not a rejection: nothing that waits for the log may fail because of it.
		await expect(log.flush()).resolves.toBeUndefined();

		expect(batches).toEqual([]);
		expect(problems).toEqual([{ error, records: 2, kept: true }]);

		state.error = undefined;
		log.logger.log(record("third"));
		await log.flush();

		expect(batches.map((batch) => batch.map((entry) => entry.message))).toEqual([["first", "second", "third"]]);
		expect(problems).toHaveLength(1);
	});

	it("dates a record that waited for a second write from when it was logged", async () => {
		vi.useFakeTimers();
		const { log, batches, state } = setup();
		state.error = new Error("connection terminated");

		log.logger.log(record("first"));
		await log.flush();
		await vi.advanceTimersByTimeAsync(10_000);
		state.error = undefined;
		await log.flush();

		expect(batches[0][0].ageMs).toBe(10_000);
	});

	it("is not broken by a write that throws instead of rejecting, or by a report that throws", async () => {
		const problems: StepLogProblem[] = [];
		const log = new StepLog(
			() => {
				throw new Error("not even a promise");
			},
			(problem) => {
				problems.push(problem);
				throw new Error("the report failed too");
			},
		);

		log.note("info", "first");
		await expect(log.flush()).resolves.toBeUndefined();
		await expect(log.close()).resolves.toBeUndefined();

		expect(problems.map((problem) => problem.kept)).toEqual([true, false]);
	});
});

describe("StepLog — the end of an attempt", () => {
	it("writes what is left when it is closed", async () => {
		const { log, batches } = setup();
		log.logger.log(record("from the node"));
		log.note("warn", "Worker no longer holds the job; its result was dropped");
		await log.close();

		expect(batches).toEqual([[written("node", "info", "from the node"), written("worker", "warn", "Worker no longer holds the job; its result was dropped")]]);
	});

	it("drops what cannot be written when it is closed, and reports that", async () => {
		const { log, batches, problems, state } = setup();
		const error = new Error("connection terminated");
		state.error = error;

		log.logger.log(record("first"));
		await log.close();
		expect(problems).toEqual([{ error, records: 1, kept: false }]);

		state.error = undefined;
		await log.flush();
		await log.close();

		expect(batches).toEqual([]);
		expect(state.writes).toBe(1);
	});

	it("takes no record once it is closed: a node that goes on after its attempt logs for stdout only", async () => {
		const { log, batches, state } = setup();
		log.logger.log(record("in time"));
		await log.close();

		log.logger.log(record("late"));
		log.note("info", "late too");
		await log.flush();
		await log.close();

		expect(batches).toEqual([[written("node", "info", "in time")]]);
		expect(state.writes).toBe(1);
	});

	it("takes no record while its last batch is written", async () => {
		const { log, batches, state } = setup();
		let open: () => void = () => {};
		state.gate = new Promise<void>((resolve) => (open = resolve));

		log.logger.log(record("in time"));
		const closing = log.close();
		log.logger.log(record("late"));
		open();
		await closing;
		await log.flush();

		expect(batches).toEqual([[written("node", "info", "in time")]]);
	});
});
