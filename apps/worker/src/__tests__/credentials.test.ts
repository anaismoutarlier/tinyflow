import { describe, it, expect } from "vitest";
import { readSealingKey, seal } from "@tinyflow/credentials";
import { generateKeyPair, readOpeningKey, type OpeningKey } from "@tinyflow/credentials/open";
import type { RunCredential } from "@tinyflow/database";
import { REDACTED } from "@tinyflow/engine";
import { TinyFlowError, type NodeLogRecord, type NodeResult } from "@tinyflow/schemas";
import { createStepCredentials, scrubError, scrubRecord, scrubResult, scrubText, scrubValue, type CredentialSource } from "../credentials.js";

// The worker's side of a credential (decisions C4, C5, C8, F26, F30): the
// resolver a node asks for a secret, and the scrubbing of what a step stores.

const SECRET = "sk_live_51Hq8dK2eZvKYlo2C";
const OTHER_SECRET = "whsec_Zm9vYmFyYmF6cXV4";
const RUN = "00000000-0000-4000-8000-000000000900";
const ROW_ID = "00000000-0000-4000-8000-000000000700";
const OWNER = "00000000-0000-4000-8000-000000000001";

interface Keys {
	opening: OpeningKey;
	sealing: ReturnType<typeof readSealingKey>;
}

function makeKeys(): Keys {
	const pair = generateKeyPair();
	return { opening: readOpeningKey(pair.privateKey), sealing: readSealingKey(pair.publicKey) };
}

const keys = makeKeys();
const otherKeys = makeKeys();

/** A row as the function of migration 013 answers it, sealed for `name`, these hosts, and this secret, with any column changed afterwards. */
function row(name: string, allowedHosts: string[], secret = SECRET, sealWith = keys, changed: Partial<RunCredential> = {}): RunCredential {
	const identity = { id: ROW_ID, ownerId: OWNER, name, kind: "apiKey" as const, allowedHosts };
	const sealed = seal(sealWith.sealing, identity, { apiKey: secret });
	return { ...identity, keyId: sealed.keyId, encryptedSecret: sealed.encryptedSecret, ...changed };
}

/** A store that knows these rows, by name, and records what it was asked. */
function source(rows: RunCredential[], fail?: Error): CredentialSource & { asked: Array<{ runId: string; name: string }> } {
	const asked: Array<{ runId: string; name: string }> = [];
	return {
		asked,
		async credentialForRun(runId, name) {
			asked.push({ runId, name });
			if (fail) throw fail;
			return rows.find((candidate) => candidate.name === name) ?? null;
		},
	};
}

const to = (url: string) => new URL(url);

async function failure(promise: Promise<unknown>): Promise<TinyFlowError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof TinyFlowError) return error;
		throw error;
	}
	throw new Error("Expected the resolver to refuse");
}

