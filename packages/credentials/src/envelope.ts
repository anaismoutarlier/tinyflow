/**
 * The envelope of decision F26: the bytes in `credentials.encrypted_secret`.
 *
 *   byte 0        the version, 1
 *   bytes 1–2     the length of the wrapped key, big-endian
 *   then          the wrapped key: an AES-256 key made for this write,
 *                 wrapped with RSA-OAEP (SHA-256) for the public key
 *   then 12 bytes the nonce
 *   then          the ciphertext: the kind's document as JSON, AES-256-GCM
 *   last 16 bytes the tag
 *
 * The tag also covers the authenticated data of decision C1, which is not
 * stored in the envelope: it is built from the row's other columns, so a row
 * whose ID, owner, name, kind, or hosts were changed does not open.
 *
 * Another layout is another version. Version 1 does not change.
 */

import { constants } from "node:crypto";
import type { CredentialKind } from "@tinyflow/schemas";

/** The columns of a credential that are sealed in with its secret (decision C1). */
export interface CredentialIdentity {
	id: string;
	ownerId: string;
	name: string;
	kind: CredentialKind;
	/** As stored, in the stored order. */
	allowedHosts: readonly string[];
}

/** What a credential's row holds of its secret: the two columns `key_id` and `encrypted_secret`. */
export interface SealedCredential {
	keyId: string;
	encryptedSecret: Buffer;
}

export interface Envelope {
	wrappedKey: Buffer;
	nonce: Buffer;
	ciphertext: Buffer;
	tag: Buffer;
}

export const ENVELOPE_VERSION = 1;
export const DATA_KEY_LENGTH = 32;
export const NONCE_LENGTH = 12;
export const TAG_LENGTH = 16;
export const CIPHER = "aes-256-gcm";

/** How the key of one write is wrapped for the pair. */
export const KEY_WRAPPING = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" } as const;

const HEADER_LENGTH = 3;
const AUTHENTICATED_DATA_LABEL = "tinyflow.credential.v1";

export function encodeEnvelope(envelope: Envelope): Buffer {
	const header = Buffer.alloc(HEADER_LENGTH);
	header.writeUInt8(ENVELOPE_VERSION, 0);
	header.writeUInt16BE(envelope.wrappedKey.length, 1);
	return Buffer.concat([header, envelope.wrappedKey, envelope.nonce, envelope.ciphertext, envelope.tag]);
}

/** The parts of an envelope, or what is wrong with the bytes. */
export function decodeEnvelope(bytes: Buffer): { ok: true; envelope: Envelope } | { ok: false; problem: string } {
	if (bytes.length < HEADER_LENGTH) return { ok: false, problem: "it is too short to be an envelope" };

	const version = bytes.readUInt8(0);
	if (version !== ENVELOPE_VERSION) return { ok: false, problem: `it is an envelope of version ${version}, and this code reads version ${ENVELOPE_VERSION}` };

	const wrappedKeyLength = bytes.readUInt16BE(1);
	const nonceAt = HEADER_LENGTH + wrappedKeyLength;
	const ciphertextAt = nonceAt + NONCE_LENGTH;
	const tagAt = bytes.length - TAG_LENGTH;
	if (wrappedKeyLength === 0 || tagAt <= ciphertextAt) return { ok: false, problem: "it is too short to be an envelope" };

	return {
		ok: true,
		envelope: {
			wrappedKey: bytes.subarray(HEADER_LENGTH, nonceAt),
			nonce: bytes.subarray(nonceAt, ciphertextAt),
			ciphertext: bytes.subarray(ciphertextAt, tagAt),
			tag: bytes.subarray(tagAt),
		},
	};
}

/** A text with its length in bytes in front, so that two fields cannot trade letters and give the same bytes. */
function field(text: string): Buffer {
	const bytes = Buffer.from(text, "utf8");
	const length = Buffer.alloc(4);
	length.writeUInt32BE(bytes.length, 0);
	return Buffer.concat([length, bytes]);
}

/**
 * The authenticated data, in a fixed encoding: a label, then the ID, the
 * owner, the name, the kind, the number of hosts, and each host in the stored
 * order, each with its length in front.
 */
export function authenticatedData(identity: CredentialIdentity): Buffer {
	const hostCount = Buffer.alloc(4);
	hostCount.writeUInt32BE(identity.allowedHosts.length, 0);

	return Buffer.concat([
		field(AUTHENTICATED_DATA_LABEL),
		field(identity.id),
		field(identity.ownerId),
		field(identity.name),
		field(identity.kind),
		hostCount,
		...identity.allowedHosts.map(field),
	]);
}
