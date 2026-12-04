import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { hashPassword } from '@tinyflow/auth';
import { NodeRegistry } from '@tinyflow/engine';
import { registerBuiltinNodes } from '@tinyflow/nodes';
import { createApp } from '../main.js';
import { SESSION_COOKIE } from '../auth.js';

interface FakeUser {
  id: string;
  username: string;
  password_hash: string;
}

function createFakeDb(users: FakeUser[]) {
  return {
    async query(text: string, params?: unknown[]) {
      if (text.includes('FROM users')) {
        return { rows: users.filter((u) => u.username === params?.[0]) };
      }
      return { rows: [] };
    }
  } as never;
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

function makeApp(options: { secureCookies?: boolean } = {}) {
  const sessions = createFakeSessions();
  const db = createFakeDb([{ id: 'user-1', username: 'admin', password_hash: adminHash }]);
  const registry = registerBuiltinNodes(new NodeRegistry());
  const app = createApp({ db, store: {} as never, sessions, registry, secureCookies: options.secureCookies ?? false });
  return { app, sessions };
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
