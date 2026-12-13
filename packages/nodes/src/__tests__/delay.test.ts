import { describe, it, expect } from "vitest";
import { ExpressionError } from "@tinyflow/expressions";
import { NodeConfigError, NodeInputError } from "@tinyflow/schemas";
import { MAX_DELAY_MS, MIN_DELAY_MS, delayNode } from "../delay.js";
import { runError, runNode, runWait } from "./test-helpers.js";

const valid = (config: unknown): boolean => delayNode.configSchema.safeParse(config).success;

const issues = (config: unknown): string[] => {
	const parsed = delayNode.configSchema.safeParse(config);
	return parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
};

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("delay — waiting for a duration (decision F21)", () => {
	it("declares one input and one output, among the control nodes", () => {
		expect(delayNode.kind).toBe("delay");
		expect(delayNode.category).toBe("control");
		expect(delayNode.ports).toEqual({ inputs: ["default"], outputs: ["default"] });
	});

	it("states no retry policy: a wait is not an attempt that can fail", () => {
		expect(delayNode.defaultRetry).toBeUndefined();
	});

	it.each([
		[1, "seconds", SECOND],
		[90, "seconds", 90 * SECOND],
		[5, "minutes", 5 * MINUTE],
		[12, "hours", 12 * HOUR],
		[7, "days", 7 * DAY],
	])("asks to wait %d %s", async (amount, unit, delayMs) => {
		const waited = await runWait(delayNode, { duration: { amount, unit } }, {});

		expect(waited.delayMs).toBe(delayMs);
		expect(waited.resumeAt).toBeUndefined();
	});

	it("hands over a delay and not a time: the database's clock decides when it ends", async () => {
		const { result } = await runNode(delayNode, { duration: { amount: 5, unit: "minutes" } }, { order: 7 });

		expect(result).toEqual({ type: "wait", output: { order: 7 }, delayMs: 5 * MINUTE });
	});

	it.each([[{ order: { total: 5 }, tags: ["a"] }], [[1, 2, 3]], ["text"], [null]])("passes its input on unchanged: %j", async (input) => {
		expect((await runWait(delayNode, { duration: { amount: 1, unit: "seconds" } }, input)).output).toEqual(input);
		expect((await runWait(delayNode, { until: "2026-12-24T18:00:00Z" }, input)).output).toEqual(input);
	});

	it("waits from 1 second to 30 days", () => {
		expect(MIN_DELAY_MS).toBe(SECOND);
		expect(MAX_DELAY_MS).toBe(30 * DAY);

		expect(valid({ duration: { amount: 1, unit: "seconds" } })).toBe(true);
		expect(valid({ duration: { amount: 30, unit: "days" } })).toBe(true);
		expect(valid({ duration: { amount: 720, unit: "hours" } })).toBe(true);
		expect(valid({ duration: { amount: 43_200, unit: "minutes" } })).toBe(true);
		expect(valid({ duration: { amount: 2_592_000, unit: "seconds" } })).toBe(true);
	});

	it.each([
		["no time at all", { amount: 0, unit: "seconds" }],
		["a negative amount", { amount: -5, unit: "minutes" }],
		["more than 30 days", { amount: 31, unit: "days" }],
		["more than 30 days in hours", { amount: 721, unit: "hours" }],
		["more than 30 days in seconds", { amount: 2_592_001, unit: "seconds" }],
		["a part of a second", { amount: 0.5, unit: "seconds" }],
		["a part of a day", { amount: 1.5, unit: "days" }],
		["an amount that is no number", { amount: "5", unit: "minutes" }],
		["an amount that is an expression", { amount: "{{ input.minutes }}", unit: "minutes" }],
		["a unit it does not know", { amount: 5, unit: "weeks" }],
		["a unit in the singular", { amount: 1, unit: "minute" }],
		["milliseconds", { amount: 5000, unit: "milliseconds" }],
		["no unit", { amount: 5 }],
		["no amount", { unit: "minutes" }],
		["a field it does not know", { amount: 5, unit: "minutes", from: "now" }],
		["a duration that is no object", "5 minutes"],
		["a duration that is a number", 300],
	])("rejects %s", (_label, duration) => {
		expect(valid({ duration })).toBe(false);
	});

	it("says what the bounds are", () => {
		expect(issues({ duration: { amount: 31, unit: "days" } })).toEqual(["duration.amount: A delay is at most 30 days"]);
		expect(issues({ duration: { amount: 0, unit: "seconds" } })).toEqual(["duration.amount: A delay is a whole number of seconds, minutes, hours, or days, 1 or more"]);
		expect(issues({ duration: { amount: 1.5, unit: "days" } })).toEqual(["duration.amount: A delay is a whole number of seconds, minutes, hours, or days, 1 or more"]);
	});
});

