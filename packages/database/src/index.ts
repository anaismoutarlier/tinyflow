import { readFileSync } from 'fs';
import { join } from 'path';
import { Pool, Client } from 'pg';

export type { DatabaseSchema, User, Workflow, WorkflowVersion, Run, StepExecution, StepAttempt, Job } from './schema.js';
export { DatabaseClient, type Job, type StepExecution, type Run, type WorkflowVersion } from './queries.js';

export class Database {
  private pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  async migrate(): Promise<void> {
    const client = await this.pool.connect();
    try {
      const migrationPath = join(import.meta.url.replace('file://', ''), '../../migrations/001_initial.sql');
      const sql = readFileSync(migrationPath, 'utf-8');
      await client.query(sql);
      console.log('✓ Migrations applied successfully');
    } finally {
      client.release();
    }
  }

  async query(text: string, params?: unknown[]): Promise<any> {
    return this.pool.query(text, params);
  }

  async transaction<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export { Client, Pool };
