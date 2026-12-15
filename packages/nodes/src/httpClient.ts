/**
 * How the HTTP Request node connects (decisions F23, F25, F48).
 *
 * A name is resolved here, inside the client's own connection, and every
 * address it resolves to is checked before one of them is connected to. A
 * check before the request would resolve the name a second time, and a name
 * server could answer a public address to the check and a private one to the
 * connection.
 *
 * The client does not call this for a host that is written as an address:
 * such a URL is checked where it is read (see `urlProblem` in httpAddress.ts).
 */
import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";
import { Agent } from "undici";
import { addressProblem } from "./httpAddress.js";

export interface ResolvedAddress {
	address: string;
	/** 4 or 6 */
	family: number;
}

/** Resolves a name to all of its addresses. The tests hand in one that asks no name server. */
export type ResolveName = (hostname: string) => Promise<ResolvedAddress[]>;

/** A name resolved to an address that is not called. The message names the host and the kind of address, never the address. */
export class AddressRefusedError extends Error {
	readonly hostname: string;

	constructor(hostname: string, problem: string) {
		super(`${hostname} resolves to ${problem}`);
		this.name = "AddressRefusedError";
		this.hostname = hostname;
	}
}

/** Asks the resolver of the operating system, as every other connection of the process does. */
export const resolveWithDns: ResolveName = async (hostname) => dnsLookup(hostname, { all: true });

/**
 * A lookup for `net.connect` that resolves with `resolve`.
 *
 * Checked: a name is refused when any one of its addresses is refused,
 * whatever the order and whichever family the caller asks for. An attacker's
 * name server could otherwise answer a public address beside a private one
 * and wait for the connection that takes the second.
 *
 * Unchecked: for a host and port that the installation has stated as an
 * exception (decision F7).
 */
export function createLookup(resolve: ResolveName, options: { checked: boolean }): LookupFunction {
	return (hostname, lookupOptions, callback) => {
		const fail = callback as (error: Error) => void;

		resolve(hostname).then((addresses) => {
			if (options.checked) {
				for (const { address } of addresses) {
					const problem = addressProblem(address);
					if (problem !== null) {
						fail(new AddressRefusedError(hostname, problem));
						return;
					}
				}
			}

			const family = lookupOptions.family === 4 || lookupOptions.family === 6 ? lookupOptions.family : undefined;
			const wanted = family === undefined ? addresses : addresses.filter((address) => address.family === family);
			if (wanted.length === 0) {
				fail(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND", hostname }));
				return;
			}

			if (lookupOptions.all) {
				callback(
					null,
					wanted.map(({ address, family }) => ({ address, family })),
				);
			} else {
				callback(null, wanted[0].address, wanted[0].family);
			}
		}, fail);
	};
}

export interface HttpAgents {
	/** Connects to public addresses only. */
	checked: Agent;
	/** Connects wherever the name resolves to: for the exceptions. */
	unchecked: Agent;
}

/**
 * The two connection pools of a node. Neither reads the proxy variables of
 * the environment, and both verify the certificate of an https server
 * (decision F52).
 */
export function createAgents(resolve: ResolveName = resolveWithDns): HttpAgents {
	return {
		checked: new Agent({ connect: { lookup: createLookup(resolve, { checked: true }) } }),
		unchecked: new Agent({ connect: { lookup: createLookup(resolve, { checked: false }) } }),
	};
}
