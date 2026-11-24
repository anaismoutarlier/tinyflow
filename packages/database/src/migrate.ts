import { Pool } from 'pg';
import { runMigrations } from './migrator.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}

const pool = new Pool({ connectionString });
try {
  const { applied } = await runMigrations(pool);
  if (applied.length === 0) {
    console.log('✓ Database is up to date, no migrations to apply');
  } else {
    for (const filename of applied) {
      console.log(`✓ Applied ${filename}`);
    }
  }
} catch (error) {
  console.error('✗ Migration failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
