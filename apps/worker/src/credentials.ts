import { CREDENTIAL_KINDS, isAllowedDestination, type CredentialDocument } from "@tinyflow/credentials";
import { CredentialOpenError, open, type OpeningKey } from "@tinyflow/credentials/open";
import type { RunCredential } from "@tinyflow/database";
import { REDACTED, sanitizeErrorMessage } from "@tinyflow/engine";
import { TinyFlowError, type CredentialResolver, type NodeLogRecord, type NodeResult } from "@tinyflow/schemas";

/**
 * The worker's side of a credential (decisions C4, C5, C8, F26, F30).
 *
 * A node that names a credential asks the resolver of its step for the
 * secret, once for every request it sends, and says where that request goes.
 * The resolver finds the credential by its name among the credentials of the
 * owner of the run, through the function of migration 013, opens it with the
 * worker's private key, and answers the secret for a destination that is one
 * of the credential's hosts, over https. Anything else fails the step, with
 * an error that names the credential and never the secret.
 *
 * The secrets a step opened are scrubbed, by their exact value, from
 * everything the step stores: its output, its error, and the records its
 * node logs after the secret was opened.
 */

/** Where the resolver reads a credential: `DatabaseClient.credentialForRun`. */
export interface CredentialSource {
	credentialForRun(runId: string, name: string): Promise<RunCredential | null>;
}

export interface StepCredentials {
	/** What the node of the step asks. */
	readonly resolver: CredentialResolver;
	/** The secrets opened so far in this attempt: what must not appear in what the step stores. */
	secrets(): string[];
}

type Opened = { row: RunCredential; document: CredentialDocument };

/** The resolver of one attempt of a step, and the secrets it opened. `key` is null for a worker without CREDENTIALS_PRIVATE_KEY. */
export function createStepCredentials(source: CredentialSource, key: OpeningKey | null, runId: string): StepCredentials {
	// Opened once per name and attempt: the row is read and opened for the first request, and only the destination is checked for the next ones.
	const opened = new Map<string, Opened>();
	const secrets: string[] = [];

	const refuse = (code: string, name: string, what: string, category: "configuration" | "refused", cause?: unknown): never => {
		throw new TinyFlowError(code, `credentials.${name} ${what}`, { category, cause });
	};
	const notConfigured = (name: string): never => refuse("CREDENTIALS_NOT_CONFIGURED", name, "cannot be opened: this worker has no CREDENTIALS_PRIVATE_KEY", "configuration");

	async function read(name: string): Promise<RunCredential> {
		let row: RunCredential | null;
		try {
			row = await source.credentialForRun(runId, name);
		} catch (error) {
			// Not a fault of the workflow: the database could not be asked. Trying again can fix that.
			throw new TinyFlowError("CREDENTIAL_LOOKUP_FAILED", `credentials.${name} could not be looked up: ${sanitizeErrorMessage(error)}`, { category: "network", cause: error });
		}
		if (row === null) return refuse("CREDENTIAL_NOT_FOUND", name, "was not found: the owner of this run has no credential of that name", "configuration");
		return row;
	}

	function openRow(row: RunCredential, key: OpeningKey): CredentialDocument {
		try {
			return open(key, { id: row.id, ownerId: row.ownerId, name: row.name, kind: row.kind, allowedHosts: row.allowedHosts }, { keyId: row.keyId, encryptedSecret: row.encryptedSecret });
		} catch (error) {
			if (error instanceof CredentialOpenError) return refuse(error.code, row.name, `cannot be opened: ${error.message}`, "configuration", error);
			throw error;
		}
	}

	function checkDestination(row: RunCredential, destination: URL): void {
		if (isAllowedDestination(destination, row.allowedHosts)) return;
		if (destination.protocol !== "https:") {
			refuse("CREDENTIAL_HOST_NOT_ALLOWED", row.name, `is not sent to ${destination.host}: a credential is sent over https only`, "refused");
		}
		refuse("CREDENTIAL_HOST_NOT_ALLOWED", row.name, `is not sent to ${destination.host}, which is not one of its hosts (${row.allowedHosts.join(", ")})`, "refused");
	}

	const resolver: CredentialResolver = {
		async resolve(name, destination) {
			// Without a key there is nothing to do with a row: refused before the database is asked.
			if (key === null) return notConfigured(name);

			const known = opened.get(name);
			const row = known?.row ?? (await read(name));
			// The destination is held against the hosts before the secret is opened, so that a refusal opens nothing.
			checkDestination(row, destination);

			let entry = known;
			if (entry === undefined) {
				entry = { row, document: openRow(row, key) };
				opened.set(name, entry);
				for (const secret of CREDENTIAL_KINDS[row.kind].secrets(entry.document)) {
					if (!secrets.includes(secret)) secrets.push(secret);
				}
			}
			return secretToSend(entry.document);
		},
	};

	return { resolver, secrets: () => [...secrets] };
}

