import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { SessionStore, SESSION_DURATION_MS } from '../session-store.js';

interface Call {
  text: string;
  params?: unknown[];
}

/**
 * A pool that records what is asked of it and answers with what the test
 * says. The store calls one function of migration 007 per method; what the
 * functions do with a token is tested with a real PostgreSQL, in
 * packages/database (migration-007.test.ts) and apps/api (login.test.ts).
 */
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

/** The API's role has no privilege on the table: a statement that names it is refused. */
function expectNoStatementOnTheTable(calls: Call[]) {
  for (const call of calls) {
    expect(call.text).not.toMatch(/\b(FROM|INTO|UPDATE)\s+sessions\b/i);
  }
}

describe('SessionStore.create', () => {
  it('returns a random token but hands only its sha256 hash to session_create', async () => {
    const { pool, calls } = createFakePool();
    const store = new SessionStore(pool);

    const before = Date.now();
    const { token, expiresAt } = await store.create('user-123');

    expect(token).toMatch(/^[0-9a-f]{64}$/);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.text).toMatch(/\bsession_create\(\$1, \$2, \$3\)/);
    // raw token must never reach the database
    expect(call.params).not.toContain(token);
    // the user, the hash, the expiry: the function makes the user the owner
    expect(call.params).toEqual(['user-123', sha256(token), expiresAt]);
    expectNoStatementOnTheTable(calls);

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

  it('uses the duration it was given', async () => {
    const { pool, calls } = createFakePool();
    const store = new SessionStore(pool, 60_000);

    const before = Date.now();
    const { expiresAt } = await store.create('user-123');

    expect(Math.abs(expiresAt.getTime() - (before + 60_000))).toBeLessThan(5000);
    expect(calls[0].params?.[2]).toBe(expiresAt);
  });
});

describe('SessionStore.validate', () => {
  it('returns the user id session_validate answers with, asking by token hash', async () => {
    const { pool, calls } = createFakePool({ rows: [{ user_id: 'user-123' }], rowCount: 1 });
    const store = new SessionStore(pool);

    const token = 'a'.repeat(64);
    expect(await store.validate(token)).toBe('user-123');

    expect(calls).toHaveLength(1);
    expect(calls[0].text).toMatch(/\bsession_validate\(\$1\)/);
    // the hash and nothing else: whether the session has expired is decided
    // in the database, by its clock
    expect(calls[0].params).toEqual([sha256(token)]);
    expectNoStatementOnTheTable(calls);
  });

  it('returns null for an unknown or expired token: the function answers with one row that holds no user', async () => {
    const { pool } = createFakePool({ rows: [{ user_id: null }], rowCount: 1 });
    const store = new SessionStore(pool);
    expect(await store.validate('b'.repeat(64))).toBeNull();
  });

  it('returns null when there is no row at all', async () => {
    const { pool } = createFakePool({ rows: [] });
    const store = new SessionStore(pool);
    expect(await store.validate('b'.repeat(64))).toBeNull();
  });
});

describe('SessionStore.destroy', () => {
  it('ends the session through session_destroy, by token hash', async () => {
    const { pool, calls } = createFakePool({ rows: [{ session_destroy: '' }], rowCount: 1 });
    const store = new SessionStore(pool);

    const token = 'c'.repeat(64);
    expect(await store.destroy(token)).toBeUndefined();

    expect(calls).toHaveLength(1);
    expect(calls[0].text).toMatch(/\bsession_destroy\(\$1\)/);
    expect(calls[0].params).toEqual([sha256(token)]);
    expectNoStatementOnTheTable(calls);
  });
});

describe('SessionStore.deleteExpired', () => {
  it('reports the count sessions_delete_expired answers with', async () => {
    const { pool, calls } = createFakePool({ rows: [{ deleted: 3 }], rowCount: 1 });
    const store = new SessionStore(pool);

    expect(await store.deleteExpired()).toBe(3);

    expect(calls).toHaveLength(1);
    expect(calls[0].text).toMatch(/\bsessions_delete_expired\(\)/);
    expect(calls[0].params ?? []).toEqual([]);
    expectNoStatementOnTheTable(calls);
  });

  it('reports zero when nothing had expired', async () => {
    const { pool } = createFakePool({ rows: [{ deleted: 0 }], rowCount: 1 });
    expect(await new SessionStore(pool).deleteExpired()).toBe(0);
  });
});
