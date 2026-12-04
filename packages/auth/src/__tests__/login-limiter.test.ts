import { describe, it, expect } from 'vitest';
import { LoginLimiter, LOGIN_MAX_FAILURES, LOGIN_WINDOW_SECONDS } from '../login-limiter.js';

interface Call {
  text: string;
  params?: unknown[];
}

/**
 * A pool that hands out one client, records what is asked of it, and answers
 * the count of an address with what the test says. How the statements behave
 * in PostgreSQL is tested with a real one in apps/api (login.test.ts).
 */
function createFakePool(options: { failures?: number; retryAfter?: number | null; failOn?: string } = {}) {
  const calls: Call[] = [];
  let connected = 0;
  let released = 0;
  const client = {
    async query(text: string, params?: unknown[]) {
      calls.push({ text, params });
      if (options.failOn && text.includes(options.failOn)) throw new Error(`refused: ${options.failOn}`);
      if (text.includes('count(*)')) {
        return { rows: [{ failures: options.failures ?? 0, retry_after: options.retryAfter ?? null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {
      released += 1;
    }
  };
  const pool = {
    async connect() {
      connected += 1;
      return client;
    }
  };
  const kinds = () =>
    calls.map(({ text }) => {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*$/.test(text)) return text.trim();
      if (text.includes('pg_advisory_xact_lock')) return 'lock';
      if (text.includes('count(*)')) return 'count';
      if (text.includes('INSERT INTO login_failures')) return 'insert';
      if (text.includes('DELETE FROM login_failures') && text.includes('address')) return 'forget';
      if (text.includes('DELETE FROM login_failures')) return 'prune';
      return text;
    });
  const find = (fragment: string) => calls.find(({ text }) => text.includes(fragment));
  return { pool: pool as never, calls, kinds, find, connections: () => ({ connected, released }) };
}

describe('LoginLimiter defaults', () => {
  it('allows ten failures in fifteen minutes', () => {
    expect(LOGIN_MAX_FAILURES).toBe(10);
    expect(LOGIN_WINDOW_SECONDS).toBe(15 * 60);
  });

  it('counts with the defaults when given no options', async () => {
    const atLimit = createFakePool({ failures: 10, retryAfter: 30 });
    expect(await new LoginLimiter(atLimit.pool).attempt('203.0.113.7')).toEqual({ allowed: false, retryAfterSeconds: 30 });

    const below = createFakePool({ failures: 9 });
    expect(await new LoginLimiter(below.pool).attempt('203.0.113.7')).toEqual({ allowed: true });
    expect(below.find('DELETE FROM login_failures')?.params).toEqual([15 * 60]);
  });

  it.each([
    ['maxFailures', { maxFailures: 0 }],
    ['maxFailures', { maxFailures: 2.5 }],
    ['maxFailures', { maxFailures: Number.NaN }],
    ['windowSeconds', { windowSeconds: 0 }],
    ['windowSeconds', { windowSeconds: -60 }],
    ['windowSeconds', { windowSeconds: Number.POSITIVE_INFINITY }]
  ])('refuses a %s that is not a positive whole number: %j', (name, options) => {
    expect(() => new LoginLimiter(createFakePool().pool, options)).toThrow(new RegExp(name));
  });
});

describe('LoginLimiter.attempt', () => {
  it('records the attempt before the password is checked, in one transaction under one lock', async () => {
    const fake = createFakePool({ failures: 2 });
    const limiter = new LoginLimiter(fake.pool, { maxFailures: 5, windowSeconds: 60 });

    expect(await limiter.attempt('203.0.113.7')).toEqual({ allowed: true });

    expect(fake.kinds()).toEqual(['BEGIN', 'lock', 'prune', 'count', 'insert', 'COMMIT']);
    expect(fake.find('INSERT INTO login_failures')?.params).toEqual(['203.0.113.7']);
    expect(fake.connections()).toEqual({ connected: 1, released: 1 });
  });

  it('forgets what is older than the window, and counts the address inside it', async () => {
    const fake = createFakePool();
    await new LoginLimiter(fake.pool, { maxFailures: 5, windowSeconds: 60 }).attempt('203.0.113.7');

    const prune = fake.calls[fake.kinds().indexOf('prune')];
    expect(prune.text).not.toContain('address');
    expect(prune.params).toEqual([60]);

    const count = fake.find('count(*)');
    expect(count?.text).toContain('WHERE address = $1');
    expect(count?.params).toEqual(['203.0.113.7', 60]);
  });

  it('allows the attempt that reaches the limit and refuses the next one', async () => {
    const last = createFakePool({ failures: 4 });
    expect(await new LoginLimiter(last.pool, { maxFailures: 5 }).attempt('203.0.113.7')).toEqual({ allowed: true });

    const next = createFakePool({ failures: 5, retryAfter: 42 });
    expect(await new LoginLimiter(next.pool, { maxFailures: 5 }).attempt('203.0.113.7')).toEqual({ allowed: false, retryAfterSeconds: 42 });
  });

  it('does not count a refused attempt, so that asking again does not extend the wait', async () => {
    const fake = createFakePool({ failures: 7, retryAfter: 42 });
    await new LoginLimiter(fake.pool, { maxFailures: 5 }).attempt('203.0.113.7');

    expect(fake.kinds()).toEqual(['BEGIN', 'lock', 'prune', 'count', 'COMMIT']);
    expect(fake.connections()).toEqual({ connected: 1, released: 1 });
  });

  it.each([
    [0, 1],
    [-3, 1],
    [null, 60]
  ])('never says to try again in less than a second (database says %s)', async (retryAfter, expected) => {
    const fake = createFakePool({ failures: 5, retryAfter });
    const result = await new LoginLimiter(fake.pool, { maxFailures: 5, windowSeconds: 60 }).attempt('203.0.113.7');
    expect(result).toEqual({ allowed: false, retryAfterSeconds: expected });
  });

  it('rolls back, gives the connection back, and passes the error on when a statement fails', async () => {
    const fake = createFakePool({ failOn: 'INSERT INTO login_failures' });
    const limiter = new LoginLimiter(fake.pool);

    await expect(limiter.attempt('203.0.113.7')).rejects.toThrow('refused: INSERT INTO login_failures');

    expect(fake.kinds()).toEqual(['BEGIN', 'lock', 'prune', 'count', 'insert', 'ROLLBACK']);
    expect(fake.connections()).toEqual({ connected: 1, released: 1 });
  });

  it('passes on the first error when the rollback fails as well', async () => {
    const fake = createFakePool({ failOn: 'L' }); // every statement: BEGIN has no L, the lock does
    await expect(new LoginLimiter(fake.pool).attempt('203.0.113.7')).rejects.toThrow('refused: L');
    expect(fake.connections()).toEqual({ connected: 1, released: 1 });
  });
});

describe('LoginLimiter.succeeded', () => {
  it('forgets the failures of the address, under the same lock', async () => {
    const fake = createFakePool();
    await new LoginLimiter(fake.pool).succeeded('203.0.113.7');

    expect(fake.kinds()).toEqual(['BEGIN', 'lock', 'forget', 'COMMIT']);
    expect(fake.find('DELETE FROM login_failures')?.params).toEqual(['203.0.113.7']);
    expect(fake.connections()).toEqual({ connected: 1, released: 1 });
  });

  it('uses the lock of attempt', async () => {
    const attempt = createFakePool();
    const succeeded = createFakePool();
    await new LoginLimiter(attempt.pool).attempt('203.0.113.7');
    await new LoginLimiter(succeeded.pool).succeeded('203.0.113.7');

    expect(succeeded.find('pg_advisory_xact_lock')?.text).toBe(attempt.find('pg_advisory_xact_lock')?.text);
  });

  it('rolls back and gives the connection back when the statement fails', async () => {
    const fake = createFakePool({ failOn: 'DELETE FROM login_failures' });

    await expect(new LoginLimiter(fake.pool).succeeded('203.0.113.7')).rejects.toThrow('refused');

    expect(fake.kinds()).toEqual(['BEGIN', 'lock', 'forget', 'ROLLBACK']);
    expect(fake.connections()).toEqual({ connected: 1, released: 1 });
  });
});
