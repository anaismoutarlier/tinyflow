import { createHash, generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, it, expect } from "vitest";
import * as entry from "../index.js";
import { CREDENTIAL_KINDS, CredentialKeyError, CredentialSealError, readSealingKey, seal, type CredentialIdentity, type SealedCredential, type SealingKey } from "../index.js";
import { CredentialOpenError, generateKeyPair, open, readOpeningKey, type OpeningKey } from "../open.js";

const SECRET = "sk_live_0123456789abcdef";

const IDENTITY: CredentialIdentity = {
	id: "00000000-0000-4000-8000-000000000c01",
	ownerId: "00000000-0000-4000-8000-00000000a11c",
	name: "stripe_live",
	kind: "apiKey",
	allowedHosts: ["api.stripe.com", "files.stripe.com:8443"],
};

let pair: { publicKey: string; privateKey: string };
let otherPair: { publicKey: string; privateKey: string };
let sealingKey: SealingKey;
let openingKey: OpeningKey;
let otherSealingKey: SealingKey;
let otherOpeningKey: OpeningKey;

beforeAll(() => {
	pair = generateKeyPair();
	otherPair = generateKeyPair();
	sealingKey = readSealingKey(pair.publicKey);
	openingKey = readOpeningKey(pair.privateKey);
	otherSealingKey = readSealingKey(otherPair.publicKey);
	otherOpeningKey = readOpeningKey(otherPair.privateKey);
});

/** A key of another size or kind, written the way the two variables hold a key. */
function foreignPair(type: "rsa" | "ec", bits = 2048): { publicKey: string; privateKey: string } {
	const made = type === "rsa" ? generateKeyPairSync("rsa", { modulusLength: bits }) : generateKeyPairSync("ec", { namedCurve: "P-256" });
	return {
		publicKey: made.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
		privateKey: made.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
	};
}

/** The code `open` fails with, or "opened". */
function openCode(key: OpeningKey, identity: CredentialIdentity, sealed: SealedCredential): string {
	try {
		open(key, identity, sealed);
		return "opened";
	} catch (err) {
		if (err instanceof CredentialOpenError) return err.code;
		throw err;
	}
}

/** The envelope with one bit changed in the byte at `offset`; a negative offset counts from the end. */
function withFlippedBit(sealed: SealedCredential, offset: number): SealedCredential {
	const bytes = Buffer.from(sealed.encryptedSecret);
	bytes[offset < 0 ? bytes.length + offset : offset] ^= 0x01;
	return { ...sealed, encryptedSecret: bytes };
}

// The bytes of an envelope (decision F26): version, length of the wrapped key, wrapped key, nonce, ciphertext, tag.
const WRAPPED_KEY_AT = 3;
const WRAPPED_KEY_LENGTH = 384;
const NONCE_AT = WRAPPED_KEY_AT + WRAPPED_KEY_LENGTH;
const CIPHERTEXT_AT = NONCE_AT + 12;

