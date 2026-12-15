/**
 * What the API reads from the environment besides its connection string.
 * Pure functions, so that every reading of a setting can be tested; a value
 * that cannot be read is an error at startup, never a silent default.
 */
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
