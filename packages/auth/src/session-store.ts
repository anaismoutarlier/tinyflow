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
 *
 * Every method calls one function of migration 007. The role the API
 * connects as has no privilege on the sessions table itself: it reaches a
 * session only when it holds the token, and the database decides by its own
 * clock whether the session has expired.
 */
export class SessionStore {
  constructor(
    private pool: Pool,
    private durationMs: number = SESSION_DURATION_MS
  ) {}

  async create(userId: string): Promise<{ token: string; expiresAt: Date }> {
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + this.durationMs);
    await this.pool.query('SELECT session_create($1, $2, $3)', [userId, hashToken(token), expiresAt]);
    return { token, expiresAt };
  }

  async validate(token: string): Promise<string | null> {
    const result = await this.pool.query<{ user_id: string | null }>(
      'SELECT session_validate($1) AS user_id',
      [hashToken(token)]
    );
    return result.rows[0]?.user_id ?? null;
  }

  async destroy(token: string): Promise<void> {
    await this.pool.query('SELECT session_destroy($1)', [hashToken(token)]);
  }

  async deleteExpired(): Promise<number> {
    const result = await this.pool.query<{ deleted: number }>('SELECT sessions_delete_expired() AS deleted');
    return result.rows[0]?.deleted ?? 0;
  }
}
