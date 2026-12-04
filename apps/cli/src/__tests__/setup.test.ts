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
  const roleLogins: { role: string; password: string }[] = [];
  const deps: SetupDeps = {
    env: {},
    interactive: false,
    prompts: throwingPrompts,
    createPool: () => fakeDb.pool as never,
    runMigrations: async () => {
      fakeDb.sequence.push('migrate');
      return { applied: ['001_initial.sql', '002_sessions.sql'] };
    },
    setRoleLogin: async (_pool, role, password) => {
      fakeDb.sequence.push(`role-login ${role}`);
      roleLogins.push({ role, password });
    },
    hashPassword: async (password: string) => `$2b$12$hashed-${password}`,
    randomUUID: () => '00000000-0000-4000-8000-000000000001',
    log: (message: string) => logs.push(message),
    error: (message: string) => errors.push(message),
    ...overrides
  };
  return { deps, fakeDb, logs, errors, roleLogins };
}

const NON_INTERACTIVE_ENV = {
  DATABASE_URL: 'postgresql://u:p@host:5432/db',
  TINYFLOW_ADMIN_USERNAME: 'admin',
  TINYFLOW_ADMIN_PASSWORD: 'password123'
};

const ROLE_PASSWORDS = {
  TINYFLOW_API_DB_PASSWORD: 'api-role-password',
  TINYFLOW_WORKER_DB_PASSWORD: 'worker-role-password'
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
    // five for the admin, then one for each database role (left empty here)
    expect(counts.password).toBe(7);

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

describe('runSetup: the database roles of the API and the worker (non-interactive)', () => {
  it('gives both roles a login with the passwords from the environment', async () => {
    const { deps, roleLogins, logs } = makeDeps({ env: { ...NON_INTERACTIVE_ENV, ...ROLE_PASSWORDS } });

    expect(await runSetup(deps)).toBe(0);

    expect(roleLogins).toEqual([
      { role: 'tinyflow_api', password: 'api-role-password' },
      { role: 'tinyflow_worker', password: 'worker-role-password' }
    ]);
    expect(logs.join('\n')).toMatch(/tinyflow_api.*can log in/);
    expect(logs.join('\n')).toMatch(/tinyflow_worker.*can log in/);
  });

  it('does so after the migrations, which create the roles, and before the admin', async () => {
    const { deps, fakeDb } = makeDeps({ env: { ...NON_INTERACTIVE_ENV, ...ROLE_PASSWORDS } });
    await runSetup(deps);
    expect(fakeDb.sequence).toEqual([
      'migrate',
      'role-login tinyflow_api',
      'role-login tinyflow_worker',
      'lock',
      'check-users',
      'insert-user'
    ]);
  });

  it('hands the role logins the pool of DATABASE_URL, the role that owns the tables', async () => {
    const fakeDb = createFakeDb();
    const pools: unknown[] = [];
    const { deps } = makeDeps({
      env: { ...NON_INTERACTIVE_ENV, ...ROLE_PASSWORDS },
      fakeDb,
      setRoleLogin: async (pool) => {
        pools.push(pool);
      }
    });

    await runSetup(deps);

    expect(pools).toEqual([fakeDb.pool, fakeDb.pool]);
  });

  it('sets the passwords again on a database that is already initialized, so that an upgrade and a changed password need only a second run', async () => {
    const fakeDb = createFakeDb({ userExists: true });
    const { deps, roleLogins, logs } = makeDeps({ env: { ...NON_INTERACTIVE_ENV, ...ROLE_PASSWORDS }, fakeDb });

    expect(await runSetup(deps)).toBe(0);

    expect(roleLogins.map((login) => login.role)).toEqual(['tinyflow_api', 'tinyflow_worker']);
    expect(logs.join('\n')).toMatch(/already initialized/i);
  });

  it('leaves a role without a login when its password is not set, and says what that means', async () => {
    const { deps, roleLogins, logs, errors } = makeDeps({
      env: { ...NON_INTERACTIVE_ENV, TINYFLOW_API_DB_PASSWORD: 'api-role-password' }
    });

    expect(await runSetup(deps)).toBe(0);

    expect(roleLogins).toEqual([{ role: 'tinyflow_api', password: 'api-role-password' }]);
    const note = logs.find((line) => line.includes('TINYFLOW_WORKER_DB_PASSWORD'));
    expect(note).toMatch(/tinyflow_worker/);
    expect(note).toMatch(/DATABASE_URL/);
    expect(errors).toEqual([]);
  });

  it('treats an empty password as not set', async () => {
    const { deps, roleLogins } = makeDeps({
      env: { ...NON_INTERACTIVE_ENV, TINYFLOW_API_DB_PASSWORD: '', TINYFLOW_WORKER_DB_PASSWORD: '' }
    });

    expect(await runSetup(deps)).toBe(0);
    expect(roleLogins).toEqual([]);
  });

  it('refuses a role password that is too short, before anything is done to the database', async () => {
    const { deps, fakeDb, roleLogins, errors } = makeDeps({
      env: { ...NON_INTERACTIVE_ENV, ...ROLE_PASSWORDS, TINYFLOW_WORKER_DB_PASSWORD: 'short' }
    });

    expect(await runSetup(deps)).toBe(1);

    expect(errors.join('\n')).toContain('TINYFLOW_WORKER_DB_PASSWORD');
    expect(errors.join('\n')).toContain(String(MIN_PASSWORD_LENGTH));
    expect(fakeDb.sequence).toEqual([]);
    expect(roleLogins).toEqual([]);
  });

  it.each(['p@ssword-123', 'pass/word-123', 'pass:word-123', 'pass word 123', 'pass%41word', 'pässword-123', 'pass#word?123'])(
    'refuses the role password %j: it would not survive being put into a connection string as it is',
    async (password) => {
      const { deps, fakeDb, roleLogins, errors } = makeDeps({
        env: { ...NON_INTERACTIVE_ENV, ...ROLE_PASSWORDS, TINYFLOW_API_DB_PASSWORD: password }
      });

      expect(await runSetup(deps)).toBe(1);

      expect(errors.join('\n')).toContain('TINYFLOW_API_DB_PASSWORD');
      expect(errors.join('\n')).toMatch(/letters, digits/);
      expect(errors.join('\n')).not.toContain(password);
      expect(fakeDb.sequence).toEqual([]);
      expect(roleLogins).toEqual([]);
    }
  );

  it('accepts every character that needs no encoding in a connection string', async () => {
    const password = 'AZaz09-._~AZaz09';
    const { deps, roleLogins } = makeDeps({
      env: { ...NON_INTERACTIVE_ENV, ...ROLE_PASSWORDS, TINYFLOW_API_DB_PASSWORD: password }
    });

    expect(await runSetup(deps)).toBe(0);
    expect(roleLogins[0]).toEqual({ role: 'tinyflow_api', password });
  });

  it('fails, and creates no admin, when a role cannot be given its login', async () => {
    const { deps, fakeDb, errors } = makeDeps({
      env: { ...NON_INTERACTIVE_ENV, ...ROLE_PASSWORDS },
      setRoleLogin: async () => {
        throw new Error('permission denied to alter role');
      }
    });

    expect(await runSetup(deps)).toBe(1);

    expect(errors.join('\n')).toContain('permission denied to alter role');
    expect(fakeDb.calls.some((c) => c.text.includes('INSERT INTO users'))).toBe(false);
    expect(fakeDb.isEnded()).toBe(true);
  });

  it('never writes a role password to its output', async () => {
    const { deps, logs, errors } = makeDeps({ env: { ...NON_INTERACTIVE_ENV, ...ROLE_PASSWORDS } });
    await runSetup(deps);

    const output = [...logs, ...errors].join('\n');
    expect(output).not.toContain('api-role-password');
    expect(output).not.toContain('worker-role-password');
  });
});

describe('runSetup: the database roles of the API and the worker (interactive)', () => {
  const ADMIN = ['password123', 'password123'];
  const interactive = (script: { passwords: string[] }, env: Record<string, string> = {}) => {
    const { prompts, counts } = scriptedPrompts({ inputs: ['admin'], passwords: script.passwords, confirms: [false] });
    return { ...makeDeps({ env: { DATABASE_URL: NON_INTERACTIVE_ENV.DATABASE_URL, ...env }, interactive: true, prompts }), counts };
  };

  it('asks for the two passwords after the admin', async () => {
    const { deps, roleLogins, counts } = interactive({ passwords: [...ADMIN, 'api-role-password', 'worker-role-password'] });

    expect(await runSetup(deps)).toBe(0);

    expect(counts.password).toBe(4);
    expect(roleLogins).toEqual([
      { role: 'tinyflow_api', password: 'api-role-password' },
      { role: 'tinyflow_worker', password: 'worker-role-password' }
    ]);
  });

  it('does not ask for a password the environment has', async () => {
    const { deps, roleLogins, counts } = interactive({ passwords: [...ADMIN] }, ROLE_PASSWORDS);

    expect(await runSetup(deps)).toBe(0);

    expect(counts.password).toBe(2);
    expect(roleLogins.map((login) => login.password)).toEqual(['api-role-password', 'worker-role-password']);
  });

  it('asks again for a password it cannot use, and says why', async () => {
    const { deps, roleLogins, counts, logs } = interactive({
      passwords: [...ADMIN, 'short', 'p@ssword-123', 'api-role-password', 'worker-role-password']
    });

    expect(await runSetup(deps)).toBe(0);

    expect(counts.password).toBe(6);
    expect(roleLogins.map((login) => login.password)).toEqual(['api-role-password', 'worker-role-password']);
    expect(logs.join('\n')).toMatch(/at least 8 characters/);
    expect(logs.join('\n')).toMatch(/letters, digits/);
  });

  it('skips a role whose password is left empty', async () => {
    const { deps, roleLogins, logs } = interactive({ passwords: [...ADMIN, '', 'worker-role-password'] });

    expect(await runSetup(deps)).toBe(0);

    expect(roleLogins).toEqual([{ role: 'tinyflow_worker', password: 'worker-role-password' }]);
    expect(logs.find((line) => line.includes('tinyflow_api'))).toMatch(/no login/);
  });

  it('stops for an unusable password in the environment instead of asking over it', async () => {
    const { deps, errors, fakeDb } = interactive({ passwords: [...ADMIN] }, { TINYFLOW_API_DB_PASSWORD: 'short' });

    expect(await runSetup(deps)).toBe(1);

    expect(errors.join('\n')).toContain('TINYFLOW_API_DB_PASSWORD');
    expect(fakeDb.sequence).toEqual([]);
  });
});
