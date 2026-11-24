import bcrypt from 'bcryptjs';

/**
 * bcrypt cost factor. 12 keeps verification around a few hundred ms —
 * slow enough to resist offline brute force, fast enough for login.
 */
export const BCRYPT_COST = 12;

/**
 * Hash of a random throwaway value, compared against when a login names an
 * unknown user so the response time matches a real verification and
 * usernames can't be enumerated by timing.
 */
export const DUMMY_PASSWORD_HASH = '$2b$12$NuUgsr3hCU.suOkuqkXNY.95q/VnYrM9LDGC1E.fdlKjJzZr249N6';

export async function hashPassword(password: string): Promise<string> {
  if (password.length === 0) {
    throw new Error('Password must not be empty');
  }
  return bcrypt.hash(password, BCRYPT_COST);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}
