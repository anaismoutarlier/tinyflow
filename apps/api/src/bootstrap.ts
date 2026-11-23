import express from 'express';
import { Pool, Client } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';

/**
 * Bootstrap handler for initial admin user creation.
 * On first run, creates a single admin user that becomes the only login.
 */
export class BootstrapHandler {
  constructor(private db: Pool) {}

  /**
   * Check if system has been initialized.
   */
  async isInitialized(): Promise<boolean> {
    const result = await this.db.query('SELECT COUNT(*) as count FROM users');
    const row = result.rows[0] as { count: string };
    return parseInt(row.count, 10) > 0;
  }

  /**
   * Create the initial admin user.
   * Generates and returns a session token.
   */
  async createAdminUser(username: string, password: string): Promise<{ userId: string; token: string }> {
    if (await this.isInitialized()) {
      throw new Error('System already initialized');
    }

    // Hash password with bcrypt-like approach (use actual bcrypt in production)
    const passwordHash = crypto.createHash('sha256').update(password).digest('hex');
    const userId = uuidv4();
    const token = crypto.randomBytes(32).toString('hex');

    // Create user and session in transaction
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');

      // Create admin user (self-owned)
      await client.query(
        'INSERT INTO users (id, owner_id, username, password_hash, created_at) VALUES ($1, $1, $2, $3, NOW())',
        [userId, username, passwordHash]
      );

      // Store session token (in production, use a sessions table)
      // For now, we'll use an in-memory session store in the API
      await client.query('COMMIT');

      return { userId, token };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

/**
 * Session middleware for protecting endpoints.
 */
export class SessionManager {
  private sessions: Map<string, { userId: string; expiresAt: Date }> = new Map();

  createSession(userId: string, durationMs: number = 7 * 24 * 60 * 60 * 1000): string {
    const token = crypto.randomBytes(32).toString('hex');
    this.sessions.set(token, {
      userId,
      expiresAt: new Date(Date.now() + durationMs)
    });
    return token;
  }

  validateSession(token: string): string | null {
    const session = this.sessions.get(token);
    if (!session) return null;

    if (session.expiresAt < new Date()) {
      this.sessions.delete(token);
      return null;
    }

    return session.userId;
  }

  middleware() {
    return (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const token = req.headers.authorization?.replace('Bearer ', '');

      if (!token) {
        return res.status(401).json({ error: 'Missing authorization token' });
      }

      const userId = this.validateSession(token);
      if (!userId) {
        return res.status(401).json({ error: 'Invalid or expired token' });
      }

      (req as any).userId = userId;
      next();
    };
  }
}

/**
 * Set up bootstrap endpoint and session middleware.
 */
export function setupBootstrap(app: express.Express, db: Pool): SessionManager {
  const bootstrapHandler = new BootstrapHandler(db);
  const sessionManager = new SessionManager();

  // Bootstrap endpoint - create admin user
  app.post('/bootstrap', async (req, res) => {
    try {
      const isInitialized = await bootstrapHandler.isInitialized();
      if (isInitialized) {
        return res.status(400).json({ error: 'System already initialized' });
      }

      const { username, password } = req.body as { username?: string; password?: string };
      if (!username || !password) {
        return res.status(400).json({ error: 'Missing username or password' });
      }

      const { userId, token } = await bootstrapHandler.createAdminUser(username, password);
      const sessionToken = sessionManager.createSession(userId);

      res.json({
        message: 'Admin user created successfully',
        userId,
        token: sessionToken
      });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // Health check
  app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  return sessionManager;
}
