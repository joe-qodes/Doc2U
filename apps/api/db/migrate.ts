// Applies new .sql files in order, sets the API role's password and seeds an empty database.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { seed } from './seed';

async function main() {
  const { DATABASE_ADMIN_URL: url, APP_DB_PASSWORD: appPassword, SEED_PASSWORD } = process.env;
  if (!url || !appPassword) throw new Error('Set DATABASE_ADMIN_URL and APP_DB_PASSWORD');
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    await db.query('create table if not exists schema_migrations(name text primary key)');
    const done = new Set(
      (await db.query('select name from schema_migrations')).rows.map((r) => r.name),
    );
    for (const file of readdirSync(__dirname)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      if (done.has(file)) continue;
      await db.query('begin');
      await db.query(readFileSync(join(__dirname, file), 'utf8'));
      await db.query('insert into schema_migrations values ($1)', [file]);
      await db.query('commit');
      console.log('applied', file);
    }
    await db.query(`alter role doc2u_app password ${db.escapeLiteral(appPassword)}`);
    const empty = (await db.query('select 1 from hospitals limit 1')).rowCount === 0;
    if (empty && SEED_PASSWORD) await seed(url, SEED_PASSWORD);
  } finally {
    await db.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
