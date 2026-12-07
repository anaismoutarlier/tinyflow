import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { hashPassword } from '@tinyflow/auth';
import { NodeRegistry } from '@tinyflow/engine';
import { registerBuiltinNodes } from '@tinyflow/nodes';
import { createApp } from '../main.js';
import { SESSION_COOKIE, type LoginLimiterLike } from '../auth.js';

interface FakeUser {
  id: string;
  username: string;
  password_hash: string;
}

/**
 * A database that knows the one thing the login asks of it: the function
 * login_lookup of migration 007. The API's role has no privilege on the table
 * of users, so a statement that names the table is refused as PostgreSQL would.
 */
function createFakeDb(users: FakeUser[]) {
  const lookups: unknown[] = [];
  const db = {
    async query(text: string, params?: unknown[]) {
      if (/\busers\b/.test(text)) {
        throw Object.assign(new Error('permission denied for table users'), { code: '42501' });
      }
      if (text.includes('login_lookup($1)')) {
        lookups.push(params?.[0]);
        return {
          rows: users
            .filter((u) => u.username === params?.[0])
            .map(({ id, password_hash }) => ({ id, password_hash }))
        };
      }
      return { rows: [] };
    }
  };
  return { db: db as never, lookups };
}

/** A limiter that answers what the test says and records what it was asked. */
function createFakeLimiter(blockedFor?: number) {
  const calls: string[] = [];
  const limiter: LoginLimiterLike = {
    async attempt(address) {
      calls.push(`attempt ${address}`);
      return blockedFor === undefined ? { allowed: true } : { allowed: false, retryAfterSeconds: blockedFor };
    },
    async succeeded(address) {
      calls.push(`succeeded ${address}`);
    }
  };
  return { limiter, calls };
}

function createFakeSessions() {
  const active = new Map<string, string>();
  let counter = 0;
  return {
    active,
    async create(userId: string) {
      const token = `test-token-${++counter}`;
      active.set(token, userId);
      return { token, expiresAt: new Date(Date.now() + 60_000) };
    },
    async validate(token: string) {
      if (token === 'explode') {
        throw new Error('sensitive internal driver detail');
      }
      return active.get(token) ?? null;
    },
    async destroy(token: string) {
      active.delete(token);
    }
  };
}

let adminHash: string;
beforeAll(async () => {
  adminHash = await hashPassword('correct-password');
});

interface MakeAppOptions {
  /** 'default' leaves the choice to the app, as main.ts does when it is given no setting. */
  secureCookies?: boolean | 'default';
  /** Seconds the limiter tells every login to wait. Left out, it allows every login. */
  blockedFor?: number;
  trustProxy?: number | string[];
}

function makeApp(options: MakeAppOptions = {}) {
  const sessions = createFakeSessions();
  const { db, lookups } = createFakeDb([{ id: 'user-1', username: 'admin', password_hash: adminHash }]);
  const { limiter, calls: limiterCalls } = createFakeLimiter(options.blockedFor);
  const registry = registerBuiltinNodes(new NodeRegistry());
  const secureCookies = options.secureCookies === 'default' ? {} : { secureCookies: options.secureCookies ?? false };
  const app = createApp({
    db,
    store: {} as never,
    sessions,
    registry,
    loginLimiter: limiter,
    ...secureCookies,
    ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy })
  });
  return { app, sessions, lookups, limiterCalls };
}

