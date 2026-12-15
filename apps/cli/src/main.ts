import crypto from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { input, password, confirm } from '@inquirer/prompts';
import { Pool } from 'pg';
import { runMigrations, setRoleLogin } from '@tinyflow/database';
import { hashPassword } from '@tinyflow/auth';
import { COMMANDS, commandOf } from './commands.js';
import { runCredentialsKeygen, runCredentialsReseal } from './credentials.js';
import { runSetup, PoolLike } from './setup.js';

async function writeEnv(databaseUrl: string): Promise<void> {
  const line = `DATABASE_URL=${databaseUrl}`;
  let content = '';
  try {
    content = await readFile('.env', 'utf-8');
  } catch {
    // no .env yet
  }
  if (/^DATABASE_URL=.*$/m.test(content)) {
    content = content.replace(/^DATABASE_URL=.*$/m, line);
  } else {
    content = content.length > 0 && !content.endsWith('\n') ? `${content}\n${line}\n` : `${content}${line}\n`;
  }
  await writeFile('.env', content, 'utf-8');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = commandOf(process.argv.slice(2));
  if (command === null) {
    console.error(`✗ Unknown command ${JSON.stringify(process.argv[2])}. Without a command this is the setup wizard; the commands are ${COMMANDS.join(', ')}.`);
    process.exit(1);
  }
  if (command === 'credentials-keygen') {
    // The two lines go to standard output and what to do with them to standard error, so that the lines can be redirected.
    process.exit(runCredentialsKeygen({ out: console.log, note: console.error }));
  }
  if (command === 'credentials-reseal') {
    const exitCode = await runCredentialsReseal({
      env: process.env,
      createPool: (connectionString) => new Pool({ connectionString }) as unknown as PoolLike,
      log: console.log,
      error: console.error
    });
    process.exit(exitCode);
  }

  const interactive = process.stdin.isTTY === true && !process.argv.includes('--non-interactive');

  const exitCode = await runSetup({
    env: process.env,
    interactive,
    prompts: {
      input,
      password: (options) => password({ ...options, mask: '*' }),
      confirm
    },
    createPool: (connectionString) => new Pool({ connectionString }) as unknown as PoolLike,
    runMigrations: (pool) => runMigrations(pool as unknown as Pool),
    setRoleLogin: (pool, role, password) => setRoleLogin(pool as unknown as Pool, role, password),
    hashPassword,
    randomUUID: () => crypto.randomUUID(),
    log: console.log,
    error: console.error,
    writeEnv
  });
  process.exit(exitCode);
}