describe("the keys", () => {
	it("generateKeyPair gives each key as base64 on one line", () => {
		expect(pair.publicKey).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
		expect(pair.privateKey).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
		expect(pair.publicKey).not.toBe(otherPair.publicKey);
	});

	it("generateKeyPair makes an RSA pair of 3,072 bits", () => {
		expect(sealingKey.publicKey.asymmetricKeyType).toBe("rsa");
		expect(sealingKey.publicKey.asymmetricKeyDetails?.modulusLength).toBe(3072);
	});

	it("the key ID is the start of the SHA-256 of the public key", () => {
		const digest = createHash("sha256").update(Buffer.from(pair.publicKey, "base64")).digest("hex");

		expect(sealingKey.keyId).toMatch(/^[0-9a-f]{16}$/);
		expect(sealingKey.keyId).toBe(digest.slice(0, 16));
	});

	it("the two keys of a pair have one key ID, and another pair has another", () => {
		expect(openingKey.keyId).toBe(sealingKey.keyId);
		expect(otherOpeningKey.keyId).toBe(otherSealingKey.keyId);
		expect(otherSealingKey.keyId).not.toBe(sealingKey.keyId);
	});

	it("a key is read with the white space a file leaves around it", () => {
		expect(readSealingKey(`  ${pair.publicKey}\r\n`).keyId).toBe(sealingKey.keyId);
		expect(readOpeningKey(`${pair.privateKey}\n`).keyId).toBe(sealingKey.keyId);
	});

	// A key made elsewhere is accepted the same way (decision F9), when it is the kind of key the envelope needs.
	it("reads a larger RSA key made elsewhere", () => {
		const foreign = foreignPair("rsa", 4096);

		expect(readOpeningKey(foreign.privateKey).keyId).toBe(readSealingKey(foreign.publicKey).keyId);
	});

	it.each([
		["an empty value", () => "", /empty/],
		["text that is not base64", () => "not a key!", /base64/],
		["a key in PEM, on several lines", () => `-----BEGIN PUBLIC KEY-----\n${pair.publicKey}\n-----END PUBLIC KEY-----`, /base64/],
		["base64 of something else", () => Buffer.from("this is no key at all").toString("base64"), /public key/],
		["the private key", () => pair.privateKey, /public key/],
		["an RSA key of 2,048 bits", () => foreignPair("rsa").publicKey, /3072/],
		["a key that is not RSA", () => foreignPair("ec").publicKey, /RSA/],
	])("readSealingKey refuses %s", (_label, value, problem) => {
		const text = value();

		expect(() => readSealingKey(text)).toThrow(CredentialKeyError);
		expect(() => readSealingKey(text)).toThrow(problem);
	});

	it.each([
		["an empty value", () => "", /empty/],
		["text that is not base64", () => "not a key!", /base64/],
		["base64 of something else", () => Buffer.from("this is no key at all").toString("base64"), /private key/],
		["the public key", () => pair.publicKey, /private key/],
		["an RSA key of 2,048 bits", () => foreignPair("rsa").privateKey, /3072/],
		["a key that is not RSA", () => foreignPair("ec").privateKey, /RSA/],
	])("readOpeningKey refuses %s", (_label, value, problem) => {
		const text = value();

		expect(() => readOpeningKey(text)).toThrow(CredentialKeyError);
		expect(() => readOpeningKey(text)).toThrow(problem);
	});

	it("a key that is refused is not repeated in the message", () => {
		const foreign = foreignPair("rsa");

		for (const read of [() => readSealingKey(pair.privateKey), () => readOpeningKey(foreign.privateKey), () => readOpeningKey(`${pair.privateKey.slice(0, 200)}!`)]) {
			let message = "";
			try {
				read();
			} catch (err) {
				message = (err as Error).message;
			}

			expect(message).not.toBe("");
			expect(message).not.toContain(pair.privateKey.slice(0, 24));
			expect(message).not.toContain(foreign.privateKey.slice(0, 24));
		}
	});
});

describe("the kinds", () => {
	it("there is one, apiKey", () => {
		expect(Object.keys(CREDENTIAL_KINDS)).toEqual(["apiKey"]);
	});

	it("an apiKey is one secret, within the bounds of decision F27", () => {
		const { document } = CREDENTIAL_KINDS.apiKey;

		expect(document.safeParse({ apiKey: SECRET }).success).toBe(true);
		expect(document.safeParse({ apiKey: "1234567" }).success).toBe(false);
		expect(document.safeParse({ apiKey: "s".repeat(4097) }).success).toBe(false);
		expect(document.safeParse({ apiKey: SECRET, more: "x" }).success).toBe(false);
		expect(document.safeParse({}).success).toBe(false);
	});

	it("an apiKey names its secrets, for the scrubbing of decision F30", () => {
		expect(CREDENTIAL_KINDS.apiKey.secrets({ apiKey: SECRET })).toEqual([SECRET]);
	});
});

