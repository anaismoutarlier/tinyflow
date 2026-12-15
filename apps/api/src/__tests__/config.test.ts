import { describe, it, expect } from "vitest";
import { allowedPrivateHostsFrom, secureCookiesFrom, trustProxyFrom } from "../config.js";

describe("secureCookiesFrom", () => {
	it("marks the session cookie Secure unless told otherwise", () => {
		expect(secureCookiesFrom({})).toBe(true);
		expect(secureCookiesFrom({ COOKIE_SECURE: "" })).toBe(true);
		expect(secureCookiesFrom({ COOKIE_SECURE: "true" })).toBe(true);
	});

	it("leaves Secure off only for COOKIE_SECURE=false", () => {
		expect(secureCookiesFrom({ COOKIE_SECURE: "false" })).toBe(false);
	});

	it("no longer looks at NODE_ENV", () => {
		expect(secureCookiesFrom({ NODE_ENV: "development" })).toBe(true);
		expect(secureCookiesFrom({ NODE_ENV: "production", COOKIE_SECURE: "false" })).toBe(false);
	});

	it.each(["0", "no", "off", "False", "FALSE", " false", "1", "yes"])("refuses %j instead of guessing which way it was meant", (value) => {
		expect(() => secureCookiesFrom({ COOKIE_SECURE: value })).toThrow(/COOKIE_SECURE must be "true" or "false"/);
	});
});

describe("trustProxyFrom", () => {
	it.each([[undefined], [""], ["  "], ["false"], ["0"]])("trusts no proxy for %j: the address of a client is the one that connected", (value) => {
		expect(trustProxyFrom({ TRUST_PROXY: value })).toBe(false);
	});

	it("reads a whole number as the number of proxies in front of the API", () => {
		expect(trustProxyFrom({ TRUST_PROXY: "1" })).toBe(1);
		expect(trustProxyFrom({ TRUST_PROXY: " 2 " })).toBe(2);
	});

	it("reads anything else as the list of proxies, by address, subnet, or name", () => {
		expect(trustProxyFrom({ TRUST_PROXY: "10.0.0.5" })).toEqual(["10.0.0.5"]);
		expect(trustProxyFrom({ TRUST_PROXY: "loopback, 10.0.0.0/8 ,fd00::/8" })).toEqual(["loopback", "10.0.0.0/8", "fd00::/8"]);
		expect(trustProxyFrom({ TRUST_PROXY: "loopback,,uniquelocal," })).toEqual(["loopback", "uniquelocal"]);
	});

	it.each(["true", "TRUE", "True"])("refuses %j: trusting every hop lets a client name its own address", (value) => {
		expect(() => trustProxyFrom({ TRUST_PROXY: value })).toThrow(/TRUST_PROXY=true is not supported/);
	});

	it.each(["-1", "1.5", "+1", "1e3"])("refuses the number %j", (value) => {
		expect(() => trustProxyFrom({ TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
	});
});

describe("allowedPrivateHostsFrom", () => {
	it.each([[undefined], [""], ["  "]])("is no exception for %j: a private address written into a workflow is refused at publish (decision F47)", (value) => {
		expect(allowedPrivateHostsFrom({ HTTP_ALLOWED_PRIVATE_HOSTS: value })).toEqual([]);
	});

	it("reads the same list as the worker: pairs of a host and a port, separated by commas", () => {
		expect(allowedPrivateHostsFrom({ HTTP_ALLOWED_PRIVATE_HOSTS: " localhost:8080 , 10.0.0.5:443,[::1]:3000 " })).toEqual(["localhost:8080", "10.0.0.5:443", "[::1]:3000"]);
	});

	it.each(["localhost", "localhost:0", "http://localhost:8080", "*:8080"])("refuses %j instead of guessing what was meant", (value) => {
		expect(() => allowedPrivateHostsFrom({ HTTP_ALLOWED_PRIVATE_HOSTS: value })).toThrow(/HTTP_ALLOWED_PRIVATE_HOSTS must be a list of host:port pairs/);
	});
});
