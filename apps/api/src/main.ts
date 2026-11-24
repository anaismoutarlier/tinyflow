import express, { Express, NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import { Pool } from 'pg';
import { pathToFileURL } from 'node:url';
import { SessionStore } from '@tinyflow/auth';
import { createAuthRouter, requireAuth, SessionLike } from './auth.js';

export interface AppOptions {
  db: Pool;
  sessions: SessionLike;
  secureCookies?: boolean;
}

/**
 * Main API server.
 * Handles workflow management, run execution, and inspection.
 * Admin creation happens in the setup wizard (apps/cli), not over HTTP.
 */
export function createApp({ db, sessions, secureCookies = false }: AppOptions): Express {
  const app = express();

  // Middleware
  app.use(express.json());
  app.use(cookieParser());

  // Health check
  app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  app.use(createAuthRouter(db, sessions, { secureCookies }));

  const auth = requireAuth(sessions);

  // Workflow endpoints (TODO: implement)
  app.get('/api/workflows', auth, (req, res) => {
    res.json({ workflows: [] });
  });

  app.post('/api/workflows', auth, (req, res) => {
    res.json({ id: 'wf-1', name: 'Example' });
  });

  // Run endpoints (TODO: implement)
  app.get('/api/runs/:runId', auth, (req, res) => {
    res.json({ id: req.params.runId, status: 'running' });
  });

  app.post('/api/workflows/:id/runs', auth, (req, res) => {
    res.json({ runId: 'run-1', status: 'queued' });
  });

  // Central error handler: log details server-side, never leak them to clients
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    console.error('Unhandled error:', err);
    res.status(500).json({ error: 'Internal server error' });
  });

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

  const app = createApp({ db, sessions, secureCookies });
  const port = parseInt(process.env.PORT || '3000', 10);

  app.listen(port, () => {
    console.log(`✓ API server listening on http://localhost:${port}`);
  });
}
