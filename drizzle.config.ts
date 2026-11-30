import { defineConfig } from 'drizzle-kit';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { readDatabaseUrl } from './src/database/database-url';

if (existsSync('.env')) loadEnvFile();

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/database/**/*-schema.ts',
  out: './migrations',
  dbCredentials: process.env.DATABASE_URL ? { url: readDatabaseUrl() } : undefined,
});
