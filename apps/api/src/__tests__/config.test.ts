import { describe, it, expect } from "vitest";
import { generateKeyPair, readOpeningKey } from "@tinyflow/credentials/open";
import { allowedPrivateHostsFrom, credentialsKeyFrom, secureCookiesFrom, trustProxyFrom, webhookLimitsFrom } from "../config.js";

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

// Decision F26: the API holds the public key of the pair, and seals with it.
describe("credentialsKeyFrom", () => {
	const pair = generateKeyPair();

	it.each([[undefined], [""], ["  "]])("is no key for %j: the API starts, and its credential routes say that they are not set up", (value) => {
		expect(credentialsKeyFrom({ CREDENTIALS_PUBLIC_KEY: value })).toBeNull();
	});

	it("reads the public key the wizard printed, and knows the pair by the ID the private key has too", () => {
		const key = credentialsKeyFrom({ CREDENTIALS_PUBLIC_KEY: pair.publicKey });

		expect(key?.keyId).toMatch(/^[0-9a-f]{16}$/);
		expect(key?.keyId).toBe(readOpeningKey(pair.privateKey).keyId);
		expect(key?.publicKey.type).toBe("public");
	});

	it("takes the line with white space around it, as a file of variables may hold it", () => {
		expect(credentialsKeyFrom({ CREDENTIALS_PUBLIC_KEY: `  ${pair.publicKey}\n` })?.keyId).toBe(readOpeningKey(pair.privateKey).keyId);
	});

	it("looks at no other variable: the private key is the worker's", () => {
		expect(credentialsKeyFrom({ CREDENTIALS_PRIVATE_KEY: pair.privateKey })).toBeNull();
	});

	it("refuses the private key of the pair, and repeats nothing of it", () => {
		const refusal = (): unknown => {
			try {
				credentialsKeyFrom({ CREDENTIALS_PUBLIC_KEY: pair.privateKey });
			} catch (error) {
				return error;
			}
		};

		const error = refusal();

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toMatch(/^CREDENTIALS_PUBLIC_KEY cannot be read: .*not a public key/);
		expect((error as Error).message).not.toContain(pair.privateKey.slice(0, 24));
		expect((error as Error).message.length).toBeLessThan(300);
	});

	it.each([
		["text that is no key", "not-a-key!", /not base64 on one line/],
		["a key in the PEM form", "-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----", /not base64 on one line/],
		["base64 of something else", Buffer.from("just some text, no key at all").toString("base64"), /not a public key/],
	])("refuses %s instead of starting without a key", (_, value, message) => {
		expect(() => credentialsKeyFrom({ CREDENTIALS_PUBLIC_KEY: value })).toThrow(message);
		expect(() => credentialsKeyFrom({ CREDENTIALS_PUBLIC_KEY: value })).toThrow(/^CREDENTIALS_PUBLIC_KEY cannot be read: /);
	});
});

describe("webhookLimitsFrom", () => {
	it("leaves both limits at the defaults of decision F33 when nothing is set: 60 runs a minute, 100 unfinished", () => {
		expect(webhookLimitsFrom({})).toEqual({ runsPerMinute: 60, maxUnfinishedRuns: 100 });
		expect(webhookLimitsFrom({ WEBHOOK_RUNS_PER_MINUTE: "", WEBHOOK_MAX_UNFINISHED_RUNS: " " })).toEqual({ runsPerMinute: 60, maxUnfinishedRuns: 100 });
	});

	it("reads each as a whole number, 1 or more", () => {
		expect(webhookLimitsFrom({ WEBHOOK_RUNS_PER_MINUTE: "1", WEBHOOK_MAX_UNFINISHED_RUNS: " 250 " })).toEqual({ runsPerMinute: 1, maxUnfinishedRuns: 250 });
	});

	it.each(["0", "-1", "1.5", "sixty", "1e2"])("refuses %j for either, naming the variable", (value) => {
		expect(() => webhookLimitsFrom({ WEBHOOK_RUNS_PER_MINUTE: value })).toThrow(/^WEBHOOK_RUNS_PER_MINUTE must be a whole number, 1 or more/);
		expect(() => webhookLimitsFrom({ WEBHOOK_MAX_UNFINISHED_RUNS: value })).toThrow(/^WEBHOOK_MAX_UNFINISHED_RUNS must be a whole number, 1 or more/);
	});
});
