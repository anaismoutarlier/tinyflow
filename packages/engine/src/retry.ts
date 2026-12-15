import { DEFAULT_RETRY_POLICY, RETRY_LIMITS, RetryOverrideSchema, type ErrorCategory, type RetryPolicy } from "@tinyflow/schemas";
import { formatConfigIssues } from "./errors.js";

export type RetryPolicyResolution = { ok: true; policy: RetryPolicy } | { ok: false; message: string };

/**
 * The retry policy of one node: each field its `retry` states, and the rest
 * from the default of its kind (decision F5). Refuses a `retry` that is out
 * of bounds (decision F17), and a first delay above the longest delay once
 * the two are put together: a node may state only one of them.
 *
 * The graph validator reports the refusal when a workflow is published; the
 * worker meets it only in a definition that was stored without that check.
 */
export function resolveRetryPolicy(kindDefault: RetryPolicy = DEFAULT_RETRY_POLICY, override: unknown): RetryPolicyResolution {
	if (override === undefined) return { ok: true, policy: kindDefault };

	const parsed = RetryOverrideSchema.safeParse(override);
	if (!parsed.success) return { ok: false, message: formatConfigIssues(parsed.error.issues) };

	const stated = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined));
	const policy: RetryPolicy = { ...kindDefault, ...stated };
	if (policy.initialDelayMs > policy.maxDelayMs) {
		return { ok: false, message: `initialDelayMs: The first delay (${policy.initialDelayMs} ms) must not be longer than the longest delay, maxDelayMs (${policy.maxDelayMs} ms)` };
	}
	return { ok: true, policy };
}

/**
 * How long to wait before the next attempt, in whole milliseconds.
 *
 * `failures` counts the attempts the policy has seen fail, this one included:
 * the wait after the first failure is `initialDelayMs`, and every later one
 * is the one before it times `multiplier`, up to `maxDelayMs`. With full
 * jitter the wait is a random part of that time, so that steps which failed
 * together do not come back together. `random` answers in [0, 1) like
 * Math.random; it is a parameter so that a test knows the answer.
 *
 * `retryAfterMs` is what the other side asked for, when it did (decisions
 * F19 and F46): the wait is then the larger of that and the backoff. It may
 * be longer than `maxDelayMs`, which bounds the backoff only, and is one
 * hour at most.
 */
export function retryDelayMs(policy: RetryPolicy, failures: number, random: () => number = Math.random, retryAfterMs?: number): number {
	const ceiling = Math.min(policy.maxDelayMs, policy.initialDelayMs * policy.multiplier ** (failures - 1));
	const backoff = Math.round(policy.jitter === "full" ? random() * ceiling : ceiling);

	if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) return backoff;
	return Math.max(backoff, Math.min(Math.ceil(retryAfterMs), RETRY_LIMITS.maxDelayMs));
}

/**
 * Whether a step that failed with an error of this category is tried again.
 * `attemptsUsed` counts the attempts the policy has seen, this one included;
 * an attempt that was lost with its worker is not among them (decision F18).
 */
export function shouldRetry(policy: RetryPolicy, category: ErrorCategory, attemptsUsed: number): boolean {
	return attemptsUsed < policy.maxAttempts && (policy.retryOn as readonly ErrorCategory[]).includes(category);
}
