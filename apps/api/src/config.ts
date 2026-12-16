/**
 * What the API reads from the environment besides its connection string.
 * Pure functions, so that every reading of a setting can be tested; a value
 * that cannot be read is an error at startup, never a silent default.
 */
import { CredentialKeyError, readSealingKey, type SealingKey } from "@tinyflow/credentials";
import type { WebhookLimits } from "@tinyflow/database";
import { parseAllowedPrivateHosts } from "@tinyflow/nodes";

type Env = Record<string, string | undefined>;

/**
 * The private addresses the HTTP Request node may call (decision F7), set as
 * HTTP_ALLOWED_PRIVATE_HOSTS: the list the worker reads. The API sends no
 * request with it. It reads the list so that a workflow which calls one of
 * these addresses can be published (decision F47).
 */
export function allowedPrivateHostsFrom(env: Env): string[] {
	return parseAllowedPrivateHosts(env.HTTP_ALLOWED_PRIVATE_HOSTS);
}

/**
 * The limits on runs a webhook starts, per workflow (decisions F10, F33):
 * WEBHOOK_RUNS_PER_MINUTE (60) and WEBHOOK_MAX_UNFINISHED_RUNS (100). Each a
 * whole number, 1 or more; the default when not set.
 */
export function webhookLimitsFrom(env: Env): WebhookLimits {
	return { runsPerMinute: wholeNumberFrom(env, "WEBHOOK_RUNS_PER_MINUTE", 60), maxUnfinishedRuns: wholeNumberFrom(env, "WEBHOOK_MAX_UNFINISHED_RUNS", 100) };
}

/** A whole number, 1 or more, written in digits; the default when the variable is not set or empty. */
function wholeNumberFrom(env: Env, variable: string, fallback: number): number {
	const value = (env[variable] ?? "").trim();
	if (value === "") return fallback;
	const number = /^\d+$/.test(value) ? Number(value) : NaN;
	if (!Number.isSafeInteger(number) || number < 1) {
		throw new Error(`${variable} must be a whole number, 1 or more, got ${JSON.stringify(env[variable])}`);
	}
	return number;
}

/**
 * Whether the session cookie is marked `Secure` (sent over HTTPS only).
 * On unless COOKIE_SECURE=false: a deployment that forgets the setting is
 * safe, and plain HTTP on localhost has to say so.
 */
export function secureCookiesFrom(env: Env): boolean {
	const value = env.COOKIE_SECURE;
	if (value === undefined || value === "" || value === "true") return true;
	if (value === "false") return false;
	throw new Error(`COOKIE_SECURE must be "true" or "false", got ${JSON.stringify(value)}`);
}

/**
 * Which proxies in front of the API are believed when they name the client's
 * address in X-Forwarded-For; handed to Express as its "trust proxy" setting.
 * The limit on failed logins counts per client address, so behind a proxy
 * that is not trusted here, every client counts as the proxy.
 *
 * - not set, empty, `false`, `0`: no proxy; the address is the one that connected
 * - a whole number: that many proxies, counted from the API outwards
 * - otherwise: the proxies themselves, as a comma-separated list of
 *   addresses, subnets, or the names Express knows (`loopback`, `linklocal`,
 *   `uniquelocal`)
 */
export function trustProxyFrom(env: Env): false | number | string[] {
	const value = (env.TRUST_PROXY ?? "").trim();
	if (value === "" || value === "false" || value === "0") return false;

	if (value.toLowerCase() === "true") {
		throw new Error(
			"TRUST_PROXY=true is not supported: it would believe X-Forwarded-For from anyone, and a client could then name any address as its own. " +
				"Give the number of proxies in front of the API (TRUST_PROXY=1) or their addresses.",
		);
	}
	if (/^\d+$/.test(value)) return Number(value);
	// "-1", "1.5", "1e3": numbers, but no count of proxies. (An address such as 10.0.0.5 is not a number.)
	if (Number.isFinite(Number(value))) {
		throw new Error(`TRUST_PROXY must be a whole number of proxies or a list of their addresses, got ${JSON.stringify(value)}`);
	}

	return value
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");
}

/**
 * The key the API seals credentials with (decision F26): the public key of
 * the pair, set as CREDENTIALS_PUBLIC_KEY the way `credentials-keygen` prints
 * it. Null when it is not set: the API starts, and its credential routes
 * answer that credentials are not set up.
 *
 * The API reads no other key. A value that is no public key is refused, and
 * the message does not repeat it: it may be the private key, set by mistake.
 */
export function credentialsKeyFrom(env: Env): SealingKey | null {
	const value = (env.CREDENTIALS_PUBLIC_KEY ?? "").trim();
	if (value === "") return null;

	try {
		return readSealingKey(value);
	} catch (error) {
		if (error instanceof CredentialKeyError) throw new Error(`CREDENTIALS_PUBLIC_KEY cannot be read: ${error.message}`);
		throw error;
	}
}
