import type { Express } from "express";
import { readSealingKey, type SealingKey } from "@tinyflow/credentials";
import { generateKeyPair, readOpeningKey, type OpeningKey } from "@tinyflow/credentials/open";
import type { DatabaseClient, WebhookLimits } from "@tinyflow/database";
import { seedUser, type TestDatabase } from "@tinyflow/database/testing";
import { NodeRegistry } from "@tinyflow/engine";
import { registerBuiltinNodes, type HttpRequestNodeOptions } from "@tinyflow/nodes";
import type { NodeKind, WorkflowDefinition, WorkflowEdge, WorkflowNode } from "@tinyflow/schemas";
import { SESSION_COOKIE, type LoginLimiterLike, type SessionLike } from "../auth.js";
import { createApp } from "../main.js";

/** A valid node/edge/workflow id for the number `n`. */
export const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const USER_ID = id(700);

/** `Cookie` header of a session the test app accepts. */
export const SESSION = `${SESSION_COOKIE}=valid-session`;

/** A limiter that lets every login through. For tests of everything but the limit. */
export const allowEveryLogin: LoginLimiterLike = {
	async attempt() {
		return { allowed: true };
	},
	async succeeded() {},
};

export interface TestApp {
	app: Express;
	registry: NodeRegistry;
}

export interface TestAppOptions {
	/** The key the app seals credentials for. Without one it has none, like an installation that never made a key pair. */
	credentialsKey?: SealingKey | null;
	/** In place of the store the app would get. */
	store?: DatabaseClient;
	/** The users of another test app, signed in to this one as well: the same user before two apps. Only `makeDatabaseTestApp` reads it. */
	users?: { alice: TestUser; bob: TestUser };
	/** The limits on runs a webhook starts (decision F10). The app's defaults when left out. */
	webhookLimits?: WebhookLimits;
}

/** A key pair for credentials, as the wizard prints it, and both halves read. Only a test has the half that opens. */
export interface CredentialTestKeys {
	publicKey: string;
	privateKey: string;
	sealing: SealingKey;
	opening: OpeningKey;
}

/** Makes a key pair. Once per test file: an RSA key of this size takes a moment. */
export function makeCredentialKeys(): CredentialTestKeys {
	const pair = generateKeyPair();
	return { ...pair, sealing: readSealingKey(pair.publicKey), opening: readOpeningKey(pair.privateKey) };
}

/**
 * The app as `main.ts` builds it, with the real node registry, one signed-in
 * user, and a database that answers every query with no rows. For requests
 * that are answered before a workflow or a run is looked up.
 */
export function makeTestApp(nodeOptions?: HttpRequestNodeOptions, options: TestAppOptions = {}): TestApp {
	const registry = registerBuiltinNodes(new NodeRegistry(), nodeOptions);
	const sessions: SessionLike = {
		async create() {
			return { token: "valid-session", expiresAt: new Date(Date.now() + 60_000) };
		},
		async validate(token) {
			return token === "valid-session" ? USER_ID : null;
		},
		async destroy() {},
	};
	const db = { query: async () => ({ rows: [] }) } as never;
	// A request that gets as far as the store fails (500), which is what a test using this app should see.
	const store = options.store ?? ({} as never);

	return { app: createApp({ db, store, sessions, registry, loginLimiter: allowEveryLogin, credentialsKey: options.credentialsKey, webhookLimits: options.webhookLimits }), registry };
}

export interface TestUser {
	id: string;
	/** `Cookie` header of this user's session. */
	cookie: string;
}

export interface DatabaseTestApp extends TestApp {
	alice: TestUser;
	bob: TestUser;
}

/**
 * The app on a real database (decision P1), with two signed-in users, so that
 * a test can ask for one user's workflow as the other. Each call adds two
 * users to the test database, unless it is handed the users of another app.
 *
 * The app is connected as the API's role and has that role's grants only, as
 * in production; the users are seeded as the owner of the tables, which the
 * API cannot do.
 */
export async function makeDatabaseTestApp(t: TestDatabase, options: TestAppOptions = {}): Promise<DatabaseTestApp> {
	const registry = registerBuiltinNodes(new NodeRegistry());
	const users = new Map<string, string>();
	const signIn = async (name: string): Promise<TestUser> => {
		const token = `session-of-${name}`;
		const userId = await seedUser(t.pool);
		users.set(token, userId);
		return { id: userId, cookie: `${SESSION_COOKIE}=${token}` };
	};
	const sessions: SessionLike = {
		async create() {
			throw new Error("The test app signs its users in itself");
		},
		async validate(token) {
			return users.get(token) ?? null;
		},
		async destroy() {},
	};

	const known = (user: TestUser): TestUser => {
		users.set(user.cookie.slice(SESSION_COOKIE.length + 1), user.id);
		return user;
	};

	const alice = options.users ? known(options.users.alice) : await signIn("alice");
	const bob = options.users ? known(options.users.bob) : await signIn("bob");

	const store = options.store ?? t.api.db;

	return { app: createApp({ db: t.api.pool, store, sessions, registry, loginLimiter: allowEveryLogin, credentialsKey: options.credentialsKey, webhookLimits: options.webhookLimits }), registry, alice, bob };
}

/** A node with the id `id(n)`. The default config is one every built-in node accepts except `set` and `ifElse`. */
export function node(n: number, kind: NodeKind, extra: Partial<WorkflowNode> = {}): WorkflowNode {
	return { id: id(n), kind, config: {}, position: { x: 0, y: 0 }, ...extra };
}

/** An edge with the id `id(500 + n)`, between the `default` ports unless told otherwise. */
export function edge(n: number, from: number, to: number, ports: { from?: string; to?: string } = {}): WorkflowEdge {
	return {
		id: id(500 + n),
		from: { nodeId: id(from), port: ports.from ?? "default" },
		to: { nodeId: id(to), port: ports.to ?? "default" },
	};
}

export function definition(nodes: WorkflowNode[], edges: WorkflowEdge[]): WorkflowDefinition {
	return { schemaVersion: 1, id: id(900), version: 0, nodes, edges };
}