/** The secret a node puts into a request: for a key, the key. A kind with more than one secret would have to say which. */
function secretToSend(document: CredentialDocument): string {
	return document.apiKey;
}

/** `text` with every occurrence of every secret replaced by the marker. */
export function scrubText(text: string, secrets: readonly string[]): string {
	let scrubbed = text;
	for (const secret of secrets) {
		if (secret !== "" && scrubbed.includes(secret)) scrubbed = scrubbed.split(secret).join(REDACTED);
	}
	return scrubbed;
}

/**
 * A copy of a JSON value with every secret scrubbed from its strings, keys
 * included. The value itself when there is no secret to scrub.
 */
export function scrubValue(value: unknown, secrets: readonly string[]): unknown {
	if (secrets.length === 0) return value;
	return scrubDeep(value, secrets);
}

function scrubDeep(value: unknown, secrets: readonly string[]): unknown {
	if (typeof value === "string") return scrubText(value, secrets);
	if (Array.isArray(value)) return value.map((item) => scrubDeep(item, secrets));
	if (typeof value === "object" && value !== null) {
		const result: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			// defineProperty, so that a key named __proto__ stays a key.
			Object.defineProperty(result, scrubText(key, secrets), { value: scrubDeep((value as Record<string, unknown>)[key], secrets), enumerable: true, writable: true, configurable: true });
		}
		return result;
	}
	return value;
}

/** A log record with its message and its data scrubbed. */
export function scrubRecord(record: NodeLogRecord, secrets: readonly string[]): NodeLogRecord {
	if (secrets.length === 0) return record;
	return { ...record, message: scrubText(record.message, secrets), data: scrubDeep(record.data, secrets) };
}

/** A result with its output scrubbed, or the reason of a skip. */
export function scrubResult(result: NodeResult, secrets: readonly string[]): NodeResult {
	if (secrets.length === 0) return result;
	if (result.type === "skipped") return { ...result, reason: scrubText(result.reason, secrets) };
	return { ...result, output: scrubDeep(result.output, secrets) };
}

/**
 * An error with its message scrubbed and everything else as it was: the
 * code, the category, the wait it asks for, its class. The error itself when
 * there is no secret to scrub, or nothing of it is a message.
 *
 * Scrubbed before the message is cut to the length an error is stored at,
 * so that the cut cannot leave the beginning of a secret behind.
 */
export function scrubError(error: unknown, secrets: readonly string[]): unknown {
	if (secrets.length === 0) return error;
	if (typeof error === "string") return scrubText(error, secrets);
	if (typeof error !== "object" || error === null) return error;

	const { message } = error as { message?: unknown };
	if (typeof message !== "string") return error;

	// Inherits the error, so what classifies it is still read from it; the message alone is its own.
	const scrubbed = Object.create(error as object) as object;
	Object.defineProperty(scrubbed, "message", { value: scrubText(message, secrets), enumerable: false, writable: true, configurable: true });
	return scrubbed;
}
