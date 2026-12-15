/**
 * Opening a secret, and everything else that touches a private key.
 *
 * This is the entry `@tinyflow/credentials/open`. The worker and the wizard
 * import it. The API does not, and a test of `apps/api` asserts it (decisions
 * C6 and F27): a process that cannot open a secret cannot leak one.
 */

import { createDecipheriv, createPrivateKey, createPublicKey, generateKeyPairSync, privateDecrypt, type KeyObject } from "node:crypto";
import { authenticatedData, CIPHER, DATA_KEY_LENGTH, decodeEnvelope, KEY_WRAPPING, type CredentialIdentity, type SealedCredential } from "./envelope.js";
import { assertRsaKey, CredentialKeyError, decodeKeyText, keyIdOf, RSA_MODULUS_BITS } from "./keys.js";
import { kindDefinition, type CredentialDocument } from "./kinds.js";

/** A key that opens: the worker holds one, and the wizard while it re-seals. */
export interface OpeningKey {
	/** The ID of the pair, the same as the sealing key's. */
	readonly keyId: string;
	readonly privateKey: KeyObject;
}

export type CredentialOpenErrorCode =
	| "CREDENTIAL_KEY_MISMATCH" // the secret was sealed for another pair of keys
	| "CREDENTIAL_UNREADABLE"; // the row is not what was sealed: it was changed afterwards, or it is damaged

/** A secret that does not open. The message never repeats the secret or the envelope. */
export class CredentialOpenError extends Error {
	constructor(
		readonly code: CredentialOpenErrorCode,
		message: string,
	) {
		super(message);
		this.name = "CredentialOpenError";
	}
}

/** Reads the value of `CREDENTIALS_PRIVATE_KEY`. */
export function readOpeningKey(text: string): OpeningKey {
	const der = decodeKeyText(text);

	let privateKey: KeyObject;
	try {
		privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
	} catch {
		throw new CredentialKeyError("The key is not a private key: the one that opens is the private key of the pair, in the DER form (PKCS#8)");
	}
	assertRsaKey(privateKey);

	return { keyId: keyIdOf(createPublicKey(privateKey)), privateKey };
}

/** A new pair, each key the way its variable holds it: base64 of the DER form, on one line. */
export function generateKeyPair(): { publicKey: string; privateKey: string } {
	const pair = generateKeyPairSync("rsa", { modulusLength: RSA_MODULUS_BITS });

	return {
		publicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
		privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
	};
}

/**
 * Opens what `seal` sealed. `identity` is the row as it is now: when its ID,
 * owner, name, kind, or hosts are not the ones sealed in, the secret does not
 * open.
 */
export function open(key: OpeningKey, identity: CredentialIdentity, sealed: SealedCredential): CredentialDocument {
	if (sealed.keyId !== key.keyId) {
		throw new CredentialOpenError("CREDENTIAL_KEY_MISMATCH", `The credential is sealed for the key ${sealed.keyId}, and the private key at hand is of the key ${key.keyId}`);
	}

	const decoded = decodeEnvelope(sealed.encryptedSecret);
	if (!decoded.ok) throw new CredentialOpenError("CREDENTIAL_UNREADABLE", `The sealed secret cannot be read: ${decoded.problem}`);
	const { wrappedKey, nonce, ciphertext, tag } = decoded.envelope;

	let dataKey: Buffer;
	try {
		dataKey = privateDecrypt({ key: key.privateKey, ...KEY_WRAPPING }, wrappedKey);
	} catch {
		throw new CredentialOpenError("CREDENTIAL_KEY_MISMATCH", `The credential says it is sealed for the key ${sealed.keyId}, and that key does not open it`);
	}

	let plaintext: Buffer;
	try {
		if (dataKey.length !== DATA_KEY_LENGTH) throw new Error("the wrapped key has another length");
		const decipher = createDecipheriv(CIPHER, dataKey, nonce);
		decipher.setAAD(authenticatedData(identity));
		decipher.setAuthTag(tag);
		plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
	} catch {
		throw new CredentialOpenError("CREDENTIAL_UNREADABLE", "The sealed secret does not open: the credential is not the one that was sealed, or it is damaged");
	} finally {
		dataKey.fill(0);
	}

	let document: unknown;
	try {
		document = JSON.parse(plaintext.toString("utf8"));
	} catch {
		document = undefined;
	}
	const parsed = kindDefinition(identity.kind)?.document.safeParse(document);
	if (parsed === undefined || !parsed.success) throw new CredentialOpenError("CREDENTIAL_UNREADABLE", `The sealed secret does not have the form of the kind ${identity.kind}`);

	return parsed.data;
}
