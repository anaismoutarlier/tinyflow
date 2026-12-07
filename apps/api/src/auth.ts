import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import type { Pool } from 'pg';
import { verifyPassword, DUMMY_PASSWORD_HASH } from '@tinyflow/auth';
import { sendError } from './errors.js';

export const SESSION_COOKIE = 'tinyflow_session';

/**
 * The subset of @tinyflow/auth's SessionStore the API depends on,
 * kept narrow so tests can inject an in-memory fake.
 */
export interface SessionLike {
  create(userId: string): Promise<{ token: string; expiresAt: Date }>;
  validate(token: string): Promise<string | null>;
  destroy(token: string): Promise<void>;
}

export interface AuthenticatedRequest extends Request {
  userId: string;
}

/**
 * The subset of @tinyflow/auth's LoginLimiter the API depends on.
 * `attempt` is asked before a password is checked and counts the login as a
 * failure; `succeeded` takes that back when the login turned out right.
 */
export interface LoginLimiterLike {
  attempt(address: string): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>;
  succeeded(address: string): Promise<void>;
}

export interface AuthOptions {
  loginLimiter: LoginLimiterLike;
  /** Marks the session cookie Secure, so that it is sent over HTTPS only. Default true. */
  secureCookies?: boolean;
}

function baseCookieOptions(secure: boolean) {
  return { httpOnly: true, sameSite: 'lax' as const, secure, path: '/' };
}

export function requireAuth(sessions: SessionLike): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const token = req.cookies?.[SESSION_COOKIE] as string | undefined;
      const userId = token ? await sessions.validate(token) : null;
      if (!userId) {
        sendError(res, 401, 'UNAUTHENTICATED', 'Authentication required');
        return;
      }
      (req as AuthenticatedRequest).userId = userId;
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function createAuthRouter(
  db: Pool,
  sessions: SessionLike,
  options: AuthOptions
): Router {
  const router = Router();
  const secure = options.secureCookies ?? true;
  const limiter = options.loginLimiter;

  router.post('/auth/login', async (req, res, next) => {
    try {
      const { username, password } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof username !== 'string' || typeof password !== 'string') {
        sendError(res, 400, 'VALIDATION_FAILED', 'username and password are required');
        return;
      }

      // The limit is per client address (req.ip follows the "trust proxy"
      // setting). It is asked first: an address over the limit costs neither
      // a user lookup nor a bcrypt comparison, and learns nothing about the
      // password it sent.
      const address = req.ip ?? 'unknown';
      const attempt = await limiter.attempt(address);
      if (!attempt.allowed) {
        res.set('Retry-After', String(attempt.retryAfterSeconds));
        sendError(res, 429, 'RATE_LIMITED', 'Too many failed logins from this address. Try again later.');
        return;
      }

      // The API's role cannot read the table of users. It asks the function
      // of migration 007, which answers for the one name it is given.
      const result = await db.query<{ id: string; password_hash: string }>(
        'SELECT id, password_hash FROM login_lookup($1)',
        [username]
      );
      const user = result.rows[0];

      // Always run a bcrypt compare so unknown usernames take as long as
      // wrong passwords, then answer both with the same generic 401.
      const valid = await verifyPassword(password, user?.password_hash ?? DUMMY_PASSWORD_HASH);
      if (!user || !valid) {
        sendError(res, 401, 'INVALID_CREDENTIALS', 'Invalid credentials');
        return;
      }

      await limiter.succeeded(address);
      const { token, expiresAt } = await sessions.create(user.id);
      res.cookie(SESSION_COOKIE, token, { ...baseCookieOptions(secure), expires: expiresAt });
      res.json({ userId: user.id });
    } catch (error) {
      next(error);
    }
  });

  router.post('/auth/logout', async (req, res, next) => {
    try {
      const token = req.cookies?.[SESSION_COOKIE] as string | undefined;
      if (token) {
        await sessions.destroy(token);
      }
      res.clearCookie(SESSION_COOKIE, baseCookieOptions(secure));
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.get('/auth/me', requireAuth(sessions), (req, res) => {
    res.json({ userId: (req as AuthenticatedRequest).userId });
  });

  return router;
}
