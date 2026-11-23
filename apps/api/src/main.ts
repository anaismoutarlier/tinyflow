import express, { Express } from 'express';
import { Pool } from 'pg';
import { setupBootstrap, SessionManager } from './bootstrap.js';

/**
 * Main API server.
 * Handles workflow management, run execution, and inspection.
 */
export function createApp(db: Pool): { app: Express; sessionManager: SessionManager } {
  const app = express();

  // Middleware
  app.use(express.json());

  // Setup bootstrap and get session manager
  const sessionManager = setupBootstrap(app, db);

  // Workflow endpoints (TODO: implement)
  app.get('/api/workflows', sessionManager.middleware(), (req, res) => {
    res.json({ workflows: [] });
  });

  app.post('/api/workflows', sessionManager.middleware(), (req, res) => {
    res.json({ id: 'wf-1', name: 'Example' });
  });

  // Run endpoints (TODO: implement)
  app.get('/api/runs/:runId', sessionManager.middleware(), (req, res) => {
    res.json({ id: req.params.runId, status: 'running' });
  });

  app.post('/api/workflows/:id/runs', sessionManager.middleware(), (req, res) => {
    res.json({ runId: 'run-1', status: 'queued' });
  });

  return { app, sessionManager };
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}`) {
  const connectionString = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/tinyflow';
  const db = new Pool({ connectionString });

  const { app } = createApp(db);
  const port = parseInt(process.env.PORT || '3000', 10);

  app.listen(port, () => {
    console.log(`✓ API server listening on http://localhost:${port}`);
    console.log(`📝 To create admin user: POST /bootstrap with { username, password }`);
  });
}
