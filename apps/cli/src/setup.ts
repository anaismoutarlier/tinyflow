import { API_ROLE, WORKER_ROLE } from '@tinyflow/database';

export const MIN_PASSWORD_LENGTH = 8;

const SETUP_LOCK_KEY = "hashtext('tinyflow_setup')";
const DEFAULT_DATABASE_URL = 'postgresql://tinyflow:change-me@localhost:5432/tinyflow';

/**
 * The roles the services connect as. Migration 005 creates them without a
 * login; setup gives each one a login and the password named here.
 */
const SERVICE_ROLES = [
  { role: API_ROLE, service: 'API', passwordVariable: 'TINYFLOW_API_DB_PASSWORD', urlVariable: 'API_DATABASE_URL' },
  { role: WORKER_ROLE, service: 'worker', passwordVariable: 'TINYFLOW_WORKER_DB_PASSWORD', urlVariable: 'WORKER_DATABASE_URL' }
] as const;

type ServiceRole = (typeof SERVICE_ROLES)[number];

interface RolePassword {
  service: ServiceRole;
  /** null: no password given, the role is left as it is */
  password: string | null;
}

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
  setRoleLogin(pool: PoolLike, role: string, password: string): Promise<void>;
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
 * Why a password cannot be given to a database role, or null when it can.
 * docker-compose.yml puts the password into a connection string as it is, so
 * only characters that mean nothing there are allowed. Never quotes the password.
 */
function rolePasswordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `must be at least ${MIN_PASSWORD_LENGTH} characters long`;
  }
  if (!/^[A-Za-z0-9._~-]+$/.test(password)) {
    return 'may contain only unaccented letters, digits, and the characters - . _ ~ (it becomes part of a connection string)';
  }
  return null;
}

/**
 * The password of each service role: from the environment, or asked for when
 * interactive. One that cannot be used in the environment is an error, since
 * asking over it would leave the environment and the database disagreeing.
 */
async function resolveRolePasswords(deps: SetupDeps): Promise<RolePassword[] | null> {
  let usable = true;
  for (const service of SERVICE_ROLES) {
    const fromEnv = deps.env[service.passwordVariable];
    const problem = fromEnv ? rolePasswordProblem(fromEnv) : null;
    if (problem) {
      deps.error(`✗ ${service.passwordVariable} ${problem}.`);
      usable = false;
    }
  }
  if (!usable) return null;

  const resolved: RolePassword[] = [];
  for (const service of SERVICE_ROLES) {
    const fromEnv = deps.env[service.passwordVariable];
    if (fromEnv || !deps.interactive) {
      resolved.push({ service, password: fromEnv || null });
      continue;
    }
    for (;;) {
      const password = await deps.prompts.password({
        message: `Password for the database role ${service.role}, which the ${service.service} connects as (min ${MIN_PASSWORD_LENGTH} characters; empty to skip)`
      });
      const problem = password === '' ? null : rolePasswordProblem(password);
      if (problem) {
        deps.log(`The password ${problem}, try again.`);
        continue;
      }
      resolved.push({ service, password: password === '' ? null : password });
      break;
    }
  }
  return resolved;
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

  const rolePasswords = await resolveRolePasswords(deps);
  if (!rolePasswords) return 1;

  const pool = deps.createPool(databaseUrl);
  try {
    const { applied } = await deps.runMigrations(pool);
    deps.log(
      applied.length === 0
        ? '✓ Database schema is up to date'
        : `✓ Applied migrations: ${applied.join(', ')}`
    );

    // Every run sets the passwords again: that is how an existing installation
    // gets its role logins, and how a password is changed.
    for (const { service, password } of rolePasswords) {
      if (password === null) {
        deps.log(
          `! No password for the database role ${service.role} (${service.passwordVariable}): it is left as it is, with no login on a new database. ` +
            `Until it has one, the ${service.service} has to connect with DATABASE_URL, as the role that owns the tables.`
        );
        continue;
      }
      await deps.setRoleLogin(pool, service.role, password);
      deps.log(`✓ Database role ${service.role} can log in with its password. The ${service.service} connects as it through ${service.urlVariable}.`);
    }

    const passwordHash = await deps.hashPassword(credentials.password);
    const outcome = await createAdminIfAbsent(deps, pool, credentials.username, passwordHash);
    if (outcome === 'already-initialized') {
      deps.log('✓ TinyFlow is already initialized — an admin user exists, so none was created.');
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
