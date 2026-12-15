import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { readSealingKey, seal, type SealingKey } from '@tinyflow/credentials';
import { generateKeyPair, open, readOpeningKey, type OpeningKey } from '@tinyflow/credentials/open';
import { createTestDatabase, seedUser, type TestDatabase } from '@tinyflow/database/testing';
import { commandOf } from '../commands.js';
import { runCredentialsKeygen, runCredentialsReseal } from '../credentials.js';
import type { PoolLike } from '../setup.js';

// The re-sealing is tested against a real PostgreSQL. Those tests are skipped
// unless TEST_DATABASE_URL points at a disposable server.
const url = process.env.TEST_DATABASE_URL;

interface KeyPair {
  publicKey: string;
  privateKey: string;
  sealing: SealingKey;
  opening: OpeningKey;
}

function makeKeys(): KeyPair {
  const pair = generateKeyPair();
  return { ...pair, sealing: readSealingKey(pair.publicKey), opening: readOpeningKey(pair.privateKey) };
}

describe('commandOf', () => {
  it('is the setup wizard when no command is named, with its options or without', () => {
    expect(commandOf([])).toBe('setup');
    expect(commandOf(['--non-interactive'])).toBe('setup');
  });

  it('knows the two commands for credentials', () => {
    expect(commandOf(['credentials-keygen'])).toBe('credentials-keygen');
    expect(commandOf(['credentials-reseal'])).toBe('credentials-reseal');
  });

  it.each(['credentials', 'keygen', 'Credentials-Keygen', 'credentials-keygen '])('knows no command %j, and does not run the wizard in its place', (word) => {
    expect(commandOf([word])).toBeNull();
  });
});

// Decisions F9 and F26.
describe('credentials-keygen', () => {
  function keygen() {
    const out: string[] = [];
    const notes: string[] = [];
    const exitCode = runCredentialsKeygen({ out: (line) => out.push(line), note: (line) => notes.push(line) });
    return { exitCode, out, notes };
  }
  const valueOf = (line: string, variable: string): string => {
    expect(line.startsWith(`${variable}=`)).toBe(true);
    return line.slice(variable.length + 1);
  };

  it('prints two lines for .env and nothing else: the public key, then the private key', () => {
    const { exitCode, out } = keygen();

    expect(exitCode).toBe(0);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatch(/^CREDENTIALS_PUBLIC_KEY=[A-Za-z0-9+/]+={0,2}$/);
    expect(out[1]).toMatch(/^CREDENTIALS_PRIVATE_KEY=[A-Za-z0-9+/]+={0,2}$/);
  });

  it('prints a pair: what is sealed with the first line opens with the second', () => {
    const { out } = keygen();
    const sealing = readSealingKey(valueOf(out[0], 'CREDENTIALS_PUBLIC_KEY'));
    const opening = readOpeningKey(valueOf(out[1], 'CREDENTIALS_PRIVATE_KEY'));
    const identity = { id: randomUUID(), ownerId: randomUUID(), name: 'stripe_live', kind: 'apiKey' as const, allowedHosts: ['api.stripe.com'] };

    expect(opening.keyId).toBe(sealing.keyId);
    expect(open(opening, identity, seal(sealing, identity, { apiKey: 'sk_live_51Hq8dK2eZvKYlo2C' }))).toEqual({ apiKey: 'sk_live_51Hq8dK2eZvKYlo2C' });
  });

  it('makes another pair each time', () => {
    expect(keygen().out[0]).not.toBe(keygen().out[0]);
  });

  it('says beside the two lines which service gets which key, and repeats neither key there', () => {
    const { out, notes } = keygen();
    const said = notes.join('\n');

    expect(said).toMatch(/CREDENTIALS_PUBLIC_KEY.*API/s);
    expect(said).toMatch(/CREDENTIALS_PRIVATE_KEY.*worker/s);
    expect(said).toMatch(/written nowhere|writes nothing|not written/i);
    expect(said).not.toContain(valueOf(out[0], 'CREDENTIALS_PUBLIC_KEY'));
    expect(said).not.toContain(valueOf(out[1], 'CREDENTIALS_PRIVATE_KEY'));
  });
});

interface CredentialRow {
  id: string;
  owner_id: string;
  kind: 'apiKey';
  name: string;
  allowed_hosts: string[];
  key_id: string;
  encrypted_secret: Buffer;
  created_at: Date;
  updated_at: Date;
}