describe("createStepCredentials — the resolver", () => {
	it("answers the secret of a credential of the run's owner for one of its hosts, and remembers it for the scrubbing", async () => {
		const store = source([row("stripe_live", ["api.stripe.com", "files.stripe.com:8443"])]);
		const credentials = createStepCredentials(store, keys.opening, RUN);

		expect(credentials.secrets()).toEqual([]);
		expect(await credentials.resolver.resolve("stripe_live", to("https://api.stripe.com/v1/charges"))).toBe(SECRET);
		expect(await credentials.resolver.resolve("stripe_live", to("https://files.stripe.com:8443/upload"))).toBe(SECRET);

		expect(credentials.secrets()).toEqual([SECRET]);
		expect(store.asked).toEqual([{ runId: RUN, name: "stripe_live" }]);
	});

	it("asks the store once for a name, and checks the host of every request all the same", async () => {
		const store = source([row("stripe_live", ["api.stripe.com"])]);
		const credentials = createStepCredentials(store, keys.opening, RUN);

		await credentials.resolver.resolve("stripe_live", to("https://api.stripe.com/first"));
		const error = await failure(credentials.resolver.resolve("stripe_live", to("https://api.example.com/redirected")));

		expect(error).toMatchObject({ code: "CREDENTIAL_HOST_NOT_ALLOWED", category: "refused" });
		expect(store.asked).toHaveLength(1);
	});

	it("keeps two credentials apart", async () => {
		const store = source([row("stripe_live", ["api.stripe.com"]), row("webhook", ["hooks.example.com"], OTHER_SECRET)]);
		const credentials = createStepCredentials(store, keys.opening, RUN);

		expect(await credentials.resolver.resolve("stripe_live", to("https://api.stripe.com/"))).toBe(SECRET);
		expect(await credentials.resolver.resolve("webhook", to("https://hooks.example.com/"))).toBe(OTHER_SECRET);
		expect(credentials.secrets()).toEqual([SECRET, OTHER_SECRET]);
	});

	it("refuses without a key, before it asks the store (decision F26)", async () => {
		const store = source([row("stripe_live", ["api.stripe.com"])]);
		const credentials = createStepCredentials(store, null, RUN);

		const error = await failure(credentials.resolver.resolve("stripe_live", to("https://api.stripe.com/")));

		expect(error).toMatchObject({ code: "CREDENTIALS_NOT_CONFIGURED", category: "configuration" });
		expect(error.message).toContain("credentials.stripe_live");
		expect(error.message).toContain("CREDENTIALS_PRIVATE_KEY");
		expect(store.asked).toEqual([]);
	});

	it("refuses a name the owner of the run has no credential of, and says which", async () => {
		const store = source([]);
		const credentials = createStepCredentials(store, keys.opening, RUN);

		const error = await failure(credentials.resolver.resolve("stripe_live", to("https://api.stripe.com/")));

		expect(error).toMatchObject({ code: "CREDENTIAL_NOT_FOUND", category: "configuration" });
		expect(error.message).toContain("credentials.stripe_live");
		expect(store.asked).toEqual([{ runId: RUN, name: "stripe_live" }]);
	});

	it.each([
		["another host", "https://api.example.com/v1", "api.example.com"],
		["another port", "https://api.stripe.com:8443/v1", "api.stripe.com:8443"],
		["a host below it", "https://eu.api.stripe.com/v1", "eu.api.stripe.com"],
	])("refuses %s, naming the credential and the host, without opening the secret (decision C4)", async (_what, url, host) => {
		const store = source([row("stripe_live", ["api.stripe.com"])]);
		const credentials = createStepCredentials(store, keys.opening, RUN);

		const error = await failure(credentials.resolver.resolve("stripe_live", to(url)));

		expect(error).toMatchObject({ code: "CREDENTIAL_HOST_NOT_ALLOWED", category: "refused" });
		expect(error.message).toContain("credentials.stripe_live");
		expect(error.message).toContain(host);
		expect(error.message).toContain("api.stripe.com");
		expect(error.message).not.toContain(SECRET);
		expect(credentials.secrets()).toEqual([]);
	});

	it("refuses http, and says that a credential travels over https only", async () => {
		const credentials = createStepCredentials(source([row("stripe_live", ["api.stripe.com"])]), keys.opening, RUN);

		const error = await failure(credentials.resolver.resolve("stripe_live", to("http://api.stripe.com/v1")));

		expect(error).toMatchObject({ code: "CREDENTIAL_HOST_NOT_ALLOWED", category: "refused" });
		expect(error.message).toMatch(/https/);
		expect(credentials.secrets()).toEqual([]);
	});

	it("refuses a credential sealed for another key, without repeating anything of it", async () => {
		const credentials = createStepCredentials(source([row("stripe_live", ["api.stripe.com"], SECRET, otherKeys)]), keys.opening, RUN);

		const error = await failure(credentials.resolver.resolve("stripe_live", to("https://api.stripe.com/")));

		expect(error).toMatchObject({ code: "CREDENTIAL_KEY_MISMATCH", category: "configuration" });
		expect(error.message).toContain("credentials.stripe_live");
		expect(error.message).not.toContain(SECRET);
		expect(credentials.secrets()).toEqual([]);
	});

	it("refuses a row that is not the one that was sealed: hosts changed behind the API's back (decision C1)", async () => {
		// Sealed for api.stripe.com; the row now says evil.example, and the request goes there.
		const tampered = row("stripe_live", ["api.stripe.com"], SECRET, keys, { allowedHosts: ["evil.example"] });
		const credentials = createStepCredentials(source([tampered]), keys.opening, RUN);

		const error = await failure(credentials.resolver.resolve("stripe_live", to("https://evil.example/")));

		expect(error).toMatchObject({ code: "CREDENTIAL_UNREADABLE", category: "configuration" });
		expect(credentials.secrets()).toEqual([]);
	});

	it("reports a store that fails as a failure of the lookup, which trying again can fix", async () => {
		const credentials = createStepCredentials(source([], new Error("connection terminated")), keys.opening, RUN);

		const error = await failure(credentials.resolver.resolve("stripe_live", to("https://api.stripe.com/")));

		expect(error).toMatchObject({ code: "CREDENTIAL_LOOKUP_FAILED", category: "network" });
		expect(error.message).toContain("credentials.stripe_live");
		expect(error.cause).toBeInstanceOf(Error);
	});
});

