import { describe, it, expect } from "vitest";
import { isAllowedDestination, normalizeAllowedHosts, parseHostEntry } from "../hosts.js";

/** The entry as it is stored, or the problem with it. */
const read = (text: string): string => {
	const parsed = parseHostEntry(text);
	return parsed.ok ? parsed.host.entry : `refused: ${parsed.problem}`;
};

describe("parseHostEntry", () => {
	// Decision F13: a name alone means port 443, and a port is part of the entry.
	it.each([
		["a name", "api.example.com", "api.example.com", "api.example.com", 443],
		["a name with a port", "api.example.com:8443", "api.example.com:8443", "api.example.com", 8443],
		["a name with the port of https, which is not kept", "api.example.com:443", "api.example.com", "api.example.com", 443],
		["capital letters, which are lowered", "API.Example.COM:8443", "api.example.com:8443", "api.example.com", 8443],
		["a port with a zero in front", "api.example.com:08443", "api.example.com:8443", "api.example.com", 8443],
		["a name of one label", "localhost:8443", "localhost:8443", "localhost", 8443],
		["an underscore and a hyphen", "my_service.int-ernal", "my_service.int-ernal", "my_service.int-ernal", 443],
		["the highest port", "api.example.com:65535", "api.example.com:65535", "api.example.com", 65535],
		["an IPv4 address", "203.0.113.7", "203.0.113.7", "203.0.113.7", 443],
		["an IPv6 address in brackets", "[2001:db8::1]", "[2001:db8::1]", "[2001:db8::1]", 443],
		["an IPv6 address with a port", "[2001:DB8::1]:8443", "[2001:db8::1]:8443", "[2001:db8::1]", 8443],
		["a name outside ASCII, stored the way a request names it", "bücher.example", "xn--bcher-kva.example", "xn--bcher-kva.example", 443],
		["a name of 253 characters", `${"a".repeat(61)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}`, `${"a".repeat(61)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}`, null, 443],
	])("reads %s", (_label, text, entry, hostname, port) => {
		const parsed = parseHostEntry(text);

		expect(parsed).toMatchObject({ ok: true, host: { entry, port } });
		if (hostname !== null && parsed.ok) expect(parsed.host.hostname).toBe(hostname);
	});

	// Decision C4: exact names. No pattern, and no scheme: https is the only one.
	it.each([
		["an empty entry", "", /empty/],
		["a space in front", " api.example.com", /space/],
		["a space at the end", "api.example.com ", /space/],
		["a space inside", "api example.com", /space/],
		["a line break", "api.example.com\n", /space/],
		["https://", "https://api.example.com", /scheme/],
		["http://", "http://api.example.com", /scheme/],
		["another scheme", "ftp://files.example.com", /scheme/],
		["a path", "api.example.com/v1", /path/],
		["a slash at the end", "api.example.com/", /path/],
		["a backslash", "api.example.com\\v1", /path/],
		["a query", "api.example.com?key=1", /query/],
		["a fragment", "api.example.com#top", /query/],
		["a user", "user@api.example.com", /user/],
		["a user and a password", "user:password@api.example.com", /user/],
		["a pattern for every subdomain", "*.example.com", /pattern/],
		["a pattern in the middle", "api.*.com", /pattern/],
		["a star alone", "*", /pattern/],
		["a percent sign", "%61pi.example.com", /host name/],
		["a colon and no port", "api.example.com:", /port/],
		["a port and no name", ":8443", /host name/],
		["port 0", "api.example.com:0", /port/],
		["port 65536", "api.example.com:65536", /port/],
		["a port that is a word", "api.example.com:https", /port/],
		["a port with a letter in it", "api.example.com:84a3", /port/],
		["a negative port", "api.example.com:-1", /port/],
		["two ports", "api.example.com:80:8443", /host name/],
		["an empty label", "api..example.com", /host name/],
		["a dot in front", ".example.com", /host name/],
		["a dot at the end", "example.com.", /host name/],
		["two hosts in one entry", "a.example.com,b.example.com", /host name/],
		["an IPv6 address without brackets", "2001:db8::1", /host name/],
		["brackets that do not close", "[2001:db8::1", /host name/],
		["an IPv4 address with a part out of range", "999.1.1.1", /host name/],
		["a name of 254 characters", `${"a".repeat(62)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}`, /253/],
	])("refuses %s", (_label, text, problem) => {
		const parsed = parseHostEntry(text);

		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.problem).toMatch(problem);
	});

	// A request names its host in one spelling. An entry in another would be stored and never match.
	it.each([
		["a number", "1", "0.0.0.1"],
		["an IPv4 address in three parts", "1.2.3", "1.2.0.3"],
		["an IPv4 address in hexadecimal", "0x7f.1", "127.0.0.1"],
		["an IPv6 address written out", "[2001:db8:0:0:0:0:0:1]", "[2001:db8::1]"],
	])("refuses %s, and says how a request spells it", (_label, text, spelling) => {
		expect(read(text)).toBe(`refused: Host is read as ${spelling}: write it that way`);
	});

	it("says that the scheme is left out, and why", () => {
		expect(read("https://api.example.com")).toBe("refused: Host must be written without a scheme, as in api.example.com: the secret is sent over https only");
	});

	it("says that every host is named", () => {
		expect(read("*.example.com")).toBe("refused: Host must be an exact name: a pattern such as *.example.com is not supported, name each host");
	});
});

