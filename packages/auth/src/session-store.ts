import crypto from 'node:crypto';
import type { Pool } from 'pg';

export const SESSION_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Database-backed session store. The cookie value is a 32-byte random token;
 * only its SHA-256 hash is persisted, so a leaked sessions table doesn't
 * yield usable credentials.
 */
export class SessionStore {
  constructor(
    private pool: Pool,
    private durationMs: number = SESSION_DURATION_MS
  ) {}

  async create(userId: string): Promise<{ token: string; expiresAt: Date }> {
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + this.durationMs);
    await this.pool.query(
      `INSERT INTO sessions (owner_id, user_id, token_hash, expires_at)
       VALUES ($1, $1, $2, $3)`,
      [userId, hashToken(token), expiresAt]
    );
    return { token, expiresAt };
  }

  async validate(token: string): Promise<string | null> {
    const result = await this.pool.query<{ user_id: string }>(
      `UPDATE sessions
       SET last_seen_at = now()
       WHERE token_hash = $1 AND expires_at > now()
       RETURNING user_id`,
      [hashToken(token)]
    );
    return result.rows[0]?.user_id ?? null;
  }

  async destroy(token: string): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
  }

  async deleteExpired(): Promise<number> {
    const result = await this.pool.query('DELETE FROM sessions WHERE expires_at <= now()');
    return result.rowCount ?? 0;
  }
}
