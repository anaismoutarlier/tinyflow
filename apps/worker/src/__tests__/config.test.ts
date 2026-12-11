import { describe, it, expect } from "vitest";
import { attemptTimeoutMsFrom, concurrencyFrom, maxAbandonedAttemptsFrom, runLifetimeMsFrom, shutdownGraceMsFrom } from "../config.js";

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

describe("concurrencyFrom", () => {
	it.each([[undefined], [""], ["  "]])("leaves the choice to the worker for %j: five jobs at a time (decision F11)", (value) => {
		expect(concurrencyFrom({ WORKER_CONCURRENCY: value })).toBeUndefined();
	});

	it("reads a whole number, one or more", () => {
		expect(concurrencyFrom({ WORKER_CONCURRENCY: "1" })).toBe(1);
		expect(concurrencyFrom({ WORKER_CONCURRENCY: " 20 " })).toBe(20);
	});

	it.each(["0", "-1", "1.5", "1e3", "five", "5 jobs", "Infinity"])("refuses %j instead of guessing what was meant", (value) => {
		expect(() => concurrencyFrom({ WORKER_CONCURRENCY: value })).toThrow(/WORKER_CONCURRENCY must be a whole number, 1 or more/);
	});
});

describe("attemptTimeoutMsFrom", () => {
	it.each([[undefined], [""], ["  "]])("leaves the choice to the worker for %j: five minutes (decision F20)", (value) => {
		expect(attemptTimeoutMsFrom({ ATTEMPT_TIMEOUT_SECONDS: value })).toBeUndefined();
	});

	it("reads a whole number of seconds and answers in milliseconds", () => {
		expect(attemptTimeoutMsFrom({ ATTEMPT_TIMEOUT_SECONDS: "1" })).toBe(1000);
		expect(attemptTimeoutMsFrom({ ATTEMPT_TIMEOUT_SECONDS: " 300 " })).toBe(300_000);
		expect(attemptTimeoutMsFrom({ ATTEMPT_TIMEOUT_SECONDS: "86400" })).toBe(DAY_MS);
	});

	it.each(["0", "-1", "1.5", "1e3", "five minutes", "5m", "Infinity"])("refuses %j instead of guessing what was meant", (value) => {
		expect(() => attemptTimeoutMsFrom({ ATTEMPT_TIMEOUT_SECONDS: value })).toThrow(/ATTEMPT_TIMEOUT_SECONDS must be a whole number of seconds, between 1 and 86400/);
	});

	it("refuses more than a day: a timer cannot wait much longer, and no attempt should", () => {
		expect(() => attemptTimeoutMsFrom({ ATTEMPT_TIMEOUT_SECONDS: "86401" })).toThrow(/ATTEMPT_TIMEOUT_SECONDS must be a whole number of seconds, between 1 and 86400/);
	});
});

describe("shutdownGraceMsFrom", () => {
	it.each([[undefined], [""], ["  "]])("leaves the choice to the worker for %j: half a minute", (value) => {
		expect(shutdownGraceMsFrom({ SHUTDOWN_GRACE_SECONDS: value })).toBeUndefined();
	});

	it("reads a whole number of seconds and answers in milliseconds", () => {
		expect(shutdownGraceMsFrom({ SHUTDOWN_GRACE_SECONDS: "1" })).toBe(1000);
		expect(shutdownGraceMsFrom({ SHUTDOWN_GRACE_SECONDS: " 30 " })).toBe(30_000);
	});

	it.each(["0", "-1", "1.5", "1e3", "a while", "30s", "Infinity", "86401"])("refuses %j instead of guessing what was meant", (value) => {
		expect(() => shutdownGraceMsFrom({ SHUTDOWN_GRACE_SECONDS: value })).toThrow(/SHUTDOWN_GRACE_SECONDS must be a whole number of seconds, between 1 and 86400/);
	});
});
