/**
 * Credentials (decisions C1–C11, F26, F27): sealing a secret, the kinds, and
 * the hosts a credential may be sent to.
 *
 * Nothing here opens a secret or reads a private key. That is the entry
 * `@tinyflow/credentials/open`, for the worker and the wizard.
 */

export { seal, CredentialSealError } from "./seal.js";
export { readSealingKey, CredentialKeyError, RSA_MODULUS_BITS, type SealingKey } from "./keys.js";
export { type CredentialIdentity, type SealedCredential } from "./envelope.js";
export { CREDENTIAL_KINDS, type ApiKeyDocument, type CredentialDocument, type CredentialKindDefinition } from "./kinds.js";
export { isAllowedDestination, parseHostEntry, normalizeAllowedHosts, type HostEntry, type NormalizedHosts, type ParsedHostEntry } from "./hosts.js";
