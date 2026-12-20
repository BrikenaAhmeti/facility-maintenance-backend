import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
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

export async function isolateTestDatabase() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required for database tests');
  const url = new URL(connectionString);
  const admin = new Client({ connectionString });
  const name = 'maintenance_e2e_' + randomUUID().replaceAll('-', '');
  await admin.connect();
  try {
    await admin.query('create database ' + name);
  } catch (error) {
    await admin.end();
    throw error;
  }
  url.pathname = '/' + name;
  process.env.DATABASE_URL = url.href;
  return async () => {
    try {
      await admin.query('drop database ' + name);
    } finally {
      process.env.DATABASE_URL = connectionString;
      await admin.end();
    }
  };
}
