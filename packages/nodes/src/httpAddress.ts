/**
 * Where the HTTP Request node may send a request (decisions F25, F48), and the
 * exceptions an installation states (decision F7).
 *
 * The rule is one sentence: an address that is not reachable from the public
 * internet is not called. A workflow could otherwise read what only the
 * worker's machine and its network can see: a service on localhost, the
 * metadata address of a cloud, a database beside it.
 *
 * Nothing here opens a connection or resolves a name. A name is checked where
 * it is resolved for the connection (see httpClient.ts), so that the address
 * that was checked is the one connected to.
 */

/** Why a URL is not called. `kind` says which rule refused it. */
export interface UrlProblem {
	kind: "scheme" | "credentials" | "address";
	message: string;
}

const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443" };

/**
 * The host and port of a URL in the form an exception is written in:
 * `localhost:8080`, `10.0.0.5:443`, `[::1]:3000`. A URL without a port has
 * the port of its scheme.
 */
export function hostAndPort(url: URL): string {
	return `${url.hostname}:${url.port || (DEFAULT_PORTS[url.protocol] ?? "")}`;
}

/**
 * The address when the host of a URL is one, and null when it is a name.
 * Takes `URL.hostname`, which has already brought every way of writing an
 * IPv4 address (`2130706433`, `0x7f.1`, `127.1`) into the dotted form, and
 * which writes an IPv6 address in brackets.
 */
export function literalAddress(hostname: string): string | null {
	if (hostname.startsWith("[") && hostname.endsWith("]")) return hostname.slice(1, -1);
	return parseIPv4(hostname) === null ? null : hostname;
}

/**
 * Why a URL is not called, or null when nothing speaks against it yet: a
 * name is let through here and checked when it is resolved.
 *
 * `allowed` holds the exceptions as `hostAndPort` writes them. An exception
 * skips the address check for its host and port, and nothing else.
 */
export function urlProblem(url: URL, allowed: ReadonlySet<string>): UrlProblem | null {
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return { kind: "scheme", message: `only http and https URLs are called, and this one is ${url.protocol.replace(/:$/, "")}` };
	}
	if (url.username !== "" || url.password !== "") {
		return { kind: "credentials", message: "the URL carries a user name or a password; send them in a header instead" };
	}
	if (allowed.has(hostAndPort(url))) return null;

	const address = literalAddress(url.hostname);
	if (address !== null) {
		const problem = addressProblem(address);
		return problem === null ? null : { kind: "address", message: `${address} is ${problem}` };
	}
	if (isLocalhostName(url.hostname)) {
		return { kind: "address", message: `${url.hostname} is the machine the request would be sent from` };
	}
	return null;
}

// "localhost" and every name below it mean the machine itself (RFC 6761), whatever a name server says.
function isLocalhostName(hostname: string): boolean {
	const name = hostname.replace(/\.$/, "");
	return name === "localhost" || name.endsWith(".localhost");
}

// A name as an exception may write it: labels of letters, digits, hyphens, and underscores.
const NAME_LABEL = "[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?";
const EXCEPTION = new RegExp(`^(\\[[0-9a-f:.]+\\]|${NAME_LABEL}(?:\\.${NAME_LABEL})*):(\\d{1,5})$`, "i");

/**
 * Reads HTTP_ALLOWED_PRIVATE_HOSTS: exact `host:port` pairs, separated by
 * commas (`localhost:8080,10.0.0.5:443,[::1]:3000`). The port is part of the
 * pair, and a name stands for itself only: there is no pattern.
 *
 * Answers each pair the way `hostAndPort` writes it. Throws for an entry that
 * is not a pair, with a message that names the variable and the entry, so
 * that a service refuses to start instead of running with half a list.
 */
export function parseAllowedPrivateHosts(value: string | undefined): string[] {
	const pairs = new Set<string>();

	for (const raw of (value ?? "").split(",")) {
		const entry = raw.trim();
		if (entry === "") continue;

		const pair = parseException(entry);
		if (pair === null) {
			throw new Error(
				`HTTP_ALLOWED_PRIVATE_HOSTS must be a list of host:port pairs separated by commas, such as localhost:8080,10.0.0.5:443 (an IPv6 address in brackets: [::1]:3000); ${JSON.stringify(entry)} is not one`,
			);
		}
		pairs.add(pair);
	}
	return [...pairs];
}

function parseException(entry: string): string | null {
	const match = EXCEPTION.exec(entry);
	if (!match) return null;

	const port = Number(match[2]);
	if (port < 1 || port > 65535) return null;

	// The URL parser writes the host as it will write the host of a request.
	let url: URL;
	try {
		url = new URL(`http://${match[1]}/`);
	} catch {
		return null;
	}
	return `${url.hostname}:${port}`;
}

/**
 * Why an IP address is not called, as words that finish the sentence
 * "<address> is …", or null for an address of the public internet.
 *
 * IPv4: every range that IANA lists as not globally reachable. IPv6: only
 * 2000::/3 holds addresses of the internet, less its documentation and
 * benchmarking ranges; the forms that carry an IPv4 address (mapped,
 * compatible, NAT64, 6to4, Teredo) are judged by the address they carry.
 */
export function addressProblem(address: string): string | null {
	const ipv4 = parseIPv4(address);
	if (ipv4 !== null) return ipv4Problem(ipv4);

	const groups = parseIPv6(address);
	if (groups !== null) return ipv6Problem(groups);

	return "not an IP address";
}

const RESERVED = "a reserved address, not one of the public internet";
const PRIVATE = "a private address";
const LOOPBACK = "a loopback address";
const LINK_LOCAL = "a link-local address";
const MULTICAST = "a multicast address";
const UNSPECIFIED = "the unspecified address";

