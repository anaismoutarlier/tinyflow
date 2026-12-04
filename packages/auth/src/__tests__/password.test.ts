import { describe, it, expect } from 'vitest';
import { hashPassword, verifyPassword, DUMMY_PASSWORD_HASH } from '../password.js';

describe('hashPassword', () => {
  it('produces a bcrypt hash at cost 12', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(hash).toMatch(/^\$2[aby]\$12\$/);
  });

  it('salts each hash: hashing the same password twice differs', async () => {
    const first = await hashPassword('same-password');
    const second = await hashPassword('same-password');
    expect(first).not.toEqual(second);
  });

  it('rejects an empty password', async () => {
    await expect(hashPassword('')).rejects.toThrow(/empty/i);
  });
});

describe('verifyPassword', () => {
  it('round-trips a hashed password', async () => {
    const hash = await hashPassword('s3cret-passphrase');
    expect(await verifyPassword('s3cret-passphrase', hash)).toBe(true);
  });

  it('fails on a wrong password', async () => {
    const hash = await hashPassword('s3cret-passphrase');
    expect(await verifyPassword('wrong-passphrase', hash)).toBe(false);
  });
});

describe('DUMMY_PASSWORD_HASH', () => {
  it('is a valid bcrypt hash that matches no real password', async () => {
    expect(DUMMY_PASSWORD_HASH).toMatch(/^\$2[aby]\$12\$/);
    expect(await verifyPassword('password', DUMMY_PASSWORD_HASH)).toBe(false);
    expect(await verifyPassword('', DUMMY_PASSWORD_HASH)).toBe(false);
  });
});
