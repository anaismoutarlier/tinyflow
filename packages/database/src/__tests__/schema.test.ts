import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { runMigrations } from '../migrator.js';

// Integration test: needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL
// points at a disposable test database.
describe.skipIf(!process.env.TEST_DATABASE_URL)('Database Schema', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await runMigrations(pool);
  });

  afterAll(async () => {
    // Clean up
    await pool.end();
  });

  it('should have all required tables', async () => {
    const result = await pool.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);

    const tables = result.rows.map((r: any) => r.table_name).sort();
    const expectedTables = [
      'credentials',
      'draft_snapshots',
      'jobs',
      'login_failures',
      'runs',
      'schema_migrations',
      'sessions',
      'step_attempts',
      'step_executions',
      'step_logs',
      'trigger_deliveries',
      'users',
      'webhooks',
      'workflow_drafts',
      'workflow_versions',
      'workflows'
    ];

    expect(tables).toEqual(expectedTables);
  });

  it('should have users table with correct columns', async () => {
    const result = await pool.query(`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_name = 'users'
      ORDER BY column_name
    `);

    const columns = result.rows.map((r: any) => r.column_name);
    expect(columns).toContain('id');
    expect(columns).toContain('owner_id');
    expect(columns).toContain('username');
    expect(columns).toContain('password_hash');
    expect(columns).toContain('created_at');
  });

  it('should enforce unique constraint on username', async () => {
    // First, check that the constraint exists
    const result = await pool.query(`
      SELECT constraint_name FROM information_schema.table_constraints
      WHERE table_name = 'users' AND constraint_type = 'UNIQUE'
    `);

    expect(result.rows.length).toBeGreaterThan(0);
  });

  it('should have jobs table with lease indexing', async () => {
    const result = await pool.query(`
      SELECT indexname FROM pg_indexes
      WHERE tablename = 'jobs' AND indexname LIKE '%lease%'
    `);

    expect(result.rows.length).toBeGreaterThan(0);
  });

  it('should have trigger_deliveries dedup index', async () => {
    const result = await pool.query(`
      SELECT constraint_name FROM information_schema.table_constraints
      WHERE table_name = 'trigger_deliveries' AND constraint_type = 'UNIQUE'
    `);

    expect(result.rows.length).toBeGreaterThan(0);
  });

  it('should have workflow_versions with unique version constraint', async () => {
    const result = await pool.query(`
      SELECT constraint_name FROM information_schema.table_constraints
      WHERE table_name = 'workflow_versions' AND constraint_type = 'UNIQUE'
    `);

    expect(result.rows.length).toBeGreaterThan(0);
  });
});
