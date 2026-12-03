import { existsSync } from 'node:fs';

// Solo project `db` (D2). Carga el archivo de entorno local si existe, así `pnpm test` no
// depende de que la shell tenga TEST_DATABASE_URL exportada. La exigencia de la variable vive
// en `testDatabaseUrl()` (helpers.ts): si faltara acá, un throw abortaría TODA la corrida y
// no solo el project `db`.
const LOCAL_ENV_FILE = '.env';

export default function setup(): void {
  if (!process.env.TEST_DATABASE_URL && existsSync(LOCAL_ENV_FILE)) {
    process.loadEnvFile(LOCAL_ENV_FILE);
  }
}