describe("seal and open", () => {
	it("what is sealed opens with the right key", () => {
		const sealed = seal(sealingKey, IDENTITY, { apiKey: SECRET });

		expect(open(openingKey, IDENTITY, sealed)).toEqual({ apiKey: SECRET });
	});

	it("a sealed secret carries the ID of its key", () => {
		expect(seal(sealingKey, IDENTITY, { apiKey: SECRET }).keyId).toBe(sealingKey.keyId);
		expect(seal(otherSealingKey, IDENTITY, { apiKey: SECRET }).keyId).toBe(otherSealingKey.keyId);
	});

	it("the envelope is version 1: the wrapped key, the nonce, the ciphertext, the tag", () => {
		const { encryptedSecret } = seal(sealingKey, IDENTITY, { apiKey: SECRET });

		expect(Buffer.isBuffer(encryptedSecret)).toBe(true);
		expect(encryptedSecret[0]).toBe(1);
		expect(encryptedSecret.readUInt16BE(1)).toBe(WRAPPED_KEY_LENGTH);
		expect(encryptedSecret.length).toBe(CIPHERTEXT_AT + JSON.stringify({ apiKey: SECRET }).length + 16);
	});

	it("the envelope does not hold the secret as it was given", () => {
		const { encryptedSecret } = seal(sealingKey, IDENTITY, { apiKey: SECRET });

		expect(encryptedSecret.includes(Buffer.from(SECRET))).toBe(false);
		expect(encryptedSecret.toString("base64")).not.toContain(Buffer.from(SECRET).toString("base64").slice(0, 20));
	});

	it("two seals of one secret differ, in the wrapped key, the nonce, and the ciphertext", () => {
		const first = seal(sealingKey, IDENTITY, { apiKey: SECRET }).encryptedSecret;
		const second = seal(sealingKey, IDENTITY, { apiKey: SECRET }).encryptedSecret;

		expect(first.subarray(WRAPPED_KEY_AT, NONCE_AT).equals(second.subarray(WRAPPED_KEY_AT, NONCE_AT))).toBe(false);
		expect(first.subarray(NONCE_AT, CIPHERTEXT_AT).equals(second.subarray(NONCE_AT, CIPHERTEXT_AT))).toBe(false);
		expect(first.subarray(CIPHERTEXT_AT).equals(second.subarray(CIPHERTEXT_AT))).toBe(false);
	});

	it("opens a secret of the longest length and of the shortest", () => {
		for (const secret of ["12345678", "s".repeat(4096)]) {
			expect(open(openingKey, IDENTITY, seal(sealingKey, IDENTITY, { apiKey: secret }))).toEqual({ apiKey: secret });
		}
	});

	// Decision C1: the row's ID, owner, name, kind, and hosts are authenticated. A row that was changed does not open.
	it.each<[string, Partial<CredentialIdentity>]>([
		["another ID", { id: "00000000-0000-4000-8000-000000000c02" }],
		["another owner", { ownerId: "00000000-0000-4000-8000-00000000b0b0" }],
		["another name", { name: "stripe_test" }],
		["another kind", { kind: "oauth2" as CredentialIdentity["kind"] }],
		["one host more", { allowedHosts: [...IDENTITY.allowedHosts, "evil.example.com"] }],
		["one host less", { allowedHosts: ["api.stripe.com"] }],
		["another host", { allowedHosts: ["api.stripe.com", "files.stripe.com:9443"] }],
		["no host", { allowedHosts: [] }],
		["the hosts in another order", { allowedHosts: ["files.stripe.com:8443", "api.stripe.com"] }],
		["the hosts as one entry", { allowedHosts: ["api.stripe.com,files.stripe.com:8443"] }],
		["the same letters cut into hosts at another place", { allowedHosts: ["api.stripe.co", "mfiles.stripe.com:8443"] }],
	])("does not open with %s", (_label, change) => {
		const sealed = seal(sealingKey, IDENTITY, { apiKey: SECRET });

		expect(openCode(openingKey, { ...IDENTITY, ...change }, sealed)).toBe("CREDENTIAL_UNREADABLE");
	});

	it("does not open when the name and the owner trade letters", () => {
		const sealed = seal(sealingKey, { ...IDENTITY, ownerId: "ab", name: "c" }, { apiKey: SECRET });

		expect(openCode(openingKey, { ...IDENTITY, ownerId: "a", name: "bc" }, sealed)).toBe("CREDENTIAL_UNREADABLE");
	});

	it("does not open with another key, and says that the key is not the one", () => {
		const sealed = seal(sealingKey, IDENTITY, { apiKey: SECRET });

		expect(openCode(otherOpeningKey, IDENTITY, sealed)).toBe("CREDENTIAL_KEY_MISMATCH");
		expect(() => open(otherOpeningKey, IDENTITY, sealed)).toThrow(sealingKey.keyId);
		expect(() => open(otherOpeningKey, IDENTITY, sealed)).toThrow(otherOpeningKey.keyId);
	});

	it("does not open with another key when the row claims that key's ID", () => {
		const sealed = seal(sealingKey, IDENTITY, { apiKey: SECRET });

		expect(openCode(otherOpeningKey, IDENTITY, { ...sealed, keyId: otherOpeningKey.keyId })).toBe("CREDENTIAL_KEY_MISMATCH");
	});

	it("does not open with the right key when the row names another", () => {
		const sealed = seal(sealingKey, IDENTITY, { apiKey: SECRET });

		expect(openCode(openingKey, IDENTITY, { ...sealed, keyId: otherOpeningKey.keyId })).toBe("CREDENTIAL_KEY_MISMATCH");
	});

	it.each([
		["the ciphertext", CIPHERTEXT_AT],
		["the nonce", NONCE_AT],
		["the tag", -1],
	])("does not open when a bit of %s is changed", (_label, offset) => {
		const sealed = seal(sealingKey, IDENTITY, { apiKey: SECRET });

		expect(openCode(openingKey, IDENTITY, withFlippedBit(sealed, offset))).toBe("CREDENTIAL_UNREADABLE");
	});

	it("does not open when a bit of the wrapped key is changed", () => {
		const sealed = seal(sealingKey, IDENTITY, { apiKey: SECRET });

		expect(openCode(openingKey, IDENTITY, withFlippedBit(sealed, WRAPPED_KEY_AT + 10))).not.toBe("opened");
	});

	it.each([
		["nothing", (bytes: Buffer) => bytes.subarray(0, 0)],
		["the version alone", (bytes: Buffer) => bytes.subarray(0, 1)],
		["an envelope cut inside the wrapped key", (bytes: Buffer) => bytes.subarray(0, 100)],
		["an envelope cut before the tag", (bytes: Buffer) => bytes.subarray(0, CIPHERTEXT_AT + 4)],
		["an envelope cut by one byte", (bytes: Buffer) => bytes.subarray(0, bytes.length - 1)],
		["an envelope with a byte more", (bytes: Buffer) => Buffer.concat([bytes, Buffer.from([0])])],
		["a version it does not know", (bytes: Buffer) => Buffer.concat([Buffer.from([2]), bytes.subarray(1)])],
		["a wrapped key of a length that is longer than the envelope", (bytes: Buffer) => Buffer.concat([bytes.subarray(0, 1), Buffer.from([0xff, 0xff]), bytes.subarray(3)])],
		["bytes that were never an envelope", () => Buffer.from("not sealed")],
	])("does not open %s", (_label, change) => {
		const sealed = seal(sealingKey, IDENTITY, { apiKey: SECRET });

		expect(openCode(openingKey, IDENTITY, { ...sealed, encryptedSecret: change(sealed.encryptedSecret) })).toBe("CREDENTIAL_UNREADABLE");
	});

	it("names the version of an envelope it does not know", () => {
		const sealed = seal(sealingKey, IDENTITY, { apiKey: SECRET });
		const newer = Buffer.concat([Buffer.from([7]), sealed.encryptedSecret.subarray(1)]);

		expect(() => open(openingKey, IDENTITY, { ...sealed, encryptedSecret: newer })).toThrow(/version 7/);
	});

	it("seal refuses a document that does not fit the kind, and does not repeat it", () => {
		for (const document of [{ apiKey: "short" }, { token: SECRET }, { apiKey: SECRET, more: SECRET }, { apiKey: `${SECRET}\n` }, SECRET, null]) {
			let caught: unknown;
			try {
				seal(sealingKey, IDENTITY, document);
			} catch (err) {
				caught = err;
			}

			expect(caught).toBeInstanceOf(CredentialSealError);
			expect((caught as Error).message).not.toContain(SECRET);
			expect((caught as Error).message).not.toContain("short");
		}
	});

	it("seal refuses a kind it does not know", () => {
		expect(() => seal(sealingKey, { ...IDENTITY, kind: "oauth2" as CredentialIdentity["kind"] }, { apiKey: SECRET })).toThrow(CredentialSealError);
	});

	it("no error of open repeats the secret or the bytes of the envelope", () => {
		const sealed = seal(sealingKey, IDENTITY, { apiKey: SECRET });
		const failures = [
			() => open(otherOpeningKey, IDENTITY, sealed),
			() => open(openingKey, { ...IDENTITY, name: "stripe_test" }, sealed),
			() => open(openingKey, IDENTITY, withFlippedBit(sealed, -1)),
		];

		for (const failure of failures) {
			let caught: unknown;
			try {
				failure();
			} catch (err) {
				caught = err;
			}

			expect(caught).toBeInstanceOf(CredentialOpenError);
			const text = `${(caught as Error).message} ${JSON.stringify(caught)}`;
			expect(text).not.toContain(SECRET);
			expect(text).not.toContain(sealed.encryptedSecret.toString("base64").slice(0, 24));
			expect(text).not.toContain(sealed.encryptedSecret.toString("hex").slice(0, 24));
		}
	});
});

// Decision F27: the API imports `seal`, and what opens is behind another entry, which a test of apps/api watches.
describe("the main entry", () => {
	it("exports nothing that opens a secret or makes a private key", () => {
		const names = Object.keys(entry);

		expect(names).toEqual(expect.arrayContaining(["seal", "readSealingKey", "parseHostEntry", "normalizeAllowedHosts", "CREDENTIAL_KINDS"]));
		expect(names.filter((name) => /open|private|decrypt|unwrap|keypair/i.test(name))).toEqual([]);
	});

	it("is built from files that never use a private key", () => {
		const source = dirname(dirname(fileURLToPath(import.meta.url)));
		const files = readdirSync(source).filter((file) => file.endsWith(".ts") && file !== "open.ts");

		expect(files).toContain("index.ts");
		for (const file of files) {
			const text = readFileSync(join(source, file), "utf8");

			expect({ file, uses: text.match(/privateDecrypt|createDecipheriv|createPrivateKey|generateKeyPair|from "\.\/open\.js"/g) }).toEqual({ file, uses: null });
		}
	});
});
