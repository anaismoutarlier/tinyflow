/**
 * The kinds of credential (decision F27). There is one, `apiKey`.
 *
 * A kind says what is sealed: its document. Another kind is another entry
 * here, and another value of `CredentialKindSchema`; the envelope, the table,
 * and the routes stay as they are.
 */

import { CredentialSecretSchema, type CredentialKind } from "@tinyflow/schemas";
import { z } from "zod";

export interface CredentialKindDefinition<Document> {
	/** What is sealed for a credential of this kind. */
	document: z.ZodType<Document>;
	/** The values of a document that must not appear in what a step stores (decision F30). */
	secrets(document: Document): string[];
}

const ApiKeyDocumentSchema = z.object({ apiKey: CredentialSecretSchema }).strict();

/** One secret, sent the way the workflow writes it: `Bearer {{ credentials.<name> }}`, or alone in a header. */
export type ApiKeyDocument = z.infer<typeof ApiKeyDocumentSchema>;

const apiKey: CredentialKindDefinition<ApiKeyDocument> = {
	document: ApiKeyDocumentSchema,
	secrets: (document) => [document.apiKey],
};

/** One entry for each value of `CredentialKindSchema`. */
export const CREDENTIAL_KINDS = { apiKey } satisfies Record<CredentialKind, unknown>;

/** What `open` gives back: the document of the credential's kind. */
export type CredentialDocument = ApiKeyDocument;

/** The definition of a kind, or undefined for a kind there is no entry for. */
export function kindDefinition(kind: string): CredentialKindDefinition<CredentialDocument> | undefined {
	return Object.prototype.hasOwnProperty.call(CREDENTIAL_KINDS, kind) ? CREDENTIAL_KINDS[kind as CredentialKind] : undefined;
}
