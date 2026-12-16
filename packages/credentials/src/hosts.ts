/**
 * The hosts a credential may be sent to (decisions C4 and F13).
 *
 * An entry is an exact host name, with a port or without: `api.example.com`
 * means port 443, `api.example.com:8443` means that port. There is no pattern
 * and no scheme: https is the only one a secret travels over.
 *
 * An entry is stored the way a request names its host, so that the worker can
 * compare name and port exactly: in lower case, an international name in its
 * ASCII form, an IPv6 address in brackets, and no port when it is 443.
 */

export interface HostEntry {
	/** The entry as it is stored: the host name, and `:port` unless the port is 443. */
	entry: string;
	hostname: string;
	port: number;
}

export type ParsedHostEntry = { ok: true; host: HostEntry } | { ok: false; problem: string };

export type NormalizedHosts = { ok: true; hosts: string[] } | { ok: false; problems: Array<{ index: number; problem: string }> };

const HTTPS_PORT = 443;
const MAX_PORT = 65535;
const MAX_HOSTNAME_LENGTH = 253;

const NOT_A_HOST_NAME = "Host is not a host name: letters, digits, hyphens, and underscores, in parts separated by dots, or an IP address";

const refused = (problem: string): ParsedHostEntry => ({ ok: false, problem });

/** The host and the port of an entry, cut at the colon that is not part of an IPv6 address. */
function splitPort(text: string): { hostname: string; port: string | null } | null {
	if (text.startsWith("[")) {
		const match = /^(\[[^\]]*\])(?::(.*))?$/s.exec(text);
		return match === null ? null : { hostname: match[1], port: match[2] ?? null };
	}

	const parts = text.split(":");
	if (parts.length > 2) return null;
	return { hostname: parts[0], port: parts.length === 2 ? parts[1] : null };
}

/** Reads one entry. A problem is a sentence for the user who wrote the entry. */
export function parseHostEntry(text: string): ParsedHostEntry {
	if (text === "") return refused("Host must not be empty");
	if (/\s/.test(text)) return refused("Host must not contain a space or a line break");
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) return refused("Host must be written without a scheme, as in api.example.com: the secret is sent over https only");
	if (/[/\\]/.test(text)) return refused("Host must be written without a path, as in api.example.com");
	if (/[?#]/.test(text)) return refused("Host must be written without a query or a fragment, as in api.example.com");
	if (text.includes("@")) return refused("Host must be written without a user or a password, as in api.example.com");
	if (text.includes("*")) return refused("Host must be an exact name: a pattern such as *.example.com is not supported, name each host");
	if (text.includes("%")) return refused(NOT_A_HOST_NAME);

	const split = splitPort(text);
	if (split === null) return refused(text.startsWith("[") ? NOT_A_HOST_NAME : `${NOT_A_HOST_NAME}. An IPv6 address is written in brackets`);
	if (split.hostname === "") return refused("Host must begin with a host name, as in api.example.com:8443");

	let port = HTTPS_PORT;
	if (split.port !== null) {
		port = /^[0-9]+$/.test(split.port) ? Number(split.port) : 0;
		if (port < 1 || port > MAX_PORT) return refused(`Host has a port that is not a number from 1 to ${MAX_PORT}`);
	}

	// The parser a request's URL goes through, so that the entry is spelled the way the request's host will be.
	let url: URL;
	try {
		url = new URL(`https://${split.hostname}`);
	} catch {
		return refused(NOT_A_HOST_NAME);
	}
	const hostname = url.hostname;
	if (url.host !== hostname || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return refused(NOT_A_HOST_NAME);

	// `1` is read as 0.0.0.1 and `0x7f.1` as 127.0.0.1: an entry in such a spelling would be stored and match no request.
	// A name outside ASCII has no spelling of its own in a request and is stored in its ASCII form.
	const isAscii = /^[\x21-\x7e]+$/.test(split.hostname);
	if (isAscii && split.hostname.toLowerCase() !== hostname) return refused(`Host is read as ${hostname}: write it that way`);

	if (!hostname.startsWith("[") && !/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(hostname)) return refused(NOT_A_HOST_NAME);
	if (hostname.length > MAX_HOSTNAME_LENGTH) return refused(`Host name must be at most ${MAX_HOSTNAME_LENGTH} characters`);

	return { ok: true, host: { entry: port === HTTPS_PORT ? hostname : `${hostname}:${port}`, hostname, port } };
}

/**
 * The list as it is stored: every entry read, in the order given, and one
 * entry kept of those that name the same host and port. Every entry that is
 * refused is reported by its place in the list.
 */
export function normalizeAllowedHosts(entries: readonly string[]): NormalizedHosts {
	const hosts: string[] = [];
	const problems: Array<{ index: number; problem: string }> = [];

	entries.forEach((text, index) => {
		const parsed = parseHostEntry(text);
		if (!parsed.ok) problems.push({ index, problem: parsed.problem });
		else if (!hosts.includes(parsed.host.entry)) hosts.push(parsed.host.entry);
	});

	return problems.length > 0 ? { ok: false, problems } : { ok: true, hosts };
}

/**
 * Whether a credential with these stored entries may be sent to this URL
 * (decisions C4, C8): over https, to a host and a port that one entry names
 * exactly. A URL spells its host as an entry is stored, so the two are compared as text.
 */
export function isAllowedDestination(url: URL, allowedHosts: readonly string[]): boolean {
	return url.protocol === "https:" && allowedHosts.includes(url.host);
}
