/**
 * What the worker reads from the environment besides its connection string.
 * Pure functions, so that every reading of a setting can be tested; a value
 * that cannot be read is an error at startup, never a silent default.
 *
 * A setting that is not set is `undefined` here: the default is the worker's
 * (see WorkerOptions).
 */
type Env = Record<string, string | undefined>;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How many attempts of one step may be lost with their worker before the
 * step fails with MAX_ATTEMPTS_EXCEEDED (decision F18).
 */
export function maxAbandonedAttemptsFrom(env: Env): number | undefined {
	const value = wholeNumberFrom(env, "MAX_ABANDONED_ATTEMPTS");
	if (value === null) throw new Error(`MAX_ABANDONED_ATTEMPTS must be a whole number, 1 or more, got ${JSON.stringify(env.MAX_ABANDONED_ATTEMPTS)}`);
	return value;
}

/**
 * How long a run may live, counted from its creation (decision F19). Set in
 * days as RUN_LIFETIME_DAYS, answered in milliseconds.
 */
export function runLifetimeMsFrom(env: Env): number | undefined {
	const days = wholeNumberFrom(env, "RUN_LIFETIME_DAYS");
	if (days === null) throw new Error(`RUN_LIFETIME_DAYS must be a whole number of days, 1 or more, got ${JSON.stringify(env.RUN_LIFETIME_DAYS)}`);
	return days === undefined ? undefined : days * DAY_MS;
}

/** A whole number, 1 or more, written in digits. Undefined when the variable is not set or empty; null when it is something else. */
function wholeNumberFrom(env: Env, variable: string): number | undefined | null {
	const value = (env[variable] ?? "").trim();
	if (value === "") return undefined;
	if (!/^\d+$/.test(value)) return null;

	const number = Number(value);
	return Number.isSafeInteger(number) && number >= 1 ? number : null;
}
