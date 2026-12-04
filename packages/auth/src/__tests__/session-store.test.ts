import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { SessionStore, SESSION_DURATION_MS } from '../session-store.js';

interface Call {
  text: string;
  params?: unknown[];
}

function createFakePool(result: { rows?: unknown[]; rowCount?: number } = {}) {
  const calls: Call[] = [];
  const pool = {
    async query(text: string, params?: unknown[]) {
      calls.push({ text, params });
      return { rows: result.rows ?? [], rowCount: result.rowCount ?? 0 };
    }
  };
  return { pool: pool as never, calls };
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

describe('SessionStore.create', () => {
  it('returns a random token but stores only its sha256 hash, self-owned', async () => {
    const { pool, calls } = createFakePool();
    const store = new SessionStore(pool);

    const before = Date.now();
    const { token, expiresAt } = await store.create('user-123');

    expect(token).toMatch(/^[0-9a-f]{64}$/);

    expect(calls).toHaveLength(1);
    const insert = calls[0];
    expect(insert.text).toContain('INSERT INTO sessions');
    // raw token must never reach the database
    expect(insert.params).not.toContain(token);
    expect(insert.params).toContain(sha256(token));
    // single admin owns their own session: owner_id = user_id via $1
    expect(insert.params?.[0]).toBe('user-123');

    const expectedExpiry = before + SESSION_DURATION_MS;
    expect(Math.abs(expiresAt.getTime() - expectedExpiry)).toBeLessThan(5000);
  });

  it('generates a different token every time', async () => {
    const { pool } = createFakePool();
    const store = new SessionStore(pool);
    const a = await store.create('user-123');
    const b = await store.create('user-123');
    expect(a.token).not.toEqual(b.token);
  });
});

describe('SessionStore.validate', () => {
  it('returns the user id for a live session, querying by token hash', async () => {
    const { pool, calls } = createFakePool({ rows: [{ user_id: 'user-123' }], rowCount: 1 });
    const store = new SessionStore(pool);

    const token = 'a'.repeat(64);
    expect(await store.validate(token)).toBe('user-123');

    const query = calls[0];
    expect(query.params).toEqual([sha256(token)]);
    // expiry must be enforced in SQL, not in JS
    expect(query.text).toMatch(/expires_at\s*>\s*now\(\)/i);
  });

  it('returns null for an unknown or expired token', async () => {
    const { pool } = createFakePool({ rows: [] });
    const store = new SessionStore(pool);
    expect(await store.validate('b'.repeat(64))).toBeNull();
  });
});

describe('SessionStore.destroy', () => {
  it('deletes the session by token hash', async () => {
    const { pool, calls } = createFakePool();
    const store = new SessionStore(pool);

    const token = 'c'.repeat(64);
    await store.destroy(token);

    expect(calls[0].text).toContain('DELETE FROM sessions');
    expect(calls[0].params).toEqual([sha256(token)]);
  });
});

describe('SessionStore.deleteExpired', () => {
  it('deletes expired sessions and reports the count', async () => {
    const { pool, calls } = createFakePool({ rowCount: 3 });
    const store = new SessionStore(pool);

    expect(await store.deleteExpired()).toBe(3);
    expect(calls[0].text).toMatch(/DELETE FROM sessions/);
    expect(calls[0].text).toMatch(/expires_at\s*<=\s*now\(\)/i);
  });
});
