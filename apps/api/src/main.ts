import express, { Express, Router } from 'express';
import cookieParser from 'cookie-parser';
import { Pool } from 'pg';
import { pathToFileURL } from 'node:url';
import { LoginLimiter, SessionStore } from '@tinyflow/auth';
import type { SealingKey } from '@tinyflow/credentials';
import { DatabaseClient, checkRole, resolveConnectionString, type WebhookLimits } from '@tinyflow/database';
import { NodeRegistry } from '@tinyflow/engine';
import { registerBuiltinNodes } from '@tinyflow/nodes';
import { createAuthRouter, requireAuth, LoginLimiterLike, SessionLike } from './auth.js';
import { allowedPrivateHostsFrom, credentialsKeyFrom, secureCookiesFrom, trustProxyFrom, webhookLimitsFrom } from './config.js';
import { createCredentialsRouter } from './credentials.js';
import { errorHandler } from './errors.js';
import { createHooksRouter } from './hooks.js';
import { jsonBody, notFound, requireJsonBody } from './http.js';
import { createNodeTypesRouter } from './nodeTypes.js';
import { createRunsRouter } from './runs.js';
import { createWebhooksRouter } from './webhooks.js';
import { createWorkflowsRouter } from './workflows.js';

export interface AppOptions {
  db: Pool;
  /** Workflows, drafts and runs are read and written through this. */
  store: DatabaseClient;
  sessions: SessionLike;
  /** The node implementations workflows are validated against and the catalog is built from. */
  registry: NodeRegistry;
  /** Counts failed logins per client address and says when an address has had too many. */
  loginLimiter: LoginLimiterLike;
  /** Marks the session cookie Secure. Default true; false is for plain HTTP on localhost. */
  secureCookies?: boolean;
  /**
   * The proxies believed when they name the client's address: how many, or
   * which (Express's "trust proxy"). Default false: the address of a client
   * is the one that connected.
   */
  trustProxy?: false | number | string[];
  /**
   * The public key credentials are sealed with (decision F26). Default null:
   * no key pair was made, and the credential routes answer 503.
   */
  credentialsKey?: SealingKey | null;
  /** The limits on runs a webhook starts, per workflow (decision F10). Default: 60 a minute, 100 unfinished. */
  webhookLimits?: WebhookLimits;
}

/** A login body is a username and a password. */
const AUTH_BODY_LIMIT_BYTES = 10 * 1024;

/**
 * Main API server.
 * Handles workflow management, run execution, and inspection.
 * Admin creation happens in the setup wizard (apps/cli), not over HTTP.
 */
export function createApp({
  db,
  store,
  sessions,
  registry,
  loginLimiter,
  secureCookies = true,
  trustProxy = false,
  credentialsKey = null,
  webhookLimits
}: AppOptions): Express {
  const app = express();

  app.set('trust proxy', trustProxy);

  app.use(cookieParser());

  // Health check
  app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  // The receiver of webhook requests has no session: a request arrives with a
  // token (decision F33). It comes before the router below, with a body parser
  // of its own that keeps the raw body for the signature.
  app.use('/api/hooks', createHooksRouter({ store, registry, limits: webhookLimits }));

  // Everything under /api needs a session. The check comes first, so that a
  // caller without one learns nothing else: its body is not read, and an
  // unknown route is answered like a known one.
  const api = Router();
  api.use(requireAuth(sessions));
  api.use(requireJsonBody);
  api.use(jsonBody());
  api.use(createNodeTypesRouter(registry));
  api.use(createWorkflowsRouter({ registry, store }));
  api.use(createWebhooksRouter({ store }));
  api.use(createRunsRouter({ store }));
  api.use(createCredentialsRouter({ store, credentialsKey }));
  app.use('/api', api);

  app.use('/auth', requireJsonBody, jsonBody(AUTH_BODY_LIMIT_BYTES));
  app.use(createAuthRouter(db, sessions, { loginLimiter, secureCookies }));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

// CLI entry point
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The API's own role (tinyflow_api) when the setup wizard has given it a
  // password; the role of DATABASE_URL otherwise, which is warned about below.
  const connectionString = resolveConnectionString(process.env, 'API_DATABASE_URL');
  if (!connectionString) {
    console.error('API_DATABASE_URL is not set, and neither is DATABASE_URL. Copy .env.example to .env or run the setup wizard first.');
    process.exit(1);
  }

  let secureCookies: boolean;
  let trustProxy: false | number | string[];
  let allowedPrivateHosts: string[];
  let credentialsKey: SealingKey | null;
  let webhookLimits: WebhookLimits;
  try {
    secureCookies = secureCookiesFrom(process.env);
    trustProxy = trustProxyFrom(process.env);
    allowedPrivateHosts = allowedPrivateHostsFrom(process.env);
    credentialsKey = credentialsKeyFrom(process.env);
    webhookLimits = webhookLimitsFrom(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }

  const db = new Pool({ connectionString });
  const sessions = new SessionStore(db);
  const loginLimiter = new LoginLimiter(db);
  // The API executes no node. It knows the worker's exceptions so that a workflow which calls one of them passes validation (decision F47).
  const registry = registerBuiltinNodes(new NodeRegistry(), { allowedPrivateHosts });

  const app = createApp({ db, store: new DatabaseClient(db), sessions, registry, loginLimiter, secureCookies, trustProxy, credentialsKey, webhookLimits });
  const port = parseInt(process.env.PORT || '3000', 10);

  app.listen(port, () => {
    console.log(`✓ API server listening on http://localhost:${port}`);
    if (!secureCookies) {
      console.warn('! COOKIE_SECURE=false: the session cookie is sent over plain HTTP. For localhost only.');
    }
    if (allowedPrivateHosts.length > 0) {
      console.warn(`! HTTP_ALLOWED_PRIVATE_HOSTS is set: a workflow that calls ${allowedPrivateHosts.join(', ')} can be published.`);
    }
    if (credentialsKey === null) {
      console.warn('! CREDENTIALS_PUBLIC_KEY is not set: credentials cannot be stored. Make a key pair with the credentials-keygen command of the setup service.');
    } else {
      console.log(`✓ Credentials are sealed for the key ${credentialsKey.keyId}`);
    }
  });

  // Asked once: a role that can do more than the API needs, or that is shown no row of a table it works on, is reported, not refused.
  checkRole(db)
    .then((warnings) => warnings.forEach((warning) => console.warn(`! ${warning}`)))
    .catch((error) => console.warn(`! Could not check the database role: ${error instanceof Error ? error.message : error}`));
}
