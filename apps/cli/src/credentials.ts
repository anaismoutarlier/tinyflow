import { CredentialKeyError, readSealingKey, seal, type CredentialIdentity, type SealedCredential, type SealingKey } from '@tinyflow/credentials';
import { CredentialOpenError, generateKeyPair, open, readOpeningKey, type OpeningKey } from '@tinyflow/credentials/open';
import type { PoolLike } from './setup.js';

type Env = Record<string, string | undefined>;

export interface KeygenDeps {
  /** Standard output: the two lines for `.env`, and nothing else. */
  out(line: string): void;
  /** Standard error: what to do with the two lines. */
  note(line: string): void;
}

/**
 * `credentials-keygen` (decisions F9, F26): makes the pair of keys credentials
 * are sealed and opened with, and prints it as two lines for `.env`. It writes
 * nothing: the private key is on the screen once, and then where the operator
 * puts it.
 */
export function runCredentialsKeygen(deps: KeygenDeps): number {
  const pair = generateKeyPair();

  deps.out(`CREDENTIALS_PUBLIC_KEY=${pair.publicKey}`);
  deps.out(`CREDENTIALS_PRIVATE_KEY=${pair.privateKey}`);

  deps.note('A new pair of keys for credentials, as two lines for .env. They were written nowhere else.');
  deps.note('  CREDENTIALS_PUBLIC_KEY is for the API: it seals a secret with it and cannot open one.');
  deps.note('  CREDENTIALS_PRIVATE_KEY is for the worker: it opens a secret when a step needs it. Give it to no other service.');
  deps.note('Keep a copy of the private key in a safe place: without it, no stored secret can be opened again.');
  deps.note('If credentials are stored already, they are sealed for the pair before this one: see credentials-reseal in .env.example.');
  return 0;
}

export interface ResealDeps {
  env: Env;
  createPool(connectionString: string): PoolLike;
  log(message: string): void;
  error(message: string): void;
}

interface SealedRow {
  id: string;
  owner_id: string;
  name: string;
  kind: CredentialIdentity['kind'];
  allowed_hosts: string[];
  key_id: string;
  encrypted_secret: Buffer;
}

const RESEAL_VARIABLES = ['DATABASE_URL', 'CREDENTIALS_OLD_PRIVATE_KEY', 'CREDENTIALS_NEW_PUBLIC_KEY'] as const;

const counted = (n: number): string => (n === 1 ? '1 credential' : `${n} credentials`);

/** Reads a key from its variable. The message names the variable and never repeats its value. */
function readKey<T>(deps: ResealDeps, variable: string, value: string, read: (text: string) => T): T | null {
  try {
    return read(value);
  } catch (error) {
    if (!(error instanceof CredentialKeyError)) throw error;
    deps.error(`✗ ${variable} cannot be read: ${error.message}`);
    return null;
  }
}

/**
 * Seals every row that is not sealed for the new key, inside the transaction
 * of `client`. Returns the rows that did not open; with one of them, the
 * caller rolls everything back.
 */
async function resealRows(
  client: { query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }> },
  oldKey: OpeningKey,
  newKey: SealingKey
): Promise<{ resealed: number; already: number; failed: Array<{ id: string; code: string }> }> {
  // Held until the transaction ends: the API can neither replace a secret nor remove a credential in between.
  const found = await client.query('SELECT id, owner_id, name, kind, allowed_hosts, key_id, encrypted_secret FROM credentials ORDER BY id FOR UPDATE');

  let resealed = 0;
  let already = 0;
  const failed: Array<{ id: string; code: string }> = [];
  for (const row of found.rows as SealedRow[]) {
    if (row.key_id === newKey.keyId) {
      already++;
      continue;
    }

    const identity: CredentialIdentity = { id: row.id, ownerId: row.owner_id, name: row.name, kind: row.kind, allowedHosts: row.allowed_hosts };
    let sealed: SealedCredential;
    try {
      sealed = seal(newKey, identity, open(oldKey, identity, { keyId: row.key_id, encryptedSecret: row.encrypted_secret }));
    } catch (error) {
      if (!(error instanceof CredentialOpenError)) throw error;
      failed.push({ id: row.id, code: error.code });
      continue;
    }
    if (failed.length > 0) continue;

    // updated_at stays: it is the last time the secret was replaced, and the secret is the one it was.
    await client.query('UPDATE credentials SET key_id = $2, encrypted_secret = $3 WHERE id = $1', [row.id, sealed.keyId, sealed.encryptedSecret]);
    resealed++;
  }
  return { resealed, already, failed };
}

