import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { defaultMigrationsDir, listMigrationFiles, runMigrations } from '../migrator.js';

interface Call {
  text: string;
  params?: unknown[];
}

function createFakePool(options: { appliedFilenames?: string[]; failOnSql?: string } = {}) {
  const calls: Call[] = [];
  const client = {
    async query(text: string, params?: unknown[]) {
      calls.push({ text, params });
      if (options.failOnSql && text.includes(options.failOnSql)) {
        throw new Error('simulated migration failure');
      }
      if (text.includes('SELECT filename FROM schema_migrations')) {
        return { rows: (options.appliedFilenames ?? []).map((f) => ({ filename: f })) };
      }
      return { rows: [] };
    },
    release() {}
  };
  const pool = { connect: async () => client };
  return { pool: pool as never, calls };
}

async function withMigrationsDir(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'tinyflow-migrations-'));
  try {
    for (const [name, sql] of Object.entries(files)) {
      await writeFile(join(dir, name), sql, 'utf-8');
    }
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('defaultMigrationsDir', () => {
  it('resolves to an absolute, OS-correct path', () => {
    const dir = defaultMigrationsDir();
    expect(isAbsolute(dir)).toBe(true);
    if (process.platform === 'win32') {
      // The old import.meta.url.replace('file://', '') approach produced /C:/... paths
      expect(dir).toMatch(/^[A-Za-z]:\\/);
    }
    expect(dir).toContain('migrations');
  });
});

describe('listMigrationFiles', () => {
  it('returns only NNN_*.sql files sorted numerically', async () => {
    await withMigrationsDir(
      {
        '010_third.sql': '-- c',
        '002_second.sql': '-- b',
        '001_first.sql': '-- a',
        'notes.txt': 'not a migration',
        'helper.sql': 'no numeric prefix'
      },
      async (dir) => {
        expect(await listMigrationFiles(dir)).toEqual([
          '001_first.sql',
          '002_second.sql',
          '010_third.sql'
        ]);
      }
    );
  });
});

describe('runMigrations', () => {
  it('applies only unapplied migrations, in order, recording each filename', async () => {
    await withMigrationsDir(
      {
        '001_first.sql': 'CREATE TABLE first_marker (id int);',
        '002_second.sql': 'CREATE TABLE second_marker (id int);'
      },
      async (dir) => {
        const { pool, calls } = createFakePool({ appliedFilenames: ['001_first.sql'] });
        const result = await runMigrations(pool, dir);

        expect(result.applied).toEqual(['002_second.sql']);
        expect(calls.some((c) => c.text.includes('second_marker'))).toBe(true);
        expect(calls.some((c) => c.text.includes('first_marker'))).toBe(false);

        const record = calls.find((c) => c.text.includes('INSERT INTO schema_migrations'));
        expect(record?.params).toEqual(['002_second.sql']);
      }
    );
  });

  it('takes the advisory lock before reading schema_migrations', async () => {
    await withMigrationsDir({ '001_first.sql': 'SELECT 1;' }, async (dir) => {
      const { pool, calls } = createFakePool();
      await runMigrations(pool, dir);

      const lockIndex = calls.findIndex((c) => c.text.includes('pg_advisory_lock'));
      const readIndex = calls.findIndex((c) =>
        c.text.includes('SELECT filename FROM schema_migrations')
      );
      expect(lockIndex).toBeGreaterThanOrEqual(0);
      expect(readIndex).toBeGreaterThan(lockIndex);
    });
  });

  it('wraps each migration in a transaction and rolls back on failure', async () => {
    await withMigrationsDir(
      {
        '001_first.sql': 'CREATE TABLE first_marker (id int);',
        '002_second.sql': 'CREATE TABLE broken_marker (id int);'
      },
      async (dir) => {
        const { pool, calls } = createFakePool({ failOnSql: 'broken_marker' });

        await expect(runMigrations(pool, dir)).rejects.toThrow(/002_second\.sql/);

        // 001 committed, 002 rolled back and never recorded
        const commits = calls.filter((c) => c.text === 'COMMIT');
        expect(commits).toHaveLength(1);
        expect(calls.some((c) => c.text === 'ROLLBACK')).toBe(true);
        const recorded = calls
          .filter((c) => c.text.includes('INSERT INTO schema_migrations'))
          .map((c) => c.params?.[0]);
        expect(recorded).toEqual(['001_first.sql']);

        // lock is released even on failure
        expect(calls.some((c) => c.text.includes('pg_advisory_unlock'))).toBe(true);
      }
    );
  });
});
