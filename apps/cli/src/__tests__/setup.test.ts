import { describe, it, expect } from 'vitest';
import { runSetup, MIN_PASSWORD_LENGTH, SetupDeps } from '../setup.js';

interface Call {
  text: string;
  params?: unknown[];
}

function createFakeDb(options: { userExists?: boolean } = {}) {
  const calls: Call[] = [];
  const sequence: string[] = [];
  let ended = false;
  const client = {
    async query(text: string, params?: unknown[]) {
      calls.push({ text, params });
      if (text.includes('FROM users')) {
        sequence.push('check-users');
        return { rows: options.userExists ? [{ exists: 1 }] : [] };
      }
      if (text.includes('INSERT INTO users')) sequence.push('insert-user');
      if (text.includes('pg_advisory_xact_lock')) sequence.push('lock');
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    connect: async () => client,
    query: client.query,
    end: async () => {
      ended = true;
    }
  };
  return {
    pool,
    calls,
    sequence,
    isEnded: () => ended
  };
}

const throwingPrompts = {
  async input(): Promise<string> {
    throw new Error('input prompt must not be used non-interactively');
  },
  async password(): Promise<string> {
    throw new Error('password prompt must not be used non-interactively');
  },
  async confirm(): Promise<boolean> {
    throw new Error('confirm prompt must not be used non-interactively');
  }
};

function scriptedPrompts(script: { inputs?: string[]; passwords?: string[]; confirms?: boolean[] }) {
  const inputs = [...(script.inputs ?? [])];
  const passwords = [...(script.passwords ?? [])];
  const confirms = [...(script.confirms ?? [])];
  const counts = { input: 0, password: 0, confirm: 0 };
  return {
    counts,
    prompts: {
      async input() {
        counts.input++;
        return inputs.shift() ?? '';
      },
      async password() {
        counts.password++;
        return passwords.shift() ?? '';
      },
      async confirm() {
        counts.confirm++;
        return confirms.shift() ?? false;
      }
    }
  };
}

function makeDeps(overrides: Partial<SetupDeps> & { fakeDb?: ReturnType<typeof createFakeDb> }) {
  const fakeDb = overrides.fakeDb ?? createFakeDb();
  const logs: string[] = [];
  const errors: string[] = [];
  const deps: SetupDeps = {
    env: {},
    interactive: false,
    prompts: throwingPrompts,
    createPool: () => fakeDb.pool as never,
    runMigrations: async () => {
      fakeDb.sequence.push('migrate');
      return { applied: ['001_initial.sql', '002_sessions.sql'] };
    },
    hashPassword: async (password: string) => `$2b$12$hashed-${password}`,
    randomUUID: () => '00000000-0000-4000-8000-000000000001',
    log: (message: string) => logs.push(message),
    error: (message: string) => errors.push(message),
    ...overrides
  };
  return { deps, fakeDb, logs, errors };
}

const NON_INTERACTIVE_ENV = {
  DATABASE_URL: 'postgresql://u:p@host:5432/db',
  TINYFLOW_ADMIN_USERNAME: 'admin',
  TINYFLOW_ADMIN_PASSWORD: 'password123'
};

describe('runSetup (non-interactive)', () => {
  it('creates the admin from env vars without prompting', async () => {
    const { deps, fakeDb } = makeDeps({ env: { ...NON_INTERACTIVE_ENV } });

    expect(await runSetup(deps)).toBe(0);

    const insert = fakeDb.calls.find((c) => c.text.includes('INSERT INTO users'));
    expect(insert).toBeDefined();
    // self-owned admin: id and owner_id are the same placeholder
    expect(insert!.text).toMatch(/VALUES\s*\(\$1,\s*\$1/);
    expect(insert!.params).toEqual([
      '00000000-0000-4000-8000-000000000001',
      'admin',
      '$2b$12$hashed-password123'
    ]);
    expect(fakeDb.isEnded()).toBe(true);
  });

  it('runs migrations before creating the admin, under lock, checking existence first', async () => {
    const { deps, fakeDb } = makeDeps({ env: { ...NON_INTERACTIVE_ENV } });
    await runSetup(deps);
    expect(fakeDb.sequence).toEqual(['migrate', 'lock', 'check-users', 'insert-user']);
  });

  it('fails naming the missing env var', async () => {
    const env = { ...NON_INTERACTIVE_ENV };
    delete (env as Record<string, unknown>).TINYFLOW_ADMIN_PASSWORD;
    const { deps, fakeDb, errors } = makeDeps({ env });

    expect(await runSetup(deps)).toBe(1);
    expect(errors.join('\n')).toContain('TINYFLOW_ADMIN_PASSWORD');
    expect(fakeDb.calls.some((c) => c.text.includes('INSERT INTO users'))).toBe(false);
  });

  it('fails when DATABASE_URL is missing', async () => {
    const env = { ...NON_INTERACTIVE_ENV };
    delete (env as Record<string, unknown>).DATABASE_URL;
    const { deps, errors } = makeDeps({ env });

    expect(await runSetup(deps)).toBe(1);
    expect(errors.join('\n')).toContain('DATABASE_URL');
  });

  it('rejects a too-short admin password', async () => {
    const { deps, errors, fakeDb } = makeDeps({
      env: { ...NON_INTERACTIVE_ENV, TINYFLOW_ADMIN_PASSWORD: 'short' }
    });

    expect(await runSetup(deps)).toBe(1);
    expect(errors.join('\n')).toContain(String(MIN_PASSWORD_LENGTH));
    expect(fakeDb.calls.some((c) => c.text.includes('INSERT INTO users'))).toBe(false);
  });

  it('is idempotent: succeeds without inserting when an admin already exists', async () => {
    const fakeDb = createFakeDb({ userExists: true });
    const { deps, logs } = makeDeps({ env: { ...NON_INTERACTIVE_ENV }, fakeDb });

    expect(await runSetup(deps)).toBe(0);
    expect(logs.join('\n')).toMatch(/already initialized/i);
    expect(fakeDb.calls.some((c) => c.text.includes('INSERT INTO users'))).toBe(false);
  });
});

describe('runSetup (interactive)', () => {
  it('prompts for database url and credentials, re-prompting on short or mismatched passwords', async () => {
    const { prompts, counts } = scriptedPrompts({
      inputs: ['postgresql://prompted:pw@localhost:5432/tinyflow', 'admin'],
      // attempt 1: too short; attempt 2: mismatch; attempt 3: ok
      passwords: ['short', 'password123', 'different123', 'password123', 'password123'],
      confirms: [false]
    });
    const fakeDb = createFakeDb();
    let pooledUrl = '';
    const { deps } = makeDeps({
      env: {},
      interactive: true,
      prompts,
      fakeDb,
      createPool: (url: string) => {
        pooledUrl = url;
        return fakeDb.pool as never;
      }
    });

    expect(await runSetup(deps)).toBe(0);
    expect(pooledUrl).toBe('postgresql://prompted:pw@localhost:5432/tinyflow');
    expect(counts.password).toBe(5);

    const insert = fakeDb.calls.find((c) => c.text.includes('INSERT INTO users'));
    expect(insert!.params?.[2]).toBe('$2b$12$hashed-password123');
  });

  it('offers to save a prompted DATABASE_URL to .env', async () => {
    const { prompts } = scriptedPrompts({
      inputs: ['postgresql://prompted:pw@localhost:5432/tinyflow', 'admin'],
      passwords: ['password123', 'password123'],
      confirms: [true]
    });
    let savedUrl: string | undefined;
    const { deps } = makeDeps({
      env: {},
      interactive: true,
      prompts,
      writeEnv: async (url: string) => {
        savedUrl = url;
      }
    });

    expect(await runSetup(deps)).toBe(0);
    expect(savedUrl).toBe('postgresql://prompted:pw@localhost:5432/tinyflow');
  });
});
