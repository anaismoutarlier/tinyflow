import { randomUUID } from "node:crypto";
import { Router, type Request, type RequestHandler } from "express";
import { normalizeAllowedHosts, seal, type SealingKey } from "@tinyflow/credentials";
import type { CredentialRecord, DatabaseClient } from "@tinyflow/database";
import { findCredentialNames } from "@tinyflow/engine";
import {
	CreateCredentialRequestSchema,
	UpdateCredentialRequestSchema,
	WorkflowDefinitionSchema,
	type CredentialInUseDetail,
	type CredentialKind,
	type CredentialListResponse,
	type CredentialMetadata,
	type ValidationIssue,
} from "@tinyflow/schemas";
import type { AuthenticatedRequest } from "./auth.js";
import { ApiError } from "./errors.js";
import { asyncHandler, parseBody, uuidParam } from "./http.js";

export interface CredentialsRouterOptions {
	store: DatabaseClient;
	/** The public key of the pair (decision F26), or null for an installation that has made none. */
	credentialsKey: SealingKey | null;
}

/** The kind of every credential these routes make: a single secret text. The request does not choose it. */
const KIND: CredentialKind = "apiKey";

const userOf = (req: Request): string => (req as AuthenticatedRequest).userId;

/** A credential that does not exist and one that belongs to someone else get this same answer. */
const credentialNotFound = (): ApiError => new ApiError(404, "NOT_FOUND", "Credential not found");

/** Everything a response says about a credential. The record holds no secret, and the ID of the key stays here too. */
function toMetadata(credential: CredentialRecord): CredentialMetadata {
	return {
		id: credential.id,
		name: credential.name,
		kind: credential.kind,
		allowedHosts: credential.allowedHosts,
		createdAt: credential.createdAt.toISOString(),
		updatedAt: credential.updatedAt.toISOString(),
	};
}

/**
 * The hosts of a request the way they are stored and compared (decisions C4,
 * F13): lower case, no port for 443, each once. An entry that is no exact host
 * is the caller's mistake, named by its place in the list.
 */
function storedHosts(entries: string[]): string[] {
	const normalized = normalizeAllowedHosts(entries);
	if (normalized.ok) return normalized.hosts;

	throw new ApiError(
		400,
		"VALIDATION_FAILED",
		"Request body is not valid",
		normalized.problems.map(({ index, problem }) => ({ path: ["allowedHosts", index], message: problem }) satisfies ValidationIssue),
	);
}

/**
 * A user's credentials (decisions C6, C8, C9, F26, F27).
 *
 * The API seals a secret with the public key and stores it. It holds nothing
 * that opens one, and its database role cannot read the sealed column: no
 * route here can answer a secret, and none logs one.
 */
export function createCredentialsRouter({ store, credentialsKey }: CredentialsRouterOptions): Router {
	const router = Router();

	router.param("id", uuidParam);

	// Without a key nothing can be sealed, and what the user sees must not look like a working feature (decision F26).
	const withKey = (handler: (key: SealingKey, ...args: Parameters<RequestHandler>) => unknown): RequestHandler =>
		asyncHandler((req, res, next) => {
			if (credentialsKey === null) {
				throw new ApiError(503, "CREDENTIALS_NOT_CONFIGURED", "Credentials are not set up on this installation: CREDENTIALS_PUBLIC_KEY is not set");
			}
			return handler(credentialsKey, req, res, next);
		});

	router.get(
		"/credentials",
		withKey(async (_key, req, res) => {
			const credentials = await store.listCredentials(userOf(req));

			res.json({ credentials: credentials.map(toMetadata) } satisfies CredentialListResponse);
		}),
	);

	router.post(
		"/credentials",
		withKey(async (key, req, res) => {
			const body = parseBody(CreateCredentialRequestSchema, req.body);
			const allowedHosts = storedHosts(body.allowedHosts);
			const ownerId = userOf(req);

			// The secret is sealed for the row it will be (decision C1), so the ID is chosen here, before the row exists.
			const id = randomUUID();
			const sealed = seal(key, { id, ownerId, name: body.name, kind: KIND, allowedHosts }, { apiKey: body.secret });

			const result = await store.createCredential(ownerId, { id, name: body.name, kind: KIND, allowedHosts, ...sealed });
			if (result.status === "name_taken") {
				throw new ApiError(409, "CREDENTIAL_NAME_TAKEN", `A credential named ${body.name} already exists`);
			}

			res.status(201).json(toMetadata(result.credential));
		}),
	);

	// A new secret, or new hosts with the secret (decision C8). The name stays: workflows refer to it (decision C9).
	router.patch(
		"/credentials/:id",
		withKey(async (key, req, res) => {
			const body = parseBody(UpdateCredentialRequestSchema, req.body);
			const newHosts = body.allowedHosts === undefined ? undefined : storedHosts(body.allowedHosts);
			const ownerId = userOf(req);

			// Sealed for the row as the database holds it at that moment, and for the key the API has now.
			const updated = await store.updateCredential(ownerId, req.params.id, (current) => {
				const allowedHosts = newHosts ?? current.allowedHosts;
				const sealed = seal(key, { id: current.id, ownerId, name: current.name, kind: current.kind, allowedHosts }, { apiKey: body.secret });
				return { allowedHosts, ...sealed };
			});
			if (!updated) {
				throw credentialNotFound();
			}

			res.json(toMetadata(updated));
		}),
	);

	// Refused while the latest published version of a workflow that is not
	// archived names the credential (decision C11); the answer lists those
	// workflows. Older versions, drafts, test runs, and runs under way do not
	// hold it. The names are found as the validator finds them; a stored
	// version that does not read as a definition names none.
	router.delete(
		"/credentials/:id",
		withKey(async (_key, req, res) => {
			const result = await store.deleteCredential(userOf(req), req.params.id, {
				credentialNamesIn: (stored) => {
					const parsed = WorkflowDefinitionSchema.safeParse(stored);
					return parsed.success ? findCredentialNames(parsed.data) : [];
				},
			});
			if (result.status === "not_found") {
				throw credentialNotFound();
			}
			if (result.status === "in_use") {
				const details: CredentialInUseDetail[] = result.workflows;
				const names = result.workflows.map((workflow) => workflow.name).join(", ");
				throw new ApiError(409, "CREDENTIAL_IN_USE", `credentials.${result.name} is named by the latest published version of ${names}. Publish a version without it, or archive the workflow, before deleting it`, details);
			}

			res.status(204).end();
		}),
	);

	return router;
}
