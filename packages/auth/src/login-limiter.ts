import type { Pool, PoolClient } from 'pg';

export const LOGIN_MAX_FAILURES = 10;
export const LOGIN_WINDOW_SECONDS = 15 * 60;

export interface LoginLimiterOptions {
  /** Failed logins an address may have inside the window. Default 10. */
  maxFailures?: number;
  /** Length of the window, in seconds. Default 900 (15 minutes). */
  windowSeconds?: number;
}

export type LoginAttempt = { allowed: true } | { allowed: false; retryAfterSeconds: number };

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive whole number, got ${value}`);
  }
  return value;
}

/**
 * Limits failed logins per client address, counted in the `login_failures`
 * table so that the limit holds across restarts and across several API
 * processes.
 *
 * Counted per address and not per username: with one admin, a limit per
 * username would let anyone lock the admin out by guessing wrong on purpose.
 * The price is that an attacker with many addresses gets the limit once per
 * address.
 *
 * Every login calls `attempt` before the password is checked. That records
 * the attempt as a failure, so that logins arriving at the same time cannot
 * pass the limit together; a login that turns out right calls `succeeded`,
 * which forgets the failures of its address.
 */
export class LoginLimiter {
  private maxFailures: number;
  private windowSeconds: number;

  constructor(
    private pool: Pool,
    options: LoginLimiterOptions = {}
  ) {
    this.maxFailures = positiveInteger('maxFailures', options.maxFailures ?? LOGIN_MAX_FAILURES);
    this.windowSeconds = positiveInteger('windowSeconds', options.windowSeconds ?? LOGIN_WINDOW_SECONDS);
  }

  /**
   * Says whether a login from `address` may be checked now, and counts it if
   * so. A refused attempt is not counted: asking again does not extend the wait.
   */
  async attempt(address: string): Promise<LoginAttempt> {
    return this.locked(async (client) => {
      await client.query('DELETE FROM login_failures WHERE failed_at <= now() - make_interval(secs => $1)', [this.windowSeconds]);

      // The oldest failure is the next to leave the window, and with it the address is below the limit again.
      const counted = await client.query<{ failures: number; retry_after: number | null }>(
        `SELECT count(*)::int AS failures,
                ceil(extract(epoch FROM min(failed_at) + make_interval(secs => $2) - now()))::int AS retry_after
         FROM login_failures
         WHERE address = $1`,
        [address, this.windowSeconds]
      );
      const { failures, retry_after: retryAfter } = counted.rows[0];
      if (failures >= this.maxFailures) {
        return { allowed: false, retryAfterSeconds: Math.max(1, retryAfter ?? this.windowSeconds) };
      }

      await client.query('INSERT INTO login_failures (address) VALUES ($1)', [address]);
      return { allowed: true };
    });
  }

  /** Forgets the failures of `address`, the attempt that just turned out right among them. */
  async succeeded(address: string): Promise<void> {
    await this.locked(async (client) => {
      await client.query('DELETE FROM login_failures WHERE address = $1', [address]);
    });
  }

  /**
   * One transaction under one lock for the whole table. Counting and adding
   * must not interleave for an address, and with a single lock the deletes of
   * two logins can never wait for each other's rows. Held for a few
   * statements; the password check happens outside it.
   */
  private async locked<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('tinyflow_login'))");
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}
