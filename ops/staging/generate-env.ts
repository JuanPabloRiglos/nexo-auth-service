// Genera los archivos de entorno del staging local (AUT-30 D10): secretos FRESCOS, solo si no existen. Nunca imprime valores.
// Quedan ignorados por git (`.env.*`). `pnpm staging:env`. Si ya existen pero les falta una clave que se sumó después (p. ej.
// PII_HASH_KEY, AUT-32), la agrega sin tocar el resto (AUT-33); si falta una contraseña o una URL de base, pide `reset`.
//
// Mínimo privilegio: cada contenedor ve solo lo que necesita, así que son cuatro archivos y ninguno se comparte de más.
//   .env.staging  interpolación de compose y contenedor `db`: contraseñas de postgres (superusuario) y de los roles
//   .env.auth     config del servicio (auth, setup y migrate): OIDC, correo y DATABASE_URL del rol app
//   .env.migrate  SOLO migrate: MIGRATIONS_DATABASE_URL (rol dueño del esquema)
//   .env.host     SOLO el host (seed.ts y smoke.ts): URL de la base publicada y SEED_*; ningún contenedor lo carga
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateDevKeys } from '../../src/cli/dev-keys.ts';

export const STAGING_DIR = dirname(fileURLToPath(import.meta.url));
export const ENV_INTERPOLATION = join(STAGING_DIR, '.env.staging');
export const ENV_AUTH = join(STAGING_DIR, '.env.auth');
export const ENV_MIGRATE = join(STAGING_DIR, '.env.migrate');
export const ENV_HOST = join(STAGING_DIR, '.env.host');
export const ENV_FILES = [ENV_INTERPOLATION, ENV_AUTH, ENV_MIGRATE, ENV_HOST];
const envPaths = (dir: string) => ({
  interpolation: join(dir, '.env.staging'), auth: join(dir, '.env.auth'), migrate: join(dir, '.env.migrate'), host: join(dir, '.env.host'),
});

export const ISSUER = 'https://auth.localhost:8443/oidc';
export const DB_HOST_PORT = 5439;

const secret = (bytes = 24): string => randomBytes(bytes).toString('base64url');

// Entre comillas simples (sin interpolación ni escapes) para que compose y `node --env-file` lean igual el JSON.
const q = (value: string): string => `'${value}'`;

export const buildEnvFiles = (dir: string = STAGING_DIR): Record<string, string> => {
  const paths = envPaths(dir);
  const keys = generateDevKeys();
  const postgres = secret();
  const owner = secret();
  const app = secret();
  const seedPassword = secret(18);
  const header = (what: string): string => `# Staging local (AUT-30): ${what}. Generado por \`pnpm staging:env\`; secretos frescos, no se versiona.`;
  const join2 = (lines: string[]): string => `${lines.join('\n')}\n`;
  return {
    [paths.interpolation]: join2([
      header('interpolación de compose y contenedor db'),
      `POSTGRES_PASSWORD=${postgres}`,
      `NEXO_AUTH_OWNER_PASSWORD=${owner}`,
      `NEXO_AUTH_APP_PASSWORD=${app}`,
    ]),
    [paths.auth]: join2([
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
    [paths.migrate]: join2([
      header('solo el one-shot de migrar'),
      `MIGRATIONS_DATABASE_URL=postgres://nexo_auth_owner:${owner}@db:5432/nexo_auth`,
    ]),
    [paths.host]: join2([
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

// Claves atadas al volumen de la base (o al usuario ya sembrado): si faltan, no se pueden inventar; hay que empezar de cero.
const TIED_TO_VOLUME = /^(POSTGRES_PASSWORD|NEXO_AUTH_OWNER_PASSWORD|NEXO_AUTH_APP_PASSWORD|DATABASE_URL|MIGRATIONS_DATABASE_URL|STAGING_HOST_DATABASE_URL|SEED_USER_PASSWORD)$/;
const keyOf = (line: string): string | undefined => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1];

export type EnsureResult = { created: boolean; added: string[] };

// `wx`: nunca pisa un archivo existente (los volúmenes ya tienen las contraseñas viejas). Si falta alguno hay que
// empezar de cero (`reset`), porque las contraseñas de los demás ya no coinciden. Si están todos, suma al final las claves
// nuevas independientes de la base (devuelve sus NOMBRES, nunca valores).
export const ensureEnvFiles = (dir: string = STAGING_DIR): EnsureResult => {
  const fresh = buildEnvFiles(dir);
  const files = Object.keys(fresh);
  const present = files.filter((file) => existsSync(file));
  if (present.length === 0) {
    for (const [file, content] of Object.entries(fresh)) writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
    return { created: true, added: [] };
  }
  if (present.length < files.length) throw new Error('Los archivos de entorno del staging están incompletos: corré `node ops/staging/cli.ts reset` y volvé a levantar.');
  const added: string[] = [];
  const pending: [string, string[]][] = [];
  for (const [file, content] of Object.entries(fresh)) {
    const current = readFileSync(file, 'utf8');
    const have = new Set(current.split(/\r?\n/).map(keyOf).filter(Boolean));
    const missing = content.split('\n').filter((line) => {
      const key = keyOf(line);
      return key !== undefined && !have.has(key);
    });
    const tied = missing.map((line) => keyOf(line) as string).filter((key) => TIED_TO_VOLUME.test(key));
    if (tied.length > 0) throw new Error(`Al staging le faltan ${tied.join(', ')} (atadas a la base): corré \`node ops/staging/cli.ts reset\` y volvé a levantar.`);
    if (missing.length > 0) pending.push([file, missing]);
  }
  // Recién acá se escribe: si algún archivo pedía reset, no quedó ninguno a medio actualizar.
  for (const [file, lines] of pending) {
    const current = readFileSync(file, 'utf8');
    appendFileSync(file, `${current === '' || current.endsWith('\n') ? '' : '\n'}${lines.join('\n')}\n`);
    added.push(...lines.map((line) => keyOf(line) as string));
  }
  return { created: false, added };
};

export const describeEnsure = ({ created, added }: EnsureResult): string => {
  if (created) return 'Archivos de entorno del staging creados (secretos nuevos; no se muestran).';
  if (added.length > 0) return `Archivos de entorno del staging actualizados: se agregaron ${added.join(', ')} (valores nuevos; no se muestran).`;
  return 'Los archivos de entorno del staging ya existen y están completos: no se tocan.';
};

if (import.meta.main) {
  console.log(describeEnsure(ensureEnvFiles()));
}
