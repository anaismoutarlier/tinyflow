import { describe, it, expect } from "vitest";
import { DEFAULT_RETRY_POLICY, ErrorCategorySchema, TRANSIENT_ERROR_CATEGORIES, type ErrorCategory, type RetryPolicy } from "@tinyflow/schemas";
import { resolveRetryPolicy, retryDelayMs, shouldRetry } from "../retry.js";

/** What decision F17 gives the HTTP Request node. */
const http: RetryPolicy = { maxAttempts: 3, initialDelayMs: 1000, multiplier: 2, maxDelayMs: 60_000, jitter: "full", retryOn: [...TRANSIENT_ERROR_CATEGORIES] };
const steady: RetryPolicy = { ...http, jitter: "none" };

describe("retryDelayMs", () => {
	it("without jitter is the first delay, then that times the factor for every failure before", () => {
		expect([1, 2, 3, 4, 5].map((failures) => retryDelayMs(steady, failures))).toEqual([1000, 2000, 4000, 8000, 16_000]);
	});

	it("never exceeds the longest delay", () => {
		expect([6, 7, 8, 9].map((failures) => retryDelayMs(steady, failures))).toEqual([32_000, 60_000, 60_000, 60_000]);
		expect(retryDelayMs({ ...steady, multiplier: 10, maxDelayMs: 3_600_000 }, 400)).toBe(3_600_000);
	});

	it("stays the same with a factor of 1", () => {
		expect([1, 2, 3].map((failures) => retryDelayMs({ ...steady, multiplier: 1 }, failures))).toEqual([1000, 1000, 1000]);
	});

	it("is a whole number of milliseconds", () => {
		expect(retryDelayMs({ ...steady, initialDelayMs: 100, multiplier: 1.5 }, 4)).toBe(338); // 337.5
	});

	it("with full jitter is a random part of that time, from the source it is given", () => {
		expect(retryDelayMs(http, 1, () => 0.5)).toBe(500);
		expect(retryDelayMs(http, 3, () => 0.25)).toBe(1000);
		expect(retryDelayMs(http, 9, () => 0.5)).toBe(30_000);
		expect(retryDelayMs(http, 2, () => 0.3337)).toBe(667); // 667.4
	});

	it("with full jitter is anything from no wait to the whole time", () => {
		expect(retryDelayMs(http, 2, () => 0)).toBe(0);
		expect(retryDelayMs(http, 2, () => 0.999999)).toBe(2000);
	});

	it("without jitter does not ask for a random number", () => {
		const random = () => {
			throw new Error("not to be called");
		};

		expect(retryDelayMs(steady, 2, random)).toBe(2000);
	});

	it("uses Math.random when it is given no source", () => {
		for (let n = 0; n < 50; n++) {
			const delay = retryDelayMs(http, 2);
			expect(delay).toBeGreaterThanOrEqual(0);
			expect(delay).toBeLessThanOrEqual(2000);
		}
	});

	describe("when the other side said how long to wait (decisions F19 and F46)", () => {
		const half = () => 0.5;

		it("is the larger of that and the backoff", () => {
			expect(retryDelayMs(steady, 1, half, 5000)).toBe(5000);
			expect(retryDelayMs(steady, 3, half, 1500)).toBe(4000);
			// Against the backoff as it is after jitter, so the step never comes back before the other side asked.
			expect(retryDelayMs(http, 1, half, 800)).toBe(800);
			expect(retryDelayMs(http, 1, half, 300)).toBe(500);
			expect(retryDelayMs(http, 1, () => 0, 0)).toBe(0);
		});

		it("may be longer than the longest delay of the policy, and is one hour at most", () => {
			expect(retryDelayMs(steady, 1, half, 120_000)).toBe(120_000);
			expect(retryDelayMs(steady, 1, half, 3_600_000)).toBe(3_600_000);
			expect(retryDelayMs(steady, 1, half, 3_600_001)).toBe(3_600_000);
			expect(retryDelayMs(steady, 1, half, 86_400_000)).toBe(3_600_000);
			expect(retryDelayMs(steady, 1, half, Number.MAX_VALUE)).toBe(3_600_000);
		});

		it("is a whole number of milliseconds, and never shorter than what was asked", () => {
			expect(retryDelayMs(steady, 1, half, 1200.2)).toBe(1201);
		});

		it.each([undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("is the backoff alone for %s", (retryAfterMs) => {
			expect(retryDelayMs(steady, 2, half, retryAfterMs)).toBe(2000);
			expect(retryDelayMs(http, 2, half, retryAfterMs)).toBe(1000);
		});
	});
});

describe("shouldRetry", () => {
	const transient = new Set<ErrorCategory>(TRANSIENT_ERROR_CATEGORIES);

	describe.each(ErrorCategorySchema.options)("an error of the category %s", (category) => {
		it(`is ${transient.has(category) ? "" : "not "}retried under the policy of the HTTP Request node`, () => {
			expect(shouldRetry(http, category, 1)).toBe(transient.has(category));
			expect(shouldRetry(http, category, 2)).toBe(transient.has(category));
		});

		it("is not retried under the default of every other kind: it has one attempt", () => {
			expect(shouldRetry(DEFAULT_RETRY_POLICY, category, 1)).toBe(false);
		});

		it("is not retried once the attempts are used up", () => {
			expect(shouldRetry(http, category, 3)).toBe(false);
			expect(shouldRetry(http, category, 4)).toBe(false);
		});
	});

	it("follows the categories of an override, and nothing else", () => {
		const policy: RetryPolicy = { ...http, retryOn: ["unknown", "client_error"] };

		expect(shouldRetry(policy, "unknown", 1)).toBe(true);
		expect(shouldRetry(policy, "client_error", 2)).toBe(true);
		expect(shouldRetry(policy, "timeout", 1)).toBe(false);
		expect(shouldRetry(policy, "server_error", 1)).toBe(false);
	});

	it("retries nothing with an empty list", () => {
		for (const category of ErrorCategorySchema.options) {
			expect(shouldRetry({ ...http, retryOn: [] }, category, 1)).toBe(false);
		}
	});

	it("follows the attempts of an override", () => {
		const policy: RetryPolicy = { ...http, maxAttempts: 5 };

		expect([1, 2, 3, 4, 5].map((used) => shouldRetry(policy, "timeout", used))).toEqual([true, true, true, true, false]);
	});
});

describe("resolveRetryPolicy", () => {
	it("is the default of the kind for a node that states nothing", () => {
		expect(resolveRetryPolicy(http, undefined)).toEqual({ ok: true, policy: http });
		expect(resolveRetryPolicy(http, {})).toEqual({ ok: true, policy: http });
	});

	it("takes each field the node states, and the rest from the kind", () => {
		expect(resolveRetryPolicy(http, { maxAttempts: 5 })).toEqual({ ok: true, policy: { ...http, maxAttempts: 5 } });
		expect(resolveRetryPolicy(http, { retryOn: ["unknown"], jitter: "none" })).toEqual({ ok: true, policy: { ...http, retryOn: ["unknown"], jitter: "none" } });
		expect(resolveRetryPolicy(DEFAULT_RETRY_POLICY, { maxAttempts: 4, initialDelayMs: 250, multiplier: 1.5, maxDelayMs: 5000 })).toEqual({
			ok: true,
			policy: { maxAttempts: 4, initialDelayMs: 250, multiplier: 1.5, maxDelayMs: 5000, jitter: "full", retryOn: [...TRANSIENT_ERROR_CATEGORIES] },
		});
	});

	it("does not change the default it was given", () => {
		const before = structuredClone(http);

		resolveRetryPolicy(http, { maxAttempts: 9, retryOn: [] });

		expect(http).toEqual(before);
	});

	it("leaves a field that is given as undefined to the kind", () => {
		expect(resolveRetryPolicy(http, { maxAttempts: undefined, jitter: "none" })).toEqual({ ok: true, policy: { ...http, jitter: "none" } });
	});

	it.each([
		["no attempt", { maxAttempts: 0 }, "maxAttempts"],
		["more than ten attempts", { maxAttempts: 11 }, "maxAttempts"],
		["a first delay under 100 ms", { initialDelayMs: 99 }, "initialDelayMs"],
		["a first delay over an hour", { initialDelayMs: 3_600_001, maxDelayMs: 3_600_000 }, "initialDelayMs"],
		["a factor under 1", { multiplier: 0.9 }, "multiplier"],
		["a factor over 10", { multiplier: 10.1 }, "multiplier"],
		["a longest delay over an hour", { maxDelayMs: 3_600_001 }, "maxDelayMs"],
		["a jitter it does not know", { jitter: "equal" }, "jitter"],
		["a category it does not know", { retryOn: ["flaky"] }, "retryOn.0"],
		["the category canceled", { retryOn: ["timeout", "canceled"] }, "retryOn.1"],
		["the category abandoned", { retryOn: ["abandoned"] }, "retryOn.0"],
		["the category expired", { retryOn: ["expired"] }, "retryOn.0"],
		["a field it does not know", { maxAttempt: 2 }, "maxAttempt"],
	])("refuses %s and names the field", (_name, override, field) => {
		const resolved = resolveRetryPolicy(http, override);

		expect(resolved.ok).toBe(false);
		expect(resolved).toMatchObject({ message: expect.stringContaining(field) });
	});

	it("refuses a first delay above the longest delay, whichever of the two the node states (decision F41)", () => {
		const both = resolveRetryPolicy(http, { initialDelayMs: 5000, maxDelayMs: 4000 });
		const first = resolveRetryPolicy(http, { initialDelayMs: 90_000 }); // the kind's longest delay is 60 s
		const longest = resolveRetryPolicy(http, { maxDelayMs: 500 }); // the kind's first delay is 1 s

		for (const resolved of [both, first, longest]) {
			expect(resolved.ok).toBe(false);
			expect(resolved).toMatchObject({ message: expect.stringContaining("initialDelayMs") });
		}
		expect(first).toMatchObject({ message: expect.stringContaining("60000") });
	});

	it("refuses a retry that is no object", () => {
		expect(resolveRetryPolicy(http, "always").ok).toBe(false);
		expect(resolveRetryPolicy(http, null).ok).toBe(false);
		expect(resolveRetryPolicy(http, [3]).ok).toBe(false);
	});

	it("reports every field that is out of bounds", () => {
		const resolved = resolveRetryPolicy(http, { maxAttempts: 50, multiplier: 0 });

		expect(resolved).toMatchObject({ ok: false, message: expect.stringMatching(/maxAttempts.*multiplier/) });
	});
});
