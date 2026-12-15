/**
 * The two keys of decision F26, as the variables hold them.
 *
 * `CREDENTIALS_PUBLIC_KEY` and `CREDENTIALS_PRIVATE_KEY` each hold one line of
 * base64: the DER form of the key (SubjectPublicKeyInfo for the public key,
 * PKCS#8 for the private one). This file reads the public key. The private key
 * is read in `open.ts`, which the API does not import (decision F27).
 *
 * A message of this file never repeats the value it was given: the caller may
 * have been handed the private key by mistake.
 */

import { createHash, createPublicKey, type KeyObject } from "node:crypto";

/** A key that seals: the API holds one, and nothing that opens. */
export interface SealingKey {
	/** The start of the SHA-256 of the public key; stored beside each sealed secret. */
	readonly keyId: string;
	readonly publicKey: KeyObject;
}

/** A value that is not a key the envelope can use. The message says what is wrong and never repeats the value. */
export class CredentialKeyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CredentialKeyError";
	}
}

/** The size `credentials-keygen` makes, and the smallest one that is accepted from elsewhere. */
export const RSA_MODULUS_BITS = 3072;

const KEY_ID_LENGTH = 16;

/** The bytes of a key written as base64 on one line. White space around the line is not part of it. */
export function decodeKeyText(text: string): Buffer {
	const line = text.trim();
	if (line === "") throw new CredentialKeyError("The key is empty");
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(line)) throw new CredentialKeyError("The key is not base64 on one line, the way credentials-keygen prints it");
	return Buffer.from(line, "base64");
}

/** Refuses a key the envelope cannot use: one that is not RSA, or a shorter one. */
export function assertRsaKey(key: KeyObject): void {
	if (key.asymmetricKeyType !== "rsa") throw new CredentialKeyError(`The key is of the type ${key.asymmetricKeyType ?? "unknown"}: an RSA key is needed`);

	const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
	if (bits < RSA_MODULUS_BITS) throw new CredentialKeyError(`The key is an RSA key of ${bits} bits: ${RSA_MODULUS_BITS} bits at least are needed`);
}

/** The ID of a pair: the first 16 hexadecimal characters of the SHA-256 of the public key's DER form. */
export function keyIdOf(publicKey: KeyObject): string {
	const der = publicKey.export({ format: "der", type: "spki" });
	return createHash("sha256").update(der).digest("hex").slice(0, KEY_ID_LENGTH);
}

/** Reads the value of `CREDENTIALS_PUBLIC_KEY`. The private key of the pair is refused: it is not read as a public key. */
export function readSealingKey(text: string): SealingKey {
	const der = decodeKeyText(text);

	let publicKey: KeyObject;
	try {
		publicKey = createPublicKey({ key: der, format: "der", type: "spki" });
	} catch {
		throw new CredentialKeyError("The key is not a public key: the one that seals is the public key of the pair, in the DER form (SubjectPublicKeyInfo)");
	}
	assertRsaKey(publicKey);

	return { keyId: keyIdOf(publicKey), publicKey };
}