describe('POST /auth/login', () => {
  it('sets an httpOnly lax session cookie and never returns the token in the body', async () => {
    const { app } = makeApp();
    const res = await request(app)
      .post('/auth/login')
      .send({ username: 'admin', password: 'correct-password' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: 'user-1' });

    const cookie = res.headers['set-cookie']?.[0] ?? '';
    expect(cookie).toContain(`${SESSION_COOKIE}=`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).not.toContain('Secure');
    expect(JSON.stringify(res.body)).not.toContain('test-token');
  });

  it('marks the cookie Secure when secureCookies is on', async () => {
    const { app } = makeApp({ secureCookies: true });
    const res = await request(app)
      .post('/auth/login')
      .send({ username: 'admin', password: 'correct-password' });
    expect(res.headers['set-cookie']?.[0]).toContain('Secure');
  });

  it('returns identical generic 401s for wrong password and unknown user', async () => {
    const { app } = makeApp();
    const wrongPassword = await request(app)
      .post('/auth/login')
      .send({ username: 'admin', password: 'nope' });
    const unknownUser = await request(app)
      .post('/auth/login')
      .send({ username: 'ghost', password: 'nope' });

    expect(wrongPassword.status).toBe(401);
    expect(unknownUser.status).toBe(401);
    expect(wrongPassword.body).toEqual(unknownUser.body);
    expect(wrongPassword.body).toEqual({ error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' });
  });

  it('rejects malformed bodies with 400', async () => {
    const { app } = makeApp();
    const res = await request(app).post('/auth/login').send({ username: 'admin' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'username and password are required', code: 'VALIDATION_FAILED' });
  });
});

describe('the session cookie over HTTPS', () => {
  it('is Secure when the app is given no setting', async () => {
    const { app } = makeApp({ secureCookies: 'default' });
    const res = await request(app)
      .post('/auth/login')
      .send({ username: 'admin', password: 'correct-password' });

    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']?.[0]).toMatch(/; Secure/);
  });

  it('is cleared with the attributes it was set with, so that the browser drops it', async () => {
    const { app } = makeApp({ secureCookies: 'default' });
    const logout = await request(app).post('/auth/logout').set('Cookie', `${SESSION_COOKIE}=whatever`);

    expect(logout.headers['set-cookie']?.[0]).toMatch(/; Secure/);
    expect(logout.headers['set-cookie']?.[0]).toContain('HttpOnly');
  });

  it('is not Secure only when that is switched off', async () => {
    const { app } = makeApp({ secureCookies: false });
    const res = await request(app)
      .post('/auth/login')
      .send({ username: 'admin', password: 'correct-password' });
    expect(res.headers['set-cookie']?.[0]).not.toContain('Secure');
  });
});

describe('the limit on failed logins', () => {
  const login = (app: ReturnType<typeof makeApp>['app'], password: string) =>
    request(app).post('/auth/login').send({ username: 'admin', password });

  it('asks the limiter before it looks at the user, and tells it when the login was right', async () => {
    const { app, limiterCalls } = makeApp();

    expect((await login(app, 'correct-password')).status).toBe(200);

    expect(limiterCalls).toHaveLength(2);
    const address = limiterCalls[0].replace('attempt ', '');
    expect(address).toMatch(/127\.0\.0\.1|::1/);
    expect(limiterCalls).toEqual([`attempt ${address}`, `succeeded ${address}`]);
  });

  it('leaves a failed login counted', async () => {
    const { app, limiterCalls } = makeApp();

    expect((await login(app, 'nope')).status).toBe(401);
    expect((await request(app).post('/auth/login').send({ username: 'ghost', password: 'nope' })).status).toBe(401);

    expect(limiterCalls).toHaveLength(2);
    expect(limiterCalls.every((call) => call.startsWith('attempt '))).toBe(true);
  });

  it('answers 429 with Retry-After when the limiter refuses', async () => {
    const { app } = makeApp({ blockedFor: 42 });
    const res = await login(app, 'nope');

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('42');
    expect(res.body).toEqual({ error: 'Too many failed logins from this address. Try again later.', code: 'RATE_LIMITED' });
  });

  it('refuses before the user is looked up and the password checked, the right password included', async () => {
    const { app, lookups, sessions, limiterCalls } = makeApp({ blockedFor: 42 });
    await login(app, 'nope'); // the first request of an app pays for setting it up
    const started = Date.now();
    const res = await login(app, 'correct-password');
    const elapsed = Date.now() - started;

    expect(res.status).toBe(429);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(lookups).toEqual([]);
    expect(sessions.active.size).toBe(0);
    expect(limiterCalls).toHaveLength(2);
    // A bcrypt comparison alone takes longer than this.
    expect(elapsed).toBeLessThan(150);
  });

  it('does not count a request that is no login attempt', async () => {
    const { app, limiterCalls } = makeApp({ blockedFor: 42 });

    const malformed = await request(app).post('/auth/login').send({ username: 'admin' });
    expect(malformed.status).toBe(400);
    expect((await request(app).post('/auth/logout')).status).toBe(200);
    expect((await request(app).get('/auth/me')).status).toBe(401);

    expect(limiterCalls).toEqual([]);
  });

  it('answers 500 and creates no session when the limiter fails', async () => {
    const sessions = createFakeSessions();
    const { db, lookups } = createFakeDb([{ id: 'user-1', username: 'admin', password_hash: adminHash }]);
    const loginLimiter: LoginLimiterLike = {
      async attempt() {
        throw new Error('sensitive internal driver detail');
      },
      async succeeded() {}
    };
    const app = createApp({ db, store: {} as never, sessions, registry: registerBuiltinNodes(new NodeRegistry()), loginLimiter });

    const res = await login(app, 'correct-password');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
    expect(lookups).toEqual([]);
    expect(sessions.active.size).toBe(0);
  });
});

describe('the address a login is counted for', () => {
  const loginFrom = (app: ReturnType<typeof makeApp>['app'], forwardedFor: string) =>
    request(app).post('/auth/login').set('X-Forwarded-For', forwardedFor).send({ username: 'admin', password: 'nope' });

  it('is the one that connected when no proxy is trusted: the header is only what the client says', async () => {
    const { app, limiterCalls } = makeApp();
    await loginFrom(app, '203.0.113.9');

    expect(limiterCalls).toHaveLength(1);
    expect(limiterCalls[0]).not.toContain('203.0.113.9');
    expect(limiterCalls[0]).toMatch(/127\.0\.0\.1|::1/);
  });

  it('is the one the proxy saw when one proxy is trusted', async () => {
    const { app, limiterCalls } = makeApp({ trustProxy: 1 });
    await loginFrom(app, '203.0.113.9');

    expect(limiterCalls).toEqual(['attempt 203.0.113.9']);
  });

  it('is the last one the proxy added, whatever the client wrote in front of it', async () => {
    const { app, limiterCalls } = makeApp({ trustProxy: 1 });
    await loginFrom(app, '198.51.100.1, 203.0.113.9');

    expect(limiterCalls).toEqual(['attempt 203.0.113.9']);
  });

  it('is found behind proxies that are trusted by address', async () => {
    const { app, limiterCalls } = makeApp({ trustProxy: ['loopback', '10.0.0.0/8'] });
    await loginFrom(app, '198.51.100.1, 203.0.113.9, 10.1.2.3');

    expect(limiterCalls).toEqual(['attempt 203.0.113.9']);
  });

  it('cannot be configured with something that is no address', () => {
    expect(() => makeApp({ trustProxy: ['not-an-address'] })).toThrow(/invalid IP address/);
  });
});

describe('session-protected routes', () => {
  it('rejects requests without a cookie', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/api/node-types');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Authentication required', code: 'UNAUTHENTICATED' });

    const me = await request(app).get('/auth/me');
    expect(me.status).toBe(401);
    expect(me.body).toEqual({ error: 'Authentication required', code: 'UNAUTHENTICATED' });
  });

  it('accepts requests with a valid session cookie', async () => {
    const { app } = makeApp();
    const login = await request(app)
      .post('/auth/login')
      .send({ username: 'admin', password: 'correct-password' });
    const cookie = login.headers['set-cookie'][0];

    const res = await request(app).get('/api/node-types').set('Cookie', cookie);
    expect(res.status).toBe(200);

    const me = await request(app).get('/auth/me').set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ userId: 'user-1' });
  });

  it('rejects an invalid session token', async () => {
    const { app } = makeApp();
    const res = await request(app)
      .get('/api/node-types')
      .set('Cookie', `${SESSION_COOKIE}=not-a-real-token`);
    expect(res.status).toBe(401);
  });
});

