import { describe, it, expect } from "vitest";
import { maxAbandonedAttemptsFrom, runLifetimeMsFrom } from "../config.js";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("maxAbandonedAttemptsFrom", () => {
	it.each([[undefined], [""], ["  "]])("leaves the choice to the worker for %j: three lost attempts (decision F18)", (value) => {
		expect(maxAbandonedAttemptsFrom({ MAX_ABANDONED_ATTEMPTS: value })).toBeUndefined();
	});

	it("reads a whole number, one or more", () => {
		expect(maxAbandonedAttemptsFrom({ MAX_ABANDONED_ATTEMPTS: "1" })).toBe(1);
		expect(maxAbandonedAttemptsFrom({ MAX_ABANDONED_ATTEMPTS: " 5 " })).toBe(5);
	});

	it.each(["0", "-1", "1.5", "1e3", "three", "3 attempts", "Infinity"])("refuses %j instead of guessing what was meant", (value) => {
		expect(() => maxAbandonedAttemptsFrom({ MAX_ABANDONED_ATTEMPTS: value })).toThrow(/MAX_ABANDONED_ATTEMPTS must be a whole number, 1 or more/);
	});
});

describe("runLifetimeMsFrom", () => {
	it.each([[undefined], [""], ["  "]])("leaves the choice to the worker for %j: 30 days (decision F19)", (value) => {
		expect(runLifetimeMsFrom({ RUN_LIFETIME_DAYS: value })).toBeUndefined();
	});

	it("reads a whole number of days and answers in milliseconds", () => {
		expect(runLifetimeMsFrom({ RUN_LIFETIME_DAYS: "1" })).toBe(DAY_MS);
		expect(runLifetimeMsFrom({ RUN_LIFETIME_DAYS: " 7 " })).toBe(7 * DAY_MS);
		expect(runLifetimeMsFrom({ RUN_LIFETIME_DAYS: "365" })).toBe(365 * DAY_MS);
	});

	it.each(["0", "-1", "1.5", "1e3", "a week", "7d", "Infinity"])("refuses %j instead of guessing what was meant", (value) => {
		expect(() => runLifetimeMsFrom({ RUN_LIFETIME_DAYS: value })).toThrow(/RUN_LIFETIME_DAYS must be a whole number of days, 1 or more/);
	});
});