describe("delay — waiting until a time (decision F21)", () => {
	it.each([
		["2026-12-24T18:00:00Z", "2026-12-24T18:00:00.000Z"],
		["2026-12-24T18:00:00.250Z", "2026-12-24T18:00:00.250Z"],
		["2026-12-24T18:00Z", "2026-12-24T18:00:00.000Z"],
		["2026-12-24T19:00:00+01:00", "2026-12-24T18:00:00.000Z"],
		["2026-12-24T12:30:00-05:30", "2026-12-24T18:00:00.000Z"],
		["2026-12-24T18:00:00.123456Z", "2026-12-24T18:00:00.123Z"],
		["2028-02-29T00:00:00Z", "2028-02-29T00:00:00.000Z"],
	])("asks to wait until %s", async (until, expected) => {
		const waited = await runWait(delayNode, { until }, {});

		expect(waited.resumeAt?.toISOString()).toBe(expected);
		expect(waited.delayMs).toBeUndefined();
	});

	it("asks to wait for a time in the past too: the database's clock decides that it continues at once", async () => {
		expect(valid({ until: "2001-01-01T00:00:00Z" })).toBe(true);

		const waited = await runWait(delayNode, { until: "2001-01-01T00:00:00Z" }, { order: 7 });
		expect(waited.resumeAt?.toISOString()).toBe("2001-01-01T00:00:00.000Z");
		expect(waited.output).toEqual({ order: 7 });
	});

	it("has no bound of its own for a time: the life of the run is the bound", () => {
		expect(valid({ until: "2099-01-01T00:00:00Z" })).toBe(true);
	});

	it.each([
		["a date without a time", "2026-12-24"],
		["a time without a time zone", "2026-12-24T18:00:00"],
		["a space for the T", "2026-12-24 18:00:00Z"],
		["a time zone without a colon", "2026-12-24T18:00:00+0100"],
		["a month that does not exist", "2026-13-24T18:00:00Z"],
		["a day that does not exist", "2026-02-30T18:00:00Z"],
		["the 29th of February of a year that has none", "2027-02-29T00:00:00Z"],
		["an hour that does not exist", "2026-12-24T24:00:00Z"],
		["a minute that does not exist", "2026-12-24T18:60:00Z"],
		["a time zone that does not exist", "2026-12-24T18:00:00+25:00"],
		["words", "tomorrow at noon"],
		["a number of milliseconds as text", "1798135200000"],
		["nothing", ""],
		["a text around it", " 2026-12-24T18:00:00Z "],
	])("rejects %s", (_label, until) => {
		expect(valid({ until })).toBe(false);
	});

	it.each([
		["a number", 1798135200000],
		["null", null],
		["an object", { at: "2026-12-24T18:00:00Z" }],
		["a boolean", true],
	])("rejects a time that is %s", (_label, until) => {
		expect(valid({ until })).toBe(false);
	});

	it("says which form a time has", () => {
		expect(issues({ until: "2026-12-24" })).toEqual(["until: A time is a date and time in ISO 8601 form with a time zone, for example 2026-12-24T18:00:00Z or 2026-12-24T19:00:00+01:00"]);
	});

	describe("as an expression", () => {
		it("reads the time from the input, the trigger, or a node upstream", async () => {
			const fromInput = await runWait(delayNode, { until: "{{ input.sendAt }}" }, { sendAt: "2026-12-24T18:00:00Z" });
			expect(fromInput.resumeAt?.toISOString()).toBe("2026-12-24T18:00:00.000Z");

			const fromTrigger = await runWait(delayNode, { until: "{{ trigger.sendAt }}" }, {}, { trigger: { sendAt: "2026-12-24T19:00:00+01:00" } });
			expect(fromTrigger.resumeAt?.toISOString()).toBe("2026-12-24T18:00:00.000Z");

			const fromNode = await runWait(delayNode, { until: "{{ nodes.plan.output.at }}" }, {}, { nodes: { plan: { output: { at: "2026-12-24T18:00:00Z" } } } });
			expect(fromNode.resumeAt?.toISOString()).toBe("2026-12-24T18:00:00.000Z");
		});

		it("may be a part of the time", async () => {
			const waited = await runWait(delayNode, { until: "{{ input.day }}T09:00:00Z" }, { day: "2026-12-24" });

			expect(waited.resumeAt?.toISOString()).toBe("2026-12-24T09:00:00.000Z");
		});

		it("takes a default for a time that may be absent", async () => {
			const waited = await runWait(delayNode, { until: '{{ input.sendAt ?? "2026-12-24T18:00:00Z" }}' }, {});

			expect(waited.resumeAt?.toISOString()).toBe("2026-12-24T18:00:00.000Z");
		});

		it("is checked when the workflow is saved: a broken expression is refused", () => {
			expect(valid({ until: "{{ input.sendAt }}" })).toBe(true);
			expect(valid({ until: "{{ input.sendAt" })).toBe(false);
			expect(valid({ until: "{{ input..sendAt }}" })).toBe(false);
			expect(valid({ until: "{{ secrets.sendAt }}" })).toBe(false);
		});

		it("reports the references it reads, for static validation", () => {
			const config = delayNode.configSchema.parse({ until: '{{ nodes.plan.output.at ?? input.sendAt }}' });
			const references = delayNode.references?.(config) ?? [];

			expect(references.map((reference) => reference.root)).toEqual(["nodes", "input"]);
			expect(delayNode.references?.(delayNode.configSchema.parse({ duration: { amount: 5, unit: "minutes" } }))).toEqual([]);
			expect(delayNode.references?.(delayNode.configSchema.parse({ until: "2026-12-24T18:00:00Z" }))).toEqual([]);
		});

		it("fails the step when the reference is missing", async () => {
			const error = await runError(delayNode, { until: "{{ input.sendAt }}" }, {});

			expect(error).toBeInstanceOf(ExpressionError);
			expect((error as ExpressionError).code).toBe("EXPR_MISSING_REFERENCE");
		});

		it.each([
			["a number", 1798135200000, "a number"],
			["null", null, "null"],
			["an object", { at: "2026-12-24T18:00:00Z" }, "an object"],
			["a boolean", true, "a boolean"],
		])("fails the step when it evaluates to %s", async (_label, sendAt, type) => {
			const error = await runError(delayNode, { until: "{{ input.sendAt }}" }, { sendAt });

			expect(error).toBeInstanceOf(ExpressionError);
			expect((error as ExpressionError).code).toBe("EXPR_TYPE_MISMATCH");
			expect((error as ExpressionError).category).toBe("validation");
			expect((error as Error).message).toContain(type);
		});

		it.each([["2026-12-24"], ["2026-02-30T18:00:00Z"], ["tomorrow at noon"], [""]])("fails the step when it evaluates to the text %j", async (sendAt) => {
			const error = await runError(delayNode, { until: "{{ input.sendAt }}" }, { sendAt });

			expect(error).toBeInstanceOf(NodeInputError);
			expect((error as NodeInputError).category).toBe("validation");
			expect((error as Error).message).toContain("ISO 8601");
		});

		it("does not put the value in the error message", async () => {
			const wrongText = await runError(delayNode, { until: "{{ input.sendAt }}" }, { sendAt: "hunter2-is-no-time" });
			const wrongType = await runError(delayNode, { until: "{{ input.sendAt }}" }, { sendAt: { password: "hunter2" } });

			expect((wrongText as Error).message).not.toContain("hunter2");
			expect((wrongType as Error).message).not.toContain("hunter2");
		});
	});
});

describe("delay — config validation", () => {
	it("takes a duration or a time, and not both", () => {
		expect(valid({ duration: { amount: 5, unit: "minutes" } })).toBe(true);
		expect(valid({ until: "2026-12-24T18:00:00Z" })).toBe(true);

		expect(issues({})).toEqual([": A delay needs a `duration` or an `until`"]);
		expect(issues({ duration: { amount: 5, unit: "minutes" }, until: "2026-12-24T18:00:00Z" })).toEqual([": A delay takes a `duration` or an `until`, not both"]);
	});

	it.each([
		["a field it does not know", { duration: { amount: 5, unit: "minutes" }, jitter: true }],
		["a duration of null next to a time", { duration: null, until: "2026-12-24T18:00:00Z" }],
		["a bare number of seconds", { seconds: 5 }],
	])("rejects %s", (_label, config) => {
		expect(valid(config)).toBe(false);
	});

	it("reports an invalid config as a terminal config error before running", async () => {
		const error = await runError(delayNode, { duration: { amount: 31, unit: "days" } }, {});

		expect(error).toBeInstanceOf(NodeConfigError);
		expect((error as Error).message).toContain("30 days");
	});
});
