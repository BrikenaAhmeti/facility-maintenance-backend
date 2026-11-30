import { sql } from 'drizzle-orm';
import { existsSync, globSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { loadEnvFile } from 'node:process';
import { Database } from './database';

async function seed() {
  const files = globSync('seeds/*.sql').sort();
  if (files.length === 0) {
    console.log('No seed SQL files found in seeds/.');
    return;
  }

  if (existsSync('.env')) loadEnvFile();
  const database = new Database();
  try {
    await database.client.transaction(async (transaction) => {
      for (const file of files) {
        await transaction.execute(sql.raw(await readFile(file, 'utf8')));
      }
    });
  } finally {
    await database.onModuleDestroy();
  }
}

if (require.main === module) void seed();
