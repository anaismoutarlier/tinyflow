import { describe, it, expect } from "vitest";
import { AddressRefusedError, createLookup, type ResolvedAddress } from "../httpClient.js";

const NAMES: Record<string, ResolvedAddress[]> = {
	"public.test": [{ address: "93.184.216.34", family: 4 }],
	"both.test": [
		{ address: "2606:4700:4700::1111", family: 6 },
		{ address: "93.184.216.34", family: 4 },
	],
	"private.test": [{ address: "10.0.0.5", family: 4 }],
	"loopback.test": [{ address: "127.0.0.1", family: 4 }],
	"metadata.test": [{ address: "169.254.169.254", family: 4 }],
	"loopback6.test": [{ address: "::1", family: 6 }],
	"local6.test": [{ address: "fd12:3456:789a::1", family: 6 }],
	"mapped.test": [{ address: "::ffff:127.0.0.1", family: 6 }],
	// A public address first and a private one second: the answer of a name server that an attacker runs.
	"mixed.test": [
		{ address: "93.184.216.34", family: 4 },
		{ address: "10.0.0.5", family: 4 },
	],
	"empty.test": [],
};

const resolve = async (hostname: string): Promise<ResolvedAddress[]> => {
	const addresses = NAMES[hostname];
	if (addresses === undefined) {
		throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
	}
	return addresses;
};

type Answer = { error: Error | null; address?: unknown; family?: number };

// Calls a lookup the way `net.connect` does and answers what the callback got.
function ask(lookup: ReturnType<typeof createLookup>, hostname: string, options: { all?: boolean; family?: number } = { all: true }): Promise<Answer> {
	return new Promise((done) => {
		lookup(hostname, options, (error, address, family) => done({ error, address, family }));
	});
}

describe("createLookup, checked (decisions F25, F48)", () => {
	const lookup = createLookup(resolve, { checked: true });

	it("answers every address of a name when all of them are public", async () => {
		expect(await ask(lookup, "public.test")).toEqual({ error: null, address: [{ address: "93.184.216.34", family: 4 }], family: undefined });
		expect((await ask(lookup, "both.test")).address).toEqual(NAMES["both.test"]);
	});

	it("answers the first address when the caller asks for one", async () => {
		expect(await ask(lookup, "both.test", {})).toEqual({ error: null, address: "2606:4700:4700::1111", family: 6 });
		expect(await ask(lookup, "both.test", { all: false })).toEqual({ error: null, address: "2606:4700:4700::1111", family: 6 });
	});

	it("answers the first address of the family the caller asks for", async () => {
		expect(await ask(lookup, "both.test", { family: 4 })).toEqual({ error: null, address: "93.184.216.34", family: 4 });
		expect((await ask(lookup, "both.test", { family: 4, all: true })).address).toEqual([{ address: "93.184.216.34", family: 4 }]);
	});

	it.each([
		["private.test", "private"],
		["loopback.test", "loopback"],
		["metadata.test", "link-local"],
		["loopback6.test", "loopback"],
		["local6.test", "private"],
		["mapped.test", "loopback"],
	])("refuses %s, which resolves to an address that is %s", async (hostname, word) => {
		const { error, address } = await ask(lookup, hostname);

		expect(error).toBeInstanceOf(AddressRefusedError);
		expect(error?.message).toContain(hostname);
		expect(error?.message).toContain(word);
		expect(address).toBeUndefined();
	});

	it("refuses a name when any one of its addresses is refused, whatever their order", async () => {
		const { error } = await ask(lookup, "mixed.test");

		expect(error).toBeInstanceOf(AddressRefusedError);
		expect(error?.message).toContain("mixed.test");
	});

	it("refuses a name by all of its addresses even when the caller asks for one family", async () => {
		NAMES["mixed6.test"] = [
			{ address: "93.184.216.34", family: 4 },
			{ address: "::1", family: 6 },
		];

		expect((await ask(lookup, "mixed6.test", { family: 4 })).error).toBeInstanceOf(AddressRefusedError);
	});

	it("does not name the address in the refusal", async () => {
		const { error } = await ask(lookup, "private.test");

		expect(error?.message).not.toContain("10.0.0.5");
	});

	it("passes on the failure of the resolver", async () => {
		const { error } = await ask(lookup, "missing.test");

		expect(error).not.toBeInstanceOf(AddressRefusedError);
		expect((error as NodeJS.ErrnoException).code).toBe("ENOTFOUND");
	});

	it("answers ENOTFOUND for a name without an address", async () => {
		expect(((await ask(lookup, "empty.test")).error as NodeJS.ErrnoException).code).toBe("ENOTFOUND");
		expect(((await ask(lookup, "both.test", { family: 6, all: true })).error as NodeJS.ErrnoException | null)?.code).toBeUndefined();
		expect(((await ask(lookup, "public.test", { family: 6 })).error as NodeJS.ErrnoException).code).toBe("ENOTFOUND");
	});
});

describe("createLookup, unchecked (an exception of decision F7)", () => {
	const lookup = createLookup(resolve, { checked: false });

	it("answers the addresses of a name whatever they are", async () => {
		expect((await ask(lookup, "private.test")).address).toEqual([{ address: "10.0.0.5", family: 4 }]);
		expect(await ask(lookup, "loopback.test", {})).toEqual({ error: null, address: "127.0.0.1", family: 4 });
	});

	it("passes on the failure of the resolver", async () => {
		expect(((await ask(lookup, "missing.test")).error as NodeJS.ErrnoException).code).toBe("ENOTFOUND");
	});
});
