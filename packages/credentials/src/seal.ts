/**
 * Sealing a secret (decisions C6 and F26). The API seals and cannot open:
 * this file needs the public key only.
 */

import { createCipheriv, publicEncrypt, randomBytes } from "node:crypto";
import { authenticatedData, CIPHER, DATA_KEY_LENGTH, encodeEnvelope, KEY_WRAPPING, NONCE_LENGTH, type CredentialIdentity, type SealedCredential } from "./envelope.js";
import type { SealingKey } from "./keys.js";
import { kindDefinition } from "./kinds.js";

/** A secret that cannot be sealed. The message never repeats the document. */
export class CredentialSealError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CredentialSealError";
	}
}

/**
 * Seals the document of a credential for the pair of `key`, bound to the
 * row's ID, owner, name, kind, and hosts. Each call makes its own AES key and
 * nonce, so two seals of one secret differ.
 */
export function seal(key: SealingKey, identity: CredentialIdentity, document: unknown): SealedCredential {
	const kind = kindDefinition(identity.kind);
	if (kind === undefined) throw new CredentialSealError("There is no credential of that kind");

	const parsed = kind.document.safeParse(document);
	if (!parsed.success) throw new CredentialSealError(`The secret does not have the form of the kind ${identity.kind}`);

	const dataKey = randomBytes(DATA_KEY_LENGTH);
	try {
		const nonce = randomBytes(NONCE_LENGTH);
		const cipher = createCipheriv(CIPHER, dataKey, nonce);
		cipher.setAAD(authenticatedData(identity));
		const ciphertext = Buffer.concat([cipher.update(JSON.stringify(parsed.data), "utf8"), cipher.final()]);
		const wrappedKey = publicEncrypt({ key: key.publicKey, ...KEY_WRAPPING }, dataKey);

		return { keyId: key.keyId, encryptedSecret: encodeEnvelope({ wrappedKey, nonce, ciphertext, tag: cipher.getAuthTag() }) };
	} finally {
		dataKey.fill(0);
	}
}
