import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { Pool } from 'pg';

const MIGRATION_FILE_PATTERN = /^\d+_.*\.sql$/;
const ADVISORY_LOCK_KEY = "hashtext('tinyflow_migrations')";

export interface MigrationResult {
  applied: string[];
}

export function defaultMigrationsDir(): string {
  return fileURLToPath(new URL('../migrations/', import.meta.url));
}

export async function listMigrationFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir);
  return entries
    .filter((name) => MIGRATION_FILE_PATTERN.test(name))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b));
}

/**
 * Apply pending migrations in numeric order, tracked in schema_migrations.
 *
 * A session-level advisory lock is held for the whole run so concurrent
 * runners (api, worker, setup wizard) serialize instead of racing. Each file
 * runs in its own transaction: earlier migrations stay applied if a later
 * one fails.
 */
export async function runMigrations(
  pool: Pool,
  migrationsDir: string = defaultMigrationsDir()
): Promise<MigrationResult> {
  const files = await listMigrationFiles(migrationsDir);
  const applied: string[] = [];

  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await client.query(`SELECT pg_advisory_lock(${ADVISORY_LOCK_KEY})`);
    try {
      const result = await client.query<{ filename: string }>(
        'SELECT filename FROM schema_migrations'
      );
      const alreadyApplied = new Set(result.rows.map((row) => row.filename));

      for (const filename of files) {
        if (alreadyApplied.has(filename)) continue;

        const sql = await readFile(join(migrationsDir, filename), 'utf-8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw new Error(`Migration ${filename} failed: ${(error as Error).message}`);
        }
        applied.push(filename);
      }
    } finally {
      await client.query(`SELECT pg_advisory_unlock(${ADVISORY_LOCK_KEY})`);
    }
  } finally {
    client.release();
  }

  return { applied };
}
