// Genera los archivos de entorno del staging local (AUT-30 D10): secretos FRESCOS, solo si no existen. Nunca imprime valores.
// Quedan ignorados por git (`.env.*`). `pnpm staging:env`.
//
// Mínimo privilegio: cada contenedor ve solo lo que necesita, así que son cuatro archivos y ninguno se comparte de más.
//   .env.staging  interpolación de compose y contenedor `db`: contraseñas de postgres (superusuario) y de los roles
//   .env.auth     config del servicio (auth, setup y migrate): OIDC, correo y DATABASE_URL del rol app
//   .env.migrate  SOLO migrate: MIGRATIONS_DATABASE_URL (rol dueño del esquema)
//   .env.host     SOLO el host (seed.ts y smoke.ts): URL de la base publicada y SEED_*; ningún contenedor lo carga
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateDevKeys } from '../../src/cli/dev-keys.ts';

export const STAGING_DIR = dirname(fileURLToPath(import.meta.url));
export const ENV_INTERPOLATION = join(STAGING_DIR, '.env.staging');
export const ENV_AUTH = join(STAGING_DIR, '.env.auth');
export const ENV_MIGRATE = join(STAGING_DIR, '.env.migrate');
export const ENV_HOST = join(STAGING_DIR, '.env.host');
export const ENV_FILES = [ENV_INTERPOLATION, ENV_AUTH, ENV_MIGRATE, ENV_HOST];

export const ISSUER = 'https://auth.localhost:8443/oidc';
export const DB_HOST_PORT = 5439;

const secret = (bytes = 24): string => randomBytes(bytes).toString('base64url');

// Entre comillas simples (sin interpolación ni escapes) para que compose y `node --env-file` lean igual el JSON.
const q = (value: string): string => `'${value}'`;

export const buildEnvFiles = (): Record<string, string> => {
  const keys = generateDevKeys();
  const postgres = secret();
  const owner = secret();
  const app = secret();
  const seedPassword = secret(18);
  const header = (what: string): string => `# Staging local (AUT-30): ${what}. Generado por \`pnpm staging:env\`; secretos frescos, no se versiona.`;
  const join2 = (lines: string[]): string => `${lines.join('\n')}\n`;
  return {
    [ENV_INTERPOLATION]: join2([
      header('interpolación de compose y contenedor db'),
      `POSTGRES_PASSWORD=${postgres}`,
      `NEXO_AUTH_OWNER_PASSWORD=${owner}`,
      `NEXO_AUTH_APP_PASSWORD=${app}`,
    ]),
    [ENV_AUTH]: join2([
      header('config del servicio (auth, setup y migrate)'),
      'NODE_ENV=production',
      `OIDC_ISSUER=${ISSUER}`,
      `OIDC_JWKS=${q(keys.jwks)}`,
      `OIDC_COOKIE_KEYS=${keys.cookieKeys}`,
      `SIGNUP_CODE_KEY=${keys.signupCodeKey}`,
      `PII_HASH_KEY=${keys.piiHashKey}`,
      'MAIL_SMTP_URL=smtp://mail:1025',
      `MAIL_FROM=${q('NEXO <no-reply@nexo.localhost>')}`,
      'MAIL_DELIVERY=sandbox',
      `DATABASE_URL=postgres://nexo_auth_app:${app}@db:5432/nexo_auth`,
    ]),
    [ENV_MIGRATE]: join2([
      header('solo el one-shot de migrar'),
      `MIGRATIONS_DATABASE_URL=postgres://nexo_auth_owner:${owner}@db:5432/nexo_auth`,
    ]),
    [ENV_HOST]: join2([
      header('solo el host (`pnpm staging:seed` y `pnpm staging:smoke`); ningún contenedor lo carga'),
      `STAGING_HOST_DATABASE_URL=postgres://nexo_auth_app:${app}@127.0.0.1:${DB_HOST_PORT}/nexo_auth`,
      '# Seed (SEED_*): el usuario de prueba con el que corre la integración del Portal (E2E_AUTH_EMAIL / E2E_AUTH_PASSWORD).',
      'SEED_TENANT_ID=0198a0b2-0000-7000-8000-000000000001',
      'SEED_TENANT_NAME=Empresa de prueba',
      'SEED_APP_SLUG=brujula',
      'SEED_APP_NAME=Brújula',
      'SEED_CLIENT_ID=brujula-dev',
      'SEED_CLIENT_REDIRECT_URIS=http://localhost:5173/api/v1/auth/nexo/callback',
      'SEED_USER_EMAIL=dev@example.com',
      `SEED_USER_PASSWORD=${seedPassword}`,
    ]),
  };
};

// `wx`: nunca pisa un archivo existente (los volúmenes ya tienen las contraseñas viejas). Si falta alguno hay que
// empezar de cero (`reset`), porque las contraseñas de los demás ya no coinciden. Devuelve true si los creó.
export const ensureEnvFiles = (): boolean => {
  const present = ENV_FILES.filter((file) => existsSync(file));
  if (present.length === ENV_FILES.length) return false;
  if (present.length > 0) throw new Error('Los archivos de entorno del staging están incompletos: corré `node ops/staging/cli.ts reset` y volvé a levantar.');
  for (const [file, content] of Object.entries(buildEnvFiles())) writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
  return true;
};

if (import.meta.main) {
  console.log(ensureEnvFiles() ? 'Archivos de entorno del staging creados (secretos nuevos; no se muestran).' : 'Los archivos de entorno del staging ya existen: no se tocan.');
}
