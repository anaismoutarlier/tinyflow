/**
 * What the worker reads from the environment besides its connection string.
 * Pure functions, so that every reading of a setting can be tested; a value
 * that cannot be read is an error at startup, never a silent default.
 *
 * A setting that is not set is `undefined` here: the default is the worker's
 * (see WorkerOptions).
 */
import { readOpeningKey, type OpeningKey } from "@tinyflow/credentials/open";
import { parseAllowedPrivateHosts } from "@tinyflow/nodes";

type Env = Record<string, string | undefined>;

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_SECONDS = 24 * 60 * 60;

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

/** How many jobs the worker holds at a time, each with a lease of its own (decision F11). */
export function concurrencyFrom(env: Env): number | undefined {
	const value = wholeNumberFrom(env, "WORKER_CONCURRENCY");
	if (value === null) throw new Error(`WORKER_CONCURRENCY must be a whole number, 1 or more, got ${JSON.stringify(env.WORKER_CONCURRENCY)}`);
	return value;
}

/**
 * The longest one attempt of a step may take (decision F20). Set in seconds
 * as ATTEMPT_TIMEOUT_SECONDS, answered in milliseconds.
 */
export function attemptTimeoutMsFrom(env: Env): number | undefined {
	return secondsFrom(env, "ATTEMPT_TIMEOUT_SECONDS");
}

/**
 * How long a worker that is asked to stop waits for the jobs it holds before
 * it lets them go. Set in seconds as SHUTDOWN_GRACE_SECONDS, answered in
 * milliseconds.
 */
export function shutdownGraceMsFrom(env: Env): number | undefined {
	return secondsFrom(env, "SHUTDOWN_GRACE_SECONDS");
}

/**
 * The private addresses the HTTP Request node may call (decision F7): pairs
 * of a host and a port, set as HTTP_ALLOWED_PRIVATE_HOSTS and separated by
 * commas. None when the variable is not set: the node then calls public
 * addresses only.
 */
export function allowedPrivateHostsFrom(env: Env): string[] {
	return parseAllowedPrivateHosts(env.HTTP_ALLOWED_PRIVATE_HOSTS);
}

/**
 * The private key of the pair for credentials (decision F26), set as
 * CREDENTIALS_PRIVATE_KEY the way the setup wizard prints it. Null when the
 * variable is not set: the worker starts, and a step that names a credential
 * fails with CREDENTIALS_NOT_CONFIGURED. The error for a value that is no key
 * names the variable and never repeats the value.
 */
export function credentialsKeyFrom(env: Env): OpeningKey | null {
	const value = (env.CREDENTIALS_PRIVATE_KEY ?? "").trim();
	if (value === "") return null;
	try {
		return readOpeningKey(value);
	} catch (error) {
		throw new Error(`CREDENTIALS_PRIVATE_KEY cannot be read: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** A time in whole seconds, a day at most: a timer cannot wait much longer than three weeks, and nothing here should. */
function secondsFrom(env: Env, variable: string): number | undefined {
	const seconds = wholeNumberFrom(env, variable);
	if (seconds === null || (seconds !== undefined && seconds > DAY_SECONDS)) {
		throw new Error(`${variable} must be a whole number of seconds, between 1 and ${DAY_SECONDS}, got ${JSON.stringify(env[variable])}`);
	}
	return seconds === undefined ? undefined : seconds * 1000;
}

/** A whole number, 1 or more, written in digits. Undefined when the variable is not set or empty; null when it is something else. */
function wholeNumberFrom(env: Env, variable: string): number | undefined | null {
	const value = (env[variable] ?? "").trim();
	if (value === "") return undefined;
	if (!/^\d+$/.test(value)) return null;

	const number = Number(value);
	return Number.isSafeInteger(number) && number >= 1 ? number : null;
}
