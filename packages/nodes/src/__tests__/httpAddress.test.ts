import { describe, it, expect } from "vitest";
import { addressProblem, hostAndPort, literalAddress, parseAllowedPrivateHosts, urlProblem } from "../httpAddress.js";

describe("addressProblem (decisions F25, F48)", () => {
	it.each([
		// Unspecified, and the rest of 0.0.0.0/8
		["0.0.0.0", "unspecified"],
		["0.1.2.3", "reserved"],
		// Private
		["10.0.0.1", "private"],
		["10.255.255.255", "private"],
		["172.16.0.1", "private"],
		["172.31.255.255", "private"],
		["192.168.0.1", "private"],
		["192.168.255.255", "private"],
		// Shared address space of a carrier
		["100.64.0.1", "private"],
		["100.127.255.255", "private"],
		// Loopback
		["127.0.0.1", "loopback"],
		["127.255.255.254", "loopback"],
		// Link-local, with the metadata address of a cloud
		["169.254.0.1", "link-local"],
		["169.254.169.254", "link-local"],
		// Protocol assignments, documentation, benchmarking
		["192.0.0.1", "reserved"],
		["192.0.2.1", "reserved"],
		["198.51.100.7", "reserved"],
		["203.0.113.9", "reserved"],
		["198.18.0.1", "reserved"],
		["198.19.255.255", "reserved"],
		// Multicast, reserved, broadcast
		["224.0.0.1", "multicast"],
		["239.255.255.255", "multicast"],
		["240.0.0.1", "reserved"],
		["255.255.255.255", "broadcast"],
	])("refuses the IPv4 address %s as %s", (address, word) => {
		expect(addressProblem(address)).toContain(word);
	});

	it.each([
		"1.1.1.1",
		"8.8.8.8",
		"9.255.255.255",
		"11.0.0.0",
		"100.63.255.255",
		"100.128.0.0",
		"126.255.255.255",
		"128.0.0.1",
		"169.253.255.255",
		"169.255.0.0",
		"172.15.255.255",
		"172.32.0.0",
		"192.0.1.1",
		"192.0.3.1",
		"192.167.255.255",
		"192.169.0.0",
		"198.17.255.255",
		"198.20.0.0",
		"198.51.99.1",
		"198.51.101.1",
		"203.0.112.1",
		"203.0.114.1",
		"223.255.255.255",
	])("lets the IPv4 address %s through", (address) => {
		expect(addressProblem(address)).toBeNull();
	});

	it.each([
		["::", "unspecified"],
		["::1", "loopback"],
		["0:0:0:0:0:0:0:1", "loopback"],
		["fc00::1", "private"],
		["fdff:ffff::1", "private"],
		["fe80::1", "link-local"],
		["FE80::1", "link-local"],
		["febf::1", "link-local"],
		["fe80::1%eth0", "link-local"],
		["fec0::1", "private"],
		["ff02::1", "multicast"],
		["2001:db8::1", "reserved"],
		["3fff::1", "reserved"],
		["2001:2::1", "reserved"],
		["100::1", "reserved"],
		["64:ff9b:1::1", "reserved"],
		// Outside 2000::/3, where the addresses of the internet are
		["4000::1", "reserved"],
		["1::1", "reserved"],
	])("refuses the IPv6 address %s as %s", (address, word) => {
		expect(addressProblem(address)).toContain(word);
	});

	it.each([
		// IPv4-mapped
		["::ffff:127.0.0.1", "loopback"],
		["::ffff:7f00:1", "loopback"],
		["::ffff:10.0.0.1", "private"],
		["::ffff:169.254.169.254", "link-local"],
		["0:0:0:0:0:ffff:c0a8:101", "private"],
		// IPv4-compatible
		["::127.0.0.1", "loopback"],
		["::a00:1", "private"],
		// NAT64
		["64:ff9b::7f00:1", "loopback"],
		["64:ff9b::10.0.0.1", "private"],
		// 6to4
		["2002:7f00:1::1", "loopback"],
		["2002:a00:1::", "private"],
		["2002:c0a8:101::1", "private"],
		// Teredo: the server's address, and the client's with every bit turned
		["2001:0:7f00:1::f7f7:f7f7", "loopback"],
		["2001:0:808:808:8000:63bf:f5ff:fffe", "private"],
	])("refuses %s, an IPv6 form that carries an IPv4 address that is %s", (address, word) => {
		expect(addressProblem(address)).toContain(word);
	});

	it.each([
		"2606:4700:4700::1111",
		"2001:4860:4860::8888",
		"2a00:1450:4001:81b::200e",
		"::ffff:8.8.8.8",
		"::ffff:808:808",
		"64:ff9b::808:808",
		"2002:808:808::1",
		"2001:0:808:808::f7f7:f7f7",
	])("lets the IPv6 address %s through", (address) => {
		expect(addressProblem(address)).toBeNull();
	});

	it.each(["", "example.com", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1.2.3.-4", "01.2.3.4", "::g", ":::", "1::2::3", "12345::", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "::ffff:1.2.3"])(
		"refuses %j, which is not an address",
		(address) => {
			expect(addressProblem(address)).toBe("not an IP address");
		},
	);
});

describe("literalAddress", () => {
	it("answers the address when the host of a URL is one, as the URL writes it", () => {
		expect(literalAddress(new URL("http://10.0.0.5/").hostname)).toBe("10.0.0.5");
		expect(literalAddress(new URL("http://[::1]:8080/").hostname)).toBe("::1");
		expect(literalAddress(new URL("http://[::ffff:10.0.0.1]/").hostname)).toBe("::ffff:a00:1");
	});

	it("reads the forms of an IPv4 address that a URL accepts", () => {
		for (const host of ["2130706433", "0x7f.1", "127.1", "0177.0.0.1", "0x7f000001"]) {
			expect(literalAddress(new URL(`http://${host}/`).hostname)).toBe("127.0.0.1");
		}
	});

	it("answers null for a name", () => {
		expect(literalAddress("example.com")).toBeNull();
		expect(literalAddress("localhost")).toBeNull();
		expect(literalAddress("10.example.com")).toBeNull();
	});
});

describe("hostAndPort", () => {
	it("answers the host and the port of a URL, with the port of the scheme when the URL names none", () => {
		expect(hostAndPort(new URL("http://localhost:8080/path"))).toBe("localhost:8080");
		expect(hostAndPort(new URL("https://Example.com/"))).toBe("example.com:443");
		expect(hostAndPort(new URL("http://example.com"))).toBe("example.com:80");
		expect(hostAndPort(new URL("http://example.com:80"))).toBe("example.com:80");
		expect(hostAndPort(new URL("https://10.0.0.5:8443"))).toBe("10.0.0.5:8443");
		expect(hostAndPort(new URL("http://[::1]:3000/"))).toBe("[::1]:3000");
	});
});

describe("parseAllowedPrivateHosts (decision F7)", () => {
	it("answers no exception when the variable is not set or empty", () => {
		expect(parseAllowedPrivateHosts(undefined)).toEqual([]);
		expect(parseAllowedPrivateHosts("")).toEqual([]);
		expect(parseAllowedPrivateHosts("  ")).toEqual([]);
	});

	it("reads a list of host:port pairs", () => {
		expect(parseAllowedPrivateHosts("localhost:8080,10.0.0.5:443")).toEqual(["localhost:8080", "10.0.0.5:443"]);
		expect(parseAllowedPrivateHosts(" localhost:8080 , 10.0.0.5:443, ")).toEqual(["localhost:8080", "10.0.0.5:443"]);
	});

	it("writes each pair the way a URL writes its host", () => {
		expect(parseAllowedPrivateHosts("LocalHost:8080")).toEqual(["localhost:8080"]);
		expect(parseAllowedPrivateHosts("[::1]:3000")).toEqual(["[::1]:3000"]);
		expect(parseAllowedPrivateHosts("[0:0:0:0:0:0:0:1]:3000")).toEqual(["[::1]:3000"]);
		expect(parseAllowedPrivateHosts("127.1:80")).toEqual(["127.0.0.1:80"]);
		expect(parseAllowedPrivateHosts("billing.internal:080")).toEqual(["billing.internal:80"]);
	});

	it("keeps a pair once", () => {
		expect(parseAllowedPrivateHosts("localhost:8080,LOCALHOST:8080")).toEqual(["localhost:8080"]);
	});

	it.each([
		"localhost",
		"localhost:",
		"localhost:0",
		"localhost:65536",
		"localhost:abc",
		"http://localhost:80",
		"localhost:80/path",
		"user@localhost:80",
		"::1:80",
		"[::1]",
		"*.internal:80",
		"host:80:90",
		"ho st:80",
		":80",
	])("refuses the entry %j and names it", (entry) => {
		expect(() => parseAllowedPrivateHosts(`localhost:8080,${entry}`)).toThrow("HTTP_ALLOWED_PRIVATE_HOSTS");
		expect(() => parseAllowedPrivateHosts(`localhost:8080,${entry}`)).toThrow(JSON.stringify(entry));
	});
});

describe("urlProblem", () => {
	const none = new Set<string>();

	it("has nothing against an http or https URL of a name or a public address", () => {
		expect(urlProblem(new URL("https://api.example.com/v1/orders?id=7"), none)).toBeNull();
		expect(urlProblem(new URL("http://example.com:8080/"), none)).toBeNull();
		expect(urlProblem(new URL("https://8.8.8.8/"), none)).toBeNull();
		expect(urlProblem(new URL("https://[2606:4700:4700::1111]/"), none)).toBeNull();
	});

	it.each(["ftp://example.com/file", "file:///etc/passwd", "ws://example.com/", "data:text/plain,hello", "javascript:alert(1)"])("refuses %s: http and https only", (url) => {
		expect(urlProblem(new URL(url), none)).toEqual({ kind: "scheme", message: expect.stringContaining("http and https") });
	});

	it("refuses a URL that carries a user name or a password, and does not repeat them", () => {
		for (const url of ["https://ada:s3cr3t@example.com/", "https://ada@example.com/", "https://:s3cr3t@example.com/"]) {
			const problem = urlProblem(new URL(url), none);
			expect(problem?.kind).toBe("credentials");
			expect(problem?.message).not.toContain("s3cr3t");
			expect(problem?.message).not.toContain("ada");
		}
	});

	it.each([
		["http://127.0.0.1/", "127.0.0.1"],
		["http://127.0.0.1:8080/", "127.0.0.1"],
		["http://10.0.0.5/admin", "10.0.0.5"],
		["http://169.254.169.254/latest/meta-data/", "169.254.169.254"],
		["http://[::1]/", "::1"],
		["http://[fe80::1]/", "fe80::1"],
		["http://[::ffff:10.0.0.1]/", "::ffff:a00:1"],
		["http://2130706433/", "127.0.0.1"],
		["http://0x7f.1/", "127.0.0.1"],
		["http://0/", "0.0.0.0"],
	])("refuses %s and names the address", (url, address) => {
		expect(urlProblem(new URL(url), none)).toEqual({ kind: "address", message: expect.stringContaining(address) });
	});

	it.each(["http://localhost/", "http://localhost:3000/", "http://LOCALHOST/", "http://api.localhost/", "http://localhost./"])(
		"refuses %s: the name localhost is the machine itself",
		(url) => {
			expect(urlProblem(new URL(url), none)).toEqual({ kind: "address", message: expect.stringContaining("localhost") });
		},
	);

	it("lets a host and port through that is an exception, and only that port", () => {
		const allowed = new Set(["127.0.0.1:8080", "localhost:3000", "[::1]:3000", "10.0.0.5:443"]);

		expect(urlProblem(new URL("http://127.0.0.1:8080/"), allowed)).toBeNull();
		expect(urlProblem(new URL("http://localhost:3000/"), allowed)).toBeNull();
		expect(urlProblem(new URL("http://[::1]:3000/"), allowed)).toBeNull();
		expect(urlProblem(new URL("https://10.0.0.5/"), allowed)).toBeNull();

		expect(urlProblem(new URL("http://127.0.0.1:8081/"), allowed)?.kind).toBe("address");
		expect(urlProblem(new URL("http://127.0.0.1/"), allowed)?.kind).toBe("address");
		expect(urlProblem(new URL("http://10.0.0.5/"), allowed)?.kind).toBe("address");
		expect(urlProblem(new URL("http://10.0.0.6:443/"), allowed)?.kind).toBe("address");
	});

	it("does not let an exception open another scheme or a URL with a password", () => {
		const allowed = new Set(["localhost:21", "localhost:3000"]);

		expect(urlProblem(new URL("ftp://localhost:21/"), allowed)?.kind).toBe("scheme");
		expect(urlProblem(new URL("http://ada:pw@localhost:3000/"), allowed)?.kind).toBe("credentials");
	});
});