describe('POST /auth/logout', () => {
  it('destroys the session and clears the cookie', async () => {
    const { app, sessions } = makeApp();
    const login = await request(app)
      .post('/auth/login')
      .send({ username: 'admin', password: 'correct-password' });
    const cookie = login.headers['set-cookie'][0];
    expect(sessions.active.size).toBe(1);

    const logout = await request(app).post('/auth/logout').set('Cookie', cookie);
    expect(logout.status).toBe(200);
    expect(sessions.active.size).toBe(0);
    expect(logout.headers['set-cookie']?.[0]).toMatch(/tinyflow_session=;|Expires=Thu, 01 Jan 1970/);

    const after = await request(app).get('/api/node-types').set('Cookie', cookie);
    expect(after.status).toBe(401);
  });
});

describe('removed bootstrap route', () => {
  it('no longer exposes POST /bootstrap', async () => {
    const { app } = makeApp();
    const res = await request(app)
      .post('/bootstrap')
      .send({ username: 'evil', password: 'evil-password' });
    expect(res.status).toBe(404);
  });
});

describe('error handling', () => {
  it('returns a generic 500 without leaking internals', async () => {
    const { app } = makeApp();
    const res = await request(app)
      .get('/api/node-types')
      .set('Cookie', `${SESSION_COOKIE}=explode`);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
    expect(res.text).not.toContain('sensitive internal driver detail');
  });
});
