import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Database } from '../src/database/database';

export async function migrateTestDatabase(database: Database['client']) {
  const connection = await database.$client.connect();
  try {
    await connection.query(
      "select pg_advisory_lock(hashtextextended('maintenance:e2e:migrations', 0))",
    );
    await migrate(drizzle(connection), { migrationsFolder: 'migrations' });
  } finally {
    connection.release(true);
  }
}
