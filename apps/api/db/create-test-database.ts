// A database of its own for each test file, so files can run at the same time.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { seed } from './seed';

const withDatabase = (url: string, name: string) => {
  const changed = new URL(url);
  changed.pathname = `/${name}`;
  return changed.toString();
};

async function asAdmin(url: string, work: (client: Client) => Promise<unknown>) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await work(client);
  } finally {
    await client.end();
  }
}

/** Runs every migration in order and adds the synthetic data. */
export async function createTestDatabase(adminUrl: string, appUrl: string, password: string) {
  const name = `doc2u_test_${randomBytes(6).toString('hex')}`;
  const ownAdminUrl = withDatabase(adminUrl, name);
  await asAdmin(adminUrl, (c) => c.query(`create database ${name}`));
  await asAdmin(ownAdminUrl, async (c) => {
    for (const file of readdirSync(__dirname)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      // The role belongs to the whole server and exists already, because the tests sign in as it.
      const migration = readFileSync(join(__dirname, file), 'utf8');
      await c.query(migration.replace(/^create role doc2u_app .*$/m, ''));
    }
  });
  await seed(ownAdminUrl, password);
  return {
    adminUrl: ownAdminUrl,
    appUrl: withDatabase(appUrl, name),
    drop: () => asAdmin(adminUrl, (c) => c.query(`drop database ${name} with (force)`)),
  };
}
