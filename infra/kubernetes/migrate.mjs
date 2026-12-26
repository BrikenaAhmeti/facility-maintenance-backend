import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import pg from 'pg';

const source = '/migration-files';
const folder = await mkdtemp('/tmp/facility-migrations-');
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });

try {
  const meta = join(folder, 'meta');
  await mkdir(meta);
  await symlink(join(source, '_journal.json'), join(meta, '_journal.json'));
  for (const file of await readdir(source)) {
    if (file.endsWith('.sql')) await symlink(join(source, file), join(folder, file));
  }
  await client.connect();
  await client.query("select pg_advisory_lock(hashtextextended('facility:schema', 0))");
  await migrate(drizzle(client), { migrationsFolder: folder });
} finally {
  await client.end();
  await rm(folder, { recursive: true });
}
