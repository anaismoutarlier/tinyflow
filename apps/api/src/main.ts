import express, { Express, Router } from 'express';
import cookieParser from 'cookie-parser';
import { Pool } from 'pg';
import { pathToFileURL } from 'node:url';
import { SessionStore } from '@tinyflow/auth';
import { DatabaseClient } from '@tinyflow/database';
import { NodeRegistry } from '@tinyflow/engine';
import { registerBuiltinNodes } from '@tinyflow/nodes';
import { createAuthRouter, requireAuth, SessionLike } from './auth.js';
import { errorHandler } from './errors.js';
import { jsonBody, notFound, requireJsonBody } from './http.js';
import { createNodeTypesRouter } from './nodeTypes.js';
import { createRunsRouter } from './runs.js';
import { createWorkflowsRouter } from './workflows.js';

export interface AppOptions {
  db: Pool;
  /** Workflows, drafts and runs are read and written through this. */
  store: DatabaseClient;
  sessions: SessionLike;
  /** The node implementations workflows are validated against and the catalog is built from. */
  registry: NodeRegistry;
  secureCookies?: boolean;
}

/** A login body is a username and a password. */
const AUTH_BODY_LIMIT_BYTES = 10 * 1024;

/**
 * Main API server.
 * Handles workflow management, run execution, and inspection.
 * Admin creation happens in the setup wizard (apps/cli), not over HTTP.
 */
export function createApp({ db, store, sessions, registry, secureCookies = false }: AppOptions): Express {
  const app = express();

  app.use(cookieParser());

  // Health check
  app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  // Everything under /api needs a session. The check comes first, so that a
  // caller without one learns nothing else: its body is not read, and an
  // unknown route is answered like a known one.
  const api = Router();
  api.use(requireAuth(sessions));
  api.use(requireJsonBody);
  api.use(jsonBody());
  api.use(createNodeTypesRouter(registry));
  api.use(createWorkflowsRouter({ registry, store }));
  api.use(createRunsRouter({ store }));
  app.use('/api', api);

  app.use('/auth', requireJsonBody, jsonBody(AUTH_BODY_LIMIT_BYTES));
  app.use(createAuthRouter(db, sessions, { secureCookies }));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

// CLI entry point
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL is not set. Copy .env.example to .env or run the setup wizard first.');
    process.exit(1);
  }

  const db = new Pool({ connectionString });
  const sessions = new SessionStore(db);
  const secureCookies = process.env.COOKIE_SECURE
    ? process.env.COOKIE_SECURE === 'true'
    : process.env.NODE_ENV === 'production';

  const registry = registerBuiltinNodes(new NodeRegistry());

  const app = createApp({ db, store: new DatabaseClient(db), sessions, registry, secureCookies });
  const port = parseInt(process.env.PORT || '3000', 10);

  app.listen(port, () => {
    console.log(`✓ API server listening on http://localhost:${port}`);
  });
}
