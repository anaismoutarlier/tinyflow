export const MIN_PASSWORD_LENGTH = 8;

const SETUP_LOCK_KEY = "hashtext('tinyflow_setup')";
const DEFAULT_DATABASE_URL = 'postgresql://tinyflow:change-me@localhost:5432/tinyflow';

export interface SetupPrompts {
  input(options: { message: string; default?: string }): Promise<string>;
  password(options: { message: string }): Promise<string>;
  confirm(options: { message: string; default?: boolean }): Promise<boolean>;
}

interface QueryResultLike {
  rows: unknown[];
}

interface ClientLike {
  query(text: string, params?: unknown[]): Promise<QueryResultLike>;
  release(): void;
}

export interface PoolLike {
  connect(): Promise<ClientLike>;
  query(text: string, params?: unknown[]): Promise<QueryResultLike>;
  end(): Promise<void>;
}

export interface SetupDeps {
  env: Record<string, string | undefined>;
  interactive: boolean;
  prompts: SetupPrompts;
  createPool(connectionString: string): PoolLike;
  runMigrations(pool: PoolLike): Promise<{ applied: string[] }>;
  hashPassword(password: string): Promise<string>;
  randomUUID(): string;
  log(message: string): void;
  error(message: string): void;
  writeEnv?(databaseUrl: string): Promise<void>;
}

function requireEnv(deps: SetupDeps, name: string): string | null {
  const value = deps.env[name];
  if (!value) {
    deps.error(`✗ ${name} is not set. Set it in the environment (see .env.example).`);
    return null;
  }
  return value;
}

async function resolveDatabaseUrl(deps: SetupDeps): Promise<string | null> {
  if (deps.env.DATABASE_URL) return deps.env.DATABASE_URL;
  if (!deps.interactive) return requireEnv(deps, 'DATABASE_URL');
  return deps.prompts.input({
    message: 'PostgreSQL connection string (DATABASE_URL)',
    default: DEFAULT_DATABASE_URL
  });
}

async function resolveAdminCredentials(
  deps: SetupDeps
): Promise<{ username: string; password: string } | null> {
  if (!deps.interactive) {
    const username = requireEnv(deps, 'TINYFLOW_ADMIN_USERNAME');
    const password = requireEnv(deps, 'TINYFLOW_ADMIN_PASSWORD');
    if (!username || !password) return null;
    if (password.length < MIN_PASSWORD_LENGTH) {
      deps.error(
        `✗ TINYFLOW_ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters long.`
      );
      return null;
    }
    return { username, password };
  }

  const username = await deps.prompts.input({ message: 'Superadmin username', default: 'admin' });
  for (;;) {
    const password = await deps.prompts.password({
      message: `Superadmin password (min ${MIN_PASSWORD_LENGTH} characters)`
    });
    if (password.length < MIN_PASSWORD_LENGTH) {
      deps.log(`Password must be at least ${MIN_PASSWORD_LENGTH} characters, try again.`);
      continue;
    }
    const confirmation = await deps.prompts.password({ message: 'Confirm password' });
    if (confirmation !== password) {
      deps.log('Passwords do not match, try again.');
      continue;
    }
    return { username, password };
  }
}

/**
 * Create the superadmin inside one transaction. The advisory lock plus the
 * in-transaction existence check closes the race the old POST /bootstrap
 * route had: two concurrent setups serialize, and the loser sees the row.
 */
async function createAdminIfAbsent(
  deps: SetupDeps,
  pool: PoolLike,
  username: string,
  passwordHash: string
): Promise<'created' | 'already-initialized'> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      await client.query(`SELECT pg_advisory_xact_lock(${SETUP_LOCK_KEY})`);
      const existing = await client.query('SELECT 1 FROM users LIMIT 1');
      if (existing.rows.length > 0) {
        await client.query('COMMIT');
        return 'already-initialized';
      }
      await client.query(
        `INSERT INTO users (id, owner_id, username, password_hash)
         VALUES ($1, $1, $2, $3)`,
        [deps.randomUUID(), username, passwordHash]
      );
      await client.query('COMMIT');
      return 'created';
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    client.release();
  }
}

export async function runSetup(deps: SetupDeps): Promise<number> {
  const promptedForUrl = deps.interactive && !deps.env.DATABASE_URL;

  const databaseUrl = await resolveDatabaseUrl(deps);
  if (!databaseUrl) return 1;

  const credentials = await resolveAdminCredentials(deps);
  if (!credentials) return 1;

  const pool = deps.createPool(databaseUrl);
  try {
    const { applied } = await deps.runMigrations(pool);
    deps.log(
      applied.length === 0
        ? '✓ Database schema is up to date'
        : `✓ Applied migrations: ${applied.join(', ')}`
    );

    const passwordHash = await deps.hashPassword(credentials.password);
    const outcome = await createAdminIfAbsent(deps, pool, credentials.username, passwordHash);
    if (outcome === 'already-initialized') {
      deps.log('✓ TinyFlow is already initialized — an admin user exists. Nothing to do.');
    } else {
      deps.log(`✓ Superadmin '${credentials.username}' created.`);
    }

    if (promptedForUrl && deps.writeEnv) {
      const save = await deps.prompts.confirm({
        message: 'Save DATABASE_URL to .env for api/worker?',
        default: true
      });
      if (save) {
        await deps.writeEnv(databaseUrl);
        deps.log('✓ DATABASE_URL written to .env');
      }
    }

    deps.log('Setup complete. Start the stack with: docker compose up -d api worker');
    return 0;
  } catch (error) {
    deps.error(`✗ Setup failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    await pool.end();
  }
}