// [network, prefix length, what it is]. Checked in order.
const IPV4_RANGES: ReadonlyArray<readonly [string, number, string]> = [
	["0.0.0.0", 32, UNSPECIFIED],
	["0.0.0.0", 8, RESERVED],
	["10.0.0.0", 8, PRIVATE],
	// Shared address space between a carrier and its customers
	["100.64.0.0", 10, PRIVATE],
	["127.0.0.0", 8, LOOPBACK],
	// Holds 169.254.169.254, where a cloud answers with the machine's credentials
	["169.254.0.0", 16, LINK_LOCAL],
	["172.16.0.0", 12, PRIVATE],
	// IETF protocol assignments
	["192.0.0.0", 24, RESERVED],
	// Documentation
	["192.0.2.0", 24, RESERVED],
	["198.51.100.0", 24, RESERVED],
	["203.0.113.0", 24, RESERVED],
	["192.168.0.0", 16, PRIVATE],
	// Benchmarking
	["198.18.0.0", 15, RESERVED],
	["224.0.0.0", 4, MULTICAST],
	["255.255.255.255", 32, "the broadcast address"],
	["240.0.0.0", 4, RESERVED],
].map(([network, length, what]) => [network as string, length as number, what as string] as const);

const IPV4_NETWORKS = IPV4_RANGES.map(([network, length, what]) => ({ network: parseIPv4(network) as number, length, what }));

function ipv4Problem(address: number): string | null {
	for (const { network, length, what } of IPV4_NETWORKS) {
		if (sameIPv4Prefix(address, network, length)) return what;
	}
	return null;
}

function sameIPv4Prefix(a: number, b: number, length: number): boolean {
	if (length === 0) return true;
	const mask = (0xffffffff << (32 - length)) >>> 0;
	return (a & mask) >>> 0 === (b & mask) >>> 0;
}

function ipv6Problem(groups: number[]): string | null {
	const leadingZeros = groups.findIndex((group) => group !== 0);
	const lastTwo = ((groups[6] << 16) | groups[7]) >>> 0;

	if (leadingZeros === -1) return UNSPECIFIED;
	if (leadingZeros === 7 && groups[7] === 1) return LOOPBACK;

	// IPv4-compatible (::a.b.c.d) and IPv4-mapped (::ffff:a.b.c.d)
	if (leadingZeros >= 6 || (leadingZeros === 5 && groups[5] === 0xffff)) return ipv4Problem(lastTwo);
	// NAT64 (64:ff9b::/96)
	if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return ipv4Problem(lastTwo);

	if (groups[0] >> 8 === 0xff) return MULTICAST;
	if (groups[0] >> 6 === 0xfe80 >> 6) return LINK_LOCAL;
	// Unique local (fc00::/7), and site-local (fec0::/10), which came before it
	if (groups[0] >> 9 === 0xfc00 >> 9 || groups[0] >> 6 === 0xfec0 >> 6) return PRIVATE;

	// Everything else outside 2000::/3 is not assigned to the internet.
	if (groups[0] >> 13 !== 0x2000 >> 13) return RESERVED;

	// 6to4 (2002::/16): the IPv4 address follows the prefix
	if (groups[0] === 0x2002) return ipv4Problem(((groups[1] << 16) | groups[2]) >>> 0);
	if (groups[0] === 0x2001) {
		// Teredo (2001::/32): the server's address, then at the end the client's with every bit turned
		if (groups[1] === 0) return ipv4Problem(((groups[2] << 16) | groups[3]) >>> 0) ?? ipv4Problem(~lastTwo >>> 0);
		// Documentation (2001:db8::/32), and benchmarking (2001:2::/48)
		if (groups[1] === 0xdb8 || (groups[1] === 2 && groups[2] === 0)) return RESERVED;
	}
	// Documentation (3fff::/20)
	if (groups[0] >> 4 === 0x3fff >> 4) return RESERVED;

	return null;
}

/** An IPv4 address in dotted decimal form as a 32-bit number, or null. */
function parseIPv4(text: string): number | null {
	const parts = text.split(".");
	if (parts.length !== 4) return null;

	let address = 0;
	for (const part of parts) {
		if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
		const byte = Number(part);
		if (byte > 255) return null;
		address = address * 256 + byte;
	}
	return address;
}

/** An IPv6 address as its eight groups, or null. A zone (`%eth0`) is left out; the last two groups may be written as an IPv4 address. */
function parseIPv6(text: string): number[] | null {
	let source = text.split("%")[0];

	// An IPv4 address at the end stands for the last two groups.
	const tail: number[] = [];
	if (source.includes(".")) {
		const cut = source.lastIndexOf(":");
		const ipv4 = parseIPv4(source.slice(cut + 1));
		if (cut === -1 || ipv4 === null) return null;
		tail.push(ipv4 >>> 16, ipv4 & 0xffff);
		// Keep the colon of a `::` that ends right before the IPv4 address.
		source = source.slice(0, source[cut - 1] === ":" ? cut + 1 : cut);
	}

	const halves = source.split("::");
	if (halves.length > 2) return null;

	const head = parseGroups(halves[0]);
	const rest = halves.length === 2 ? parseGroups(halves[1]) : [];
	if (head === null || rest === null) return null;

	const stated = head.length + rest.length + tail.length;
	if (halves.length === 1) return stated === 8 ? [...head, ...tail] : null;
	// `::` stands for one group of zeros at least.
	if (stated > 7) return null;
	return [...head, ...new Array<number>(8 - stated).fill(0), ...rest, ...tail];
}

function parseGroups(text: string): number[] | null {
	if (text === "") return [];

	const groups: number[] = [];
	for (const part of text.split(":")) {
		if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
		groups.push(parseInt(part, 16));
	}
	return groups;
}