describe("scrubbing (decision F30)", () => {
	const secrets = [SECRET, OTHER_SECRET];

	it("replaces every occurrence of a secret in a text, by its exact value", () => {
		expect(scrubText(`Bearer ${SECRET} and again ${SECRET}; ${OTHER_SECRET}`, secrets)).toBe(`Bearer ${REDACTED} and again ${REDACTED}; ${REDACTED}`);
		expect(scrubText("nothing here", secrets)).toBe("nothing here");
		expect(scrubText(SECRET.slice(0, -1), secrets)).toBe(SECRET.slice(0, -1));
	});

	it("leaves a text as it is when no secret was opened", () => {
		expect(scrubText(SECRET, [])).toBe(SECRET);
	});

	it("walks a value: strings in objects, arrays, and keys; other types untouched", () => {
		const value = { token: SECRET, list: [1, SECRET, { deep: `x${OTHER_SECRET}y` }], [SECRET]: true, n: 3, none: null };

		expect(scrubValue(value, secrets)).toEqual({ token: REDACTED, list: [1, REDACTED, { deep: `x${REDACTED}y` }], [REDACTED]: true, n: 3, none: null });
		expect(scrubValue(SECRET, secrets)).toBe(REDACTED);
		expect(scrubValue(42, secrets)).toBe(42);
	});

	it("answers the same value when no secret was opened, and does not change the value it is given", () => {
		const value = { token: SECRET };

		expect(scrubValue(value, [])).toBe(value);
		scrubValue(value, secrets);
		expect(value).toEqual({ token: SECRET });
	});

	it("scrubs the message and the data of a log record, and keeps the rest", () => {
		const record: NodeLogRecord = { level: "info", message: `token ${SECRET}`, data: { token: SECRET }, runId: RUN, nodeId: "n", attempt: 2 };

		expect(scrubRecord(record, secrets)).toEqual({ level: "info", message: `token ${REDACTED}`, data: { token: REDACTED }, runId: RUN, nodeId: "n", attempt: 2 });
		expect(scrubRecord(record, [])).toBe(record);
	});

	it("scrubs the output of a result that has one", () => {
		const success: NodeResult = { type: "success", output: { got: SECRET }, selectedPort: "default" };
		const wait: NodeResult = { type: "wait", output: [SECRET], delayMs: 5 };
		const skipped: NodeResult = { type: "skipped", reason: `because ${SECRET}` };

		expect(scrubResult(success, secrets)).toEqual({ type: "success", output: { got: REDACTED }, selectedPort: "default" });
		expect(scrubResult(wait, secrets)).toEqual({ type: "wait", output: [REDACTED], delayMs: 5 });
		expect(scrubResult(skipped, secrets)).toEqual({ type: "skipped", reason: `because ${REDACTED}` });
		expect(scrubResult(success, [])).toBe(success);
	});

	it("scrubs the message of an error and keeps what classifies it: its code, its category, its wait, its class", () => {
		const error = Object.assign(new TinyFlowError("HTTP_ERROR_STATUS", `POST api.example.com answered 401: bad key ${SECRET}`, { category: "client_error" }), { retryAfterMs: 1500 });

		const scrubbed = scrubError(error, secrets) as TinyFlowError & { retryAfterMs: number };

		expect(scrubbed).toBeInstanceOf(TinyFlowError);
		expect(scrubbed.message).toBe(`POST api.example.com answered 401: bad key ${REDACTED}`);
		expect(scrubbed).toMatchObject({ code: "HTTP_ERROR_STATUS", category: "client_error", retryAfterMs: 1500 });
		expect(error.message).toContain(SECRET);
	});

	it("scrubs a text that was thrown, and leaves what has no message alone", () => {
		expect(scrubError(`thrown ${SECRET}`, secrets)).toBe(`thrown ${REDACTED}`);
		expect(scrubError(42, secrets)).toBe(42);
		expect(scrubError(null, secrets)).toBe(null);
		const error = new Error(SECRET);
		expect(scrubError(error, [])).toBe(error);
	});
});