// Decision F26: a new pair of keys, and every stored secret sealed for it.
describe.skipIf(!url)('credentials-reseal', () => {
  let t: TestDatabase;
  let alice: string;
  let bob: string;
  let oldKeys: KeyPair;
  let newKeys: KeyPair;

  const rows = async (): Promise<CredentialRow[]> => (await t.pool.query<CredentialRow>('SELECT * FROM credentials ORDER BY name, owner_id')).rows;
  const identityOf = (row: CredentialRow) => ({ id: row.id, ownerId: row.owner_id, name: row.name, kind: row.kind, allowedHosts: row.allowed_hosts });
  const opened = (key: OpeningKey, row: CredentialRow) => open(key, identityOf(row), { keyId: row.key_id, encryptedSecret: row.encrypted_secret });

  /** A credential as the API stores it, sealed for `key`. */
  async function stored(ownerId: string, name: string, secret: string, key: SealingKey = oldKeys.sealing, allowedHosts: string[] = ['api.example.com']): Promise<string> {
    const id = randomUUID();
    const sealed = seal(key, { id, ownerId, name, kind: 'apiKey', allowedHosts }, { apiKey: secret });
    const result = await t.api.db.createCredential(ownerId, { id, name, kind: 'apiKey', allowedHosts, ...sealed });
    expect(result.status).toBe('created');
    return id;
  }

  /** Runs the command on a pool. The pool it is handed is the test's: its end is counted, not carried out. */
  async function reseal(env: Record<string, string | undefined>, pool: Pool = t.pool) {
    const logged: string[] = [];
    const errors: string[] = [];
    const urls: string[] = [];
    let ended = 0;
    const exitCode = await runCredentialsReseal({
      env,
      createPool: (connectionString) => {
        urls.push(connectionString);
        return {
          connect: () => pool.connect(),
          query: (text: string, params?: unknown[]) => pool.query(text, params),
          end: async () => {
            ended++;
          }
        } as unknown as PoolLike;
      },
      log: (line) => logged.push(line),
      error: (line) => errors.push(line)
    });
    return { exitCode, logged, errors, urls, ended: () => ended, said: [...logged, ...errors].join('\n') };
  }
  const env = (): Record<string, string> => ({
    DATABASE_URL: 'postgresql://owner@db/tinyflow',
    CREDENTIALS_OLD_PRIVATE_KEY: oldKeys.privateKey,
    CREDENTIALS_NEW_PUBLIC_KEY: newKeys.publicKey
  });

  beforeAll(async () => {
    t = await createTestDatabase(url as string);
    alice = await seedUser(t.pool);
    bob = await seedUser(t.pool);
    oldKeys = makeKeys();
    newKeys = makeKeys();
  });

  afterAll(async () => {
    await t?.destroy();
  });

  beforeEach(async () => {
    await t.pool.query('DELETE FROM credentials');
  });

  it('seals every credential of every user for the new key: each opens with the new private key, and the old one no longer opens it', async () => {
    await stored(alice, 'stripe_live', 'secret-of-alice-1');
    await stored(alice, 'github', 'secret-of-alice-2', oldKeys.sealing, ['api.github.com', 'uploads.github.com:8443']);
    await stored(bob, 'stripe_live', 'secret-of-bob');

    const result = await reseal(env());

    expect(result.exitCode).toBe(0);
    const after = await rows();
    expect(after.map((row) => opened(newKeys.opening, row).apiKey)).toEqual(['secret-of-alice-2', ...(alice < bob ? ['secret-of-alice-1', 'secret-of-bob'] : ['secret-of-bob', 'secret-of-alice-1'])]);
    for (const row of after) {
      expect(row.key_id).toBe(newKeys.sealing.keyId);
      expect(() => opened(oldKeys.opening, row)).toThrow(expect.objectContaining({ code: 'CREDENTIAL_KEY_MISMATCH' }));
    }
    expect(result.logged.join('\n')).toMatch(/3 credentials/);
    expect(result.logged.join('\n')).toContain(newKeys.sealing.keyId);
  });

  it('connects with DATABASE_URL, as the role that owns the tables, and closes what it opened', async () => {
    await stored(alice, 'stripe_live', 'secret-of-alice-1');

    const result = await reseal({ ...env(), API_DATABASE_URL: 'postgresql://api@db/tinyflow' });

    expect(result.urls).toEqual(['postgresql://owner@db/tinyflow']);
    expect(result.ended()).toBe(1);
  });

  it('changes the key and the sealed secret of a row and nothing else, not the time the secret was last replaced either', async () => {
    await stored(alice, 'stripe_live', 'secret-of-alice-1', oldKeys.sealing, ['api.stripe.com', 'files.stripe.com:8443']);
    const [before] = await rows();

    await reseal(env());

    const [after] = await rows();
    expect(after).toEqual({ ...before, key_id: newKeys.sealing.keyId, encrypted_secret: expect.any(Buffer) });
    expect(after.encrypted_secret.equals(before.encrypted_secret)).toBe(false);
  });

  it('leaves a credential that is sealed for the new key as it is, so that it can be run again, and after the API has the new key', async () => {
    await stored(alice, 'before_the_new_key', 'secret-of-alice-1');
    await stored(alice, 'since_the_new_key', 'secret-of-alice-2', newKeys.sealing);
    const untouched = (await rows()).find((row) => row.name === 'since_the_new_key');

    const first = await reseal(env());
    const second = await reseal(env());

    expect([first.exitCode, second.exitCode]).toEqual([0, 0]);
    expect(first.logged.join('\n')).toMatch(/1 credential\b.*1 (was|were) already/s);
    expect(second.logged.join('\n')).toMatch(/2 (was|were) already/);
    const after = await rows();
    expect(after.find((row) => row.name === 'since_the_new_key')).toEqual(untouched);
    expect(after.map((row) => opened(newKeys.opening, row).apiKey)).toEqual(['secret-of-alice-1', 'secret-of-alice-2']);
  });

  it('finds nothing to do on a database without credentials', async () => {
    const result = await reseal(env());

    expect(result.exitCode).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.logged.join('\n')).toMatch(/no credentials?/i);
  });

  describe('when a credential does not open with the old key', () => {
    it('changes none: the ones before it and after it stay sealed for the old key', async () => {
      await stored(alice, 'a_first', 'secret-of-alice-1');
      const third = makeKeys();
      const strangerId = await stored(alice, 'b_of_a_third_key', 'secret-of-alice-2', third.sealing);
      await stored(bob, 'c_last', 'secret-of-bob');
      const before = await rows();

      const result = await reseal(env());

      expect(result.exitCode).toBe(1);
      expect(await rows()).toEqual(before);
      expect(result.errors.join('\n')).toContain(`${strangerId}: CREDENTIAL_KEY_MISMATCH`);
      expect(result.errors.join('\n')).toMatch(/1 credential did not open/);
      expect(result.errors.join('\n')).toMatch(/nothing was changed/i);
      expect(result.ended()).toBe(1);
    });

    it('names every such credential, also one whose row was changed after it was sealed', async () => {
      const renamedId = await stored(alice, 'renamed', 'secret-of-alice-1');
      const movedId = await stored(alice, 'moved', 'secret-of-alice-2');
      await stored(bob, 'intact', 'secret-of-bob');
      await t.pool.query("UPDATE credentials SET name = 'renamed_behind_the_api' WHERE id = $1", [renamedId]);
      await t.pool.query("UPDATE credentials SET allowed_hosts = ARRAY['evil.example.com'] WHERE id = $1", [movedId]);
      const before = await rows();

      const result = await reseal(env());

      expect(result.exitCode).toBe(1);
      expect(await rows()).toEqual(before);
      const said = result.errors.join('\n');
      expect(said).toContain(`${renamedId}: CREDENTIAL_UNREADABLE`);
      expect(said).toContain(`${movedId}: CREDENTIAL_UNREADABLE`);
      expect(said).toMatch(/2 credentials/);
    });
  });

  it('holds every credential from the moment it reads them until it has written them', async () => {
    const id = await stored(alice, 'stripe_live', 'secret-of-alice-1');
    const seen: unknown[] = [];
    // A pool whose connection asks, from another connection, for the row before each statement that writes.
    const watched = {
      connect: async () => {
        const client = await t.pool.connect();
        return {
          query: async (text: string, params?: unknown[]) => {
            if (/^\s*UPDATE/i.test(text)) {
              seen.push(await t.pool.query('SELECT id FROM credentials WHERE id = $1 FOR SHARE NOWAIT', [id]).then(() => 'free', (err: { code?: string }) => err.code));
            }
            return client.query(text, params);
          },
          release: () => client.release()
        };
      },
      query: (text: string, params?: unknown[]) => t.pool.query(text, params),
      end: async () => {}
    } as unknown as Pool;

    const result = await reseal(env(), watched);

    expect(result.exitCode).toBe(0);
    expect(seen).toEqual(['55P03']);
  });

  it('is refused by the database as the role of the API, which cannot read a sealed secret, and says which connection it needs', async () => {
    await stored(alice, 'stripe_live', 'secret-of-alice-1');
    const before = await rows();

    const result = await reseal(env(), t.api.pool);

    expect(result.exitCode).toBe(1);
    expect(result.errors.join('\n')).toMatch(/permission denied/);
    expect(result.errors.join('\n')).toMatch(/DATABASE_URL.*owns the tables/s);
    expect(await rows()).toEqual(before);
    expect(result.ended()).toBe(1);
  });

  describe('what it is given', () => {
    it.each(['DATABASE_URL', 'CREDENTIALS_OLD_PRIVATE_KEY', 'CREDENTIALS_NEW_PUBLIC_KEY'])('needs %s, and connects to nothing without it', async (variable) => {
      for (const value of [undefined, '', '  ']) {
        const result = await reseal({ ...env(), [variable]: value });

        expect(result.exitCode).toBe(1);
        expect(result.errors.join('\n')).toContain(`${variable} is not set`);
        expect(result.urls).toEqual([]);
      }
    });

    it('names every variable that is missing at once', async () => {
      const result = await reseal({});

      expect(result.errors.join('\n')).toMatch(/DATABASE_URL is not set[\s\S]*CREDENTIALS_OLD_PRIVATE_KEY is not set[\s\S]*CREDENTIALS_NEW_PUBLIC_KEY is not set/);
    });

    it('refuses the two keys the wrong way round, and repeats neither', async () => {
      const result = await reseal({ ...env(), CREDENTIALS_OLD_PRIVATE_KEY: newKeys.publicKey, CREDENTIALS_NEW_PUBLIC_KEY: oldKeys.privateKey });

      expect(result.exitCode).toBe(1);
      expect(result.errors.join('\n')).toMatch(/CREDENTIALS_OLD_PRIVATE_KEY cannot be read: .*not a private key/);
      expect(result.errors.join('\n')).toMatch(/CREDENTIALS_NEW_PUBLIC_KEY cannot be read: .*not a public key/);
      expect(result.said).not.toContain(oldKeys.privateKey.slice(0, 24));
      expect(result.urls).toEqual([]);
    });

    it('refuses the public key of the old pair as the new one: there would be nothing to seal again', async () => {
      await stored(alice, 'stripe_live', 'secret-of-alice-1');
      const before = await rows();

      const result = await reseal({ ...env(), CREDENTIALS_NEW_PUBLIC_KEY: oldKeys.publicKey });

      expect(result.exitCode).toBe(1);
      expect(result.errors.join('\n')).toMatch(/same pair/);
      expect(result.urls).toEqual([]);
      expect(await rows()).toEqual(before);
    });
  });

  it('says no secret and no key, whatever becomes of it', async () => {
    const secrets = ['secret-of-alice-1', 'secret-of-alice-2', 'secret-of-bob'];
    await stored(alice, 'stripe_live', secrets[0]);
    await stored(bob, 'stripe_live', secrets[2]);

    const done = await reseal(env());
    await stored(alice, 'of_a_third_key', secrets[1], makeKeys().sealing);
    const failed = await reseal({ ...env(), CREDENTIALS_OLD_PRIVATE_KEY: newKeys.privateKey, CREDENTIALS_NEW_PUBLIC_KEY: oldKeys.publicKey });
    const refused = await reseal(env(), t.api.pool);

    expect([done.exitCode, failed.exitCode, refused.exitCode]).toEqual([0, 1, 1]);
    for (const said of [done.said, failed.said, refused.said]) {
      for (const secret of secrets) expect(said).not.toContain(secret);
      for (const pair of [oldKeys, newKeys]) {
        expect(said).not.toContain(pair.privateKey.slice(0, 24));
        expect(said).not.toContain(pair.publicKey.slice(0, 24));
      }
    }
  });
});