describe("normalizeAllowedHosts", () => {
	it("gives the entries as they are stored, in the order they were given", () => {
		expect(normalizeAllowedHosts(["Files.Example.com:8443", "api.example.com:443", "bücher.example"])).toEqual({
			ok: true,
			hosts: ["files.example.com:8443", "api.example.com", "xn--bcher-kva.example"],
		});
	});

	it("keeps one of two entries that name the same host and port", () => {
		expect(normalizeAllowedHosts(["api.example.com", "API.example.com:443", "api.example.com:8443", "api.example.com"])).toEqual({
			ok: true,
			hosts: ["api.example.com", "api.example.com:8443"],
		});
	});

	it("names every entry it refuses by its place in the list", () => {
		const result = normalizeAllowedHosts(["api.example.com", "https://api.example.com", "*.example.com"]);

		expect(result).toEqual({
			ok: false,
			problems: [
				{ index: 1, problem: expect.stringMatching(/scheme/) },
				{ index: 2, problem: expect.stringMatching(/pattern/) },
			],
		});
	});

	it("has nothing to store for an empty list", () => {
		expect(normalizeAllowedHosts([])).toEqual({ ok: true, hosts: [] });
	});
});

describe("isAllowedDestination", () => {
	const hosts = ["api.example.com", "files.example.com:8443", "[2001:db8::1]", "xn--bcher-kva.example"];
	const allowed = (url: string, among: readonly string[] = hosts) => isAllowedDestination(new URL(url), among);

	it.each([
		"https://api.example.com/v1/charges?limit=3#top",
		"https://api.example.com:443/",
		"https://API.Example.COM/",
		"https://files.example.com:8443/hook",
		"https://[2001:db8::1]/",
		"https://[2001:DB8:0:0:0:0:0:1]:443/",
		"https://bücher.example/",
	])("accepts %s", (url) => {
		expect(allowed(url)).toBe(true);
	});

	it.each([
		["http", "http://api.example.com/"],
		["http on the port of https", "http://api.example.com:443/"],
		["another scheme", "wss://api.example.com/"],
		["another port", "https://api.example.com:8443/"],
		["the port of https for a host named with another", "https://files.example.com/"],
		["another host", "https://example.com/"],
		["a host below it", "https://v2.api.example.com/"],
		["a host that ends like it", "https://evilapi.example.com/"],
		["a host that begins like it", "https://api.example.com.evil.test/"],
		["the name with a dot at its end", "https://api.example.com./"],
		["the host as the user of another", "https://api.example.com@evil.test/"],
		["another address", "https://[2001:db8::2]/"],
	])("refuses %s", (_what, url) => {
		expect(allowed(url)).toBe(false);
	});

	it("accepts every entry that normalizeAllowedHosts stores", () => {
		const stored = normalizeAllowedHosts(["Files.Example.com:8443", "api.example.com:443", "bücher.example", "[2001:DB8::1]:9000", "192.0.2.7"]);

		expect(stored.ok && stored.hosts.every((entry) => allowed(`https://${entry}/`, stored.hosts))).toBe(true);
	});

	it("accepts no destination for a credential without hosts", () => {
		expect(allowed("https://api.example.com/", [])).toBe(false);
	});
});
