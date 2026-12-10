// `pnpm staging:seed` (AUT-30 D10): corre el seed de desarrollo contra la base del staging publicada en 127.0.0.1:5439,
// con NODE_ENV=development SOLO para ese proceso. El seed sigue negándose a producción y a bases no locales
// (src/cli/seed-dev.ts). El entorno del staging llega por `node --env-file`.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(fileURLToPath(import.meta.url), '..', '..', '..');
const hostUrl = process.env.STAGING_HOST_DATABASE_URL;
if (!hostUrl) {
  console.error('Falta STAGING_HOST_DATABASE_URL en el entorno del staging: borrá el archivo y corré pnpm staging:up para regenerarlo.');
  process.exit(1);
}

const result = spawnSync('node', ['src/cli/seed-dev.ts'], {
  cwd: repo,
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: 'development', DATABASE_URL: hostUrl },
});
process.exit(result.status ?? 1);