/**
 * `credentials-reseal` (decision F26): after a new pair of keys was made,
 * opens every stored secret with the old private key and seals it for the new
 * public key. One transaction: either every credential is sealed for the new
 * key afterwards, or none was changed.
 *
 * It connects with DATABASE_URL, as the role that owns the tables. The API's
 * role cannot read a sealed secret, and the worker's has no right on the table.
 */
export async function runCredentialsReseal(deps: ResealDeps): Promise<number> {
  const values = RESEAL_VARIABLES.map((variable) => (deps.env[variable] ?? '').trim());
  const missing = RESEAL_VARIABLES.filter((_variable, index) => values[index] === '');
  if (missing.length > 0) {
    for (const variable of missing) deps.error(`✗ ${variable} is not set.`);
    deps.error(
      'credentials-reseal needs DATABASE_URL (the role that owns the tables), CREDENTIALS_OLD_PRIVATE_KEY (the private key the worker has had), ' +
        'and CREDENTIALS_NEW_PUBLIC_KEY (the public key of the new pair). See .env.example.'
    );
    return 1;
  }
  const [databaseUrl, oldPrivateKey, newPublicKey] = values;

  const oldKey = readKey(deps, 'CREDENTIALS_OLD_PRIVATE_KEY', oldPrivateKey, readOpeningKey);
  const newKey = readKey(deps, 'CREDENTIALS_NEW_PUBLIC_KEY', newPublicKey, readSealingKey);
  if (oldKey === null || newKey === null) return 1;

  if (oldKey.keyId === newKey.keyId) {
    deps.error(
      `✗ CREDENTIALS_NEW_PUBLIC_KEY and CREDENTIALS_OLD_PRIVATE_KEY are of the same pair (key ${newKey.keyId}): there is nothing to seal again. ` +
        'Give the public key of the new pair, as credentials-keygen printed it.'
    );
    return 1;
  }

  const pool = deps.createPool(databaseUrl);
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let outcome: Awaited<ReturnType<typeof resealRows>>;
      try {
        outcome = await resealRows(client, oldKey, newKey);
        await client.query(outcome.failed.length > 0 ? 'ROLLBACK' : 'COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }

      const { resealed, already, failed } = outcome;
      if (failed.length > 0) {
        deps.error(`✗ ${counted(failed.length)} did not open with the old private key (key ${oldKey.keyId}). Nothing was changed.`);
        for (const { id, code } of failed) deps.error(`  ${id}: ${code}`);
        deps.error(
          '  CREDENTIAL_KEY_MISMATCH: sealed for another pair of keys. CREDENTIAL_UNREADABLE: the row was changed after it was sealed, or it is damaged. ' +
            'Such a credential opens for the worker neither: give it its secret again in TinyFlow, or delete it, and run credentials-reseal once more.'
        );
        return 1;
      }

      if (resealed + already === 0) {
        deps.log('✓ There are no credentials: nothing to seal again.');
      } else {
        const rest = already === 0 ? '' : ` ${already} ${already === 1 ? 'was' : 'were'} already sealed for it.`;
        deps.log(`✓ Sealed ${counted(resealed)} for the key ${newKey.keyId}.${rest}`);
      }
      deps.log('Give the API the new CREDENTIALS_PUBLIC_KEY and the worker the new CREDENTIALS_PRIVATE_KEY, and restart both. The old private key opens nothing any more.');
      return 0;
    } finally {
      client.release();
    }
  } catch (error) {
    deps.error(`✗ Re-sealing failed: ${error instanceof Error ? error.message : String(error)}`);
    deps.error('  Nothing was changed. credentials-reseal connects with DATABASE_URL, and needs the role that owns the tables: no other role can read a sealed secret.');
    return 1;
  } finally {
    await pool.end();
  }
}
