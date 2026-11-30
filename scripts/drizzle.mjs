import { spawnSync } from 'node:child_process';
import { log } from 'node:console';
import { globSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const [command, ...args] = process.argv.slice(2);
const generating = command === 'generate';
const files = generating ? 'src/database/**/*-schema.ts' : 'migrations/*.sql';

if (globSync(files).length === 0) {
  log(generating ? 'No schema files to generate migrations from.' : 'No migrations to apply.');
} else {
  const cli = fileURLToPath(new URL('../node_modules/drizzle-kit/bin.cjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, command, ...args], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
