// Verificación estática del compose de producción (AUT-33): `pnpm prod:check` (también en `pnpm verify`).
// Renderiza ops/prod/compose.yaml con `docker compose config` (así lo que se revisa es lo que compose va a ejecutar, con los
// `env_file` ya resueltos) usando las plantillas SIN valores de ops/prod/env/ en un directorio temporal, y falla si:
//   - un contenedor recibe una clave que no le corresponde (mínimo privilegio, AUT-30), o falta una que necesita;
//   - algún puerto se publica fuera de 127.0.0.1 (o lo publica alguien que no sea `db`);
//   - reaparecen Caddy o Mailpit, cambia la IP de TRUSTED_PROXIES o se pisan los límites por IP;
//   - se pierden redes, aliases, tags por variable, healthchecks, restart o el hardening;
//   - una plantilla trae un valor.
// Nunca imprime valores: los mensajes nombran servicios y claves.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROD_DIR = dirname(fileURLToPath(import.meta.url));
export const COMPOSE_FILE = join(PROD_DIR, 'compose.yaml');
export const EXAMPLES_DIR = join(PROD_DIR, 'env');

export const EDGE_PROXY_IP = '172.30.0.2';
const AUTH_IMAGE = 'nexo-auth-service';
const PORTAL_IMAGE = 'nexo-auth-portal';
const EXPECTED_SERVICES = ['auth', 'db', 'migrate', 'portal', 'setup'];
const AUTH_LIKE = ['auth', 'setup'];
const HARDENED = ['auth', 'migrate', 'portal', 'setup'];
const LONG_LIVED = ['auth', 'db', 'portal'];
const ONE_SHOT = ['migrate', 'setup'];

// Qué archivo del host lleva qué claves (todas obligatorias en la plantilla, todas vacías).
export const ENV_TEMPLATES: Record<string, string[]> = {
  'auth.env': ['DATABASE_URL', 'OIDC_ISSUER', 'OIDC_JWKS', 'OIDC_COOKIE_KEYS', 'SIGNUP_CODE_KEY', 'PII_HASH_KEY', 'MAIL_SMTP_URL', 'MAIL_FROM'],
  'auth-migrate.env': ['MIGRATIONS_DATABASE_URL'],
  'auth-db.env': ['POSTGRES_PASSWORD', 'NEXO_AUTH_OWNER_PASSWORD', 'NEXO_AUTH_APP_PASSWORD'],
};

// Lista blanca para los contenedores que no corren el servicio; lista negra para auth/setup (tienen toda la config).
const ALLOWED: Record<string, RegExp> = {
  db: /^(POSTGRES_USER|POSTGRES_DB|POSTGRES_PASSWORD|NEXO_AUTH_OWNER_PASSWORD|NEXO_AUTH_APP_PASSWORD)$/,
  migrate: /^MIGRATIONS_DATABASE_URL$/,
  portal: /^(HOST|PORT)$/,
};
const FORBIDDEN_AUTH = /^(POSTGRES_.*|NEXO_AUTH_OWNER_PASSWORD|NEXO_AUTH_APP_PASSWORD|MIGRATIONS_DATABASE_URL|BACKUP_.*|RESTORE_.*|SEED_.*|STAGING_.*|MAIL_ALLOWED_RECIPIENTS)$/;
// Los límites por IP del staging (100000) apagan los frenos: en producción, los defaults del servicio.
const IP_LIMITS = /^(LOGIN_IP_LIMIT|SIGNUP_IP_LIMIT|SIGNUP_VERIFY_IP_LIMIT|RECOVERY_IP_LIMIT|RECOVERY_VERIFY_IP_LIMIT|REQUEST_LIMIT_PER_MIN)$/;
const REQUIRED_AUTH = [...(ENV_TEMPLATES['auth.env'] ?? []), 'NODE_ENV', 'HOST', 'PORT', 'TRUSTED_PROXIES', 'MAIL_DELIVERY'];

type Port = { host_ip?: string; published?: string | number; target?: number };
type ServiceNetwork = { aliases?: string[] } | null;
export type ComposeService = {
  image?: string;
  pull_policy?: string;
  environment?: Record<string, string | null>;
  ports?: Port[];
  networks?: Record<string, ServiceNetwork>;
  restart?: string;
  healthcheck?: { test?: string[]; disable?: boolean };
  read_only?: boolean;
  cap_drop?: string[];
  security_opt?: string[];
  profiles?: string[];
  privileged?: boolean;
  cap_add?: string[];
  network_mode?: string;
  volumes?: { source?: string; target?: string }[];
};
export type ComposeConfig = {
  services: Record<string, ComposeService>;
  networks?: Record<string, { external?: boolean; internal?: boolean; name?: string }>;
};

const envNames = (service: ComposeService | undefined): string[] => Object.keys(service?.environment ?? {});

export const checkCompose = (config: ComposeConfig, tags: { auth: string; portal: string }): string[] => {
  const problems: string[] = [];
  const services = config.services ?? {};
  const names = Object.keys(services).sort();
  if (names.join(',') !== EXPECTED_SERVICES.join(',')) problems.push(`servicios: se esperaban ${EXPECTED_SERVICES.join(', ')} y hay ${names.join(', ')}`);

  for (const [name, service] of Object.entries(services)) {
    // Un servicio con perfil no lo ve `up` normal pero sí `--profile x up`: no se admiten (el render usa `--profile '*'`).
    if ((service.profiles ?? []).length > 0) problems.push(`${name} declara profiles (no se admiten en producción)`);
    if (service.privileged) problems.push(`${name}: privileged no se admite`);
    if ((service.cap_add ?? []).length > 0) problems.push(`${name}: cap_add no se admite`);
    if (service.network_mode) problems.push(`${name}: network_mode no se admite`);
    for (const volume of service.volumes ?? []) {
      if (/(^|[\\/])etc[\\/]nexo([\\/]|$)/.test(volume.source ?? '')) problems.push(`${name} monta el directorio de secretos del host`);
    }
    // Puertos: solo db, solo loopback.
    for (const port of service.ports ?? []) {
      if (name !== 'db') problems.push(`${name} publica un puerto (solo db puede, en 127.0.0.1)`);
      else if (port.host_ip !== '127.0.0.1') problems.push(`${name} publica el ${port.target} en ${port.host_ip || '0.0.0.0'} (solo 127.0.0.1)`);
    }
    // Entorno por contenedor.
    const env = envNames(service);
    const allowed = ALLOWED[name];
    if (allowed) {
      const extra = env.filter((key) => !allowed.test(key));
      if (extra.length > 0) problems.push(`${name} recibe claves que no le corresponden: ${extra.join(', ')}`);
    }
    if (AUTH_LIKE.includes(name)) {
      const forbidden = env.filter((key) => FORBIDDEN_AUTH.test(key));
      if (forbidden.length > 0) problems.push(`${name} recibe credenciales prohibidas: ${forbidden.join(', ')}`);
      const limits = env.filter((key) => IP_LIMITS.test(key));
      if (limits.length > 0) problems.push(`${name} pisa límites por IP (en producción van los defaults): ${limits.join(', ')}`);
      const missing = REQUIRED_AUTH.filter((key) => !env.includes(key));
      if (missing.length > 0) problems.push(`${name} no recibe: ${missing.join(', ')}`);
      const e = service.environment ?? {};
      if (e.TRUSTED_PROXIES !== EDGE_PROXY_IP) problems.push(`${name}: TRUSTED_PROXIES tiene que ser exactamente ${EDGE_PROXY_IP} (el Caddy compartido)`);
      if (e.MAIL_DELIVERY !== 'live') problems.push(`${name}: MAIL_DELIVERY tiene que ser live`);
      if (e.NODE_ENV !== 'production') problems.push(`${name}: NODE_ENV tiene que ser production`);
    }
    if (HARDENED.includes(name)) {
      if (service.read_only !== true) problems.push(`${name}: falta read_only`);
      if (!(service.cap_drop ?? []).includes('ALL')) problems.push(`${name}: falta cap_drop ALL`);
      if (!(service.security_opt ?? []).some((opt) => /^no-new-privileges(:true)?$/.test(opt))) problems.push(`${name}: falta no-new-privileges`);
    }
    if (LONG_LIVED.includes(name)) {
      if (service.restart !== 'unless-stopped') problems.push(`${name}: restart tiene que ser unless-stopped`);
      const test = service.healthcheck?.test ?? [];
      if (service.healthcheck?.disable || test.length === 0 || test[0] === 'NONE') problems.push(`${name}: falta healthcheck`);
    }
    if (ONE_SHOT.includes(name) && service.restart !== 'no') problems.push(`${name}: restart tiene que ser "no" (un solo uso)`);
  }

  // Imágenes por tag (deploy por sha) y sin pull: las imágenes se construyen en el host.
  for (const name of ['auth', 'migrate', 'setup']) {
    if (services[name] && services[name].image !== `${AUTH_IMAGE}:${tags.auth}`) problems.push(`${name}: la imagen no sale de AUTH_TAG`);
  }
  if (services.portal && services.portal.image !== `${PORTAL_IMAGE}:${tags.portal}`) problems.push('portal: la imagen no sale de PORTAL_TAG');
  for (const name of ['auth', 'migrate', 'setup', 'portal']) {
    if (services[name] && services[name].pull_policy !== 'never') problems.push(`${name}: pull_policy tiene que ser never (imagen local del host)`);
  }
  if (services.db && services.db.image !== 'postgres:18.4-alpine') problems.push('db: la imagen tiene que ser postgres:18.4-alpine');

  // Redes: edge externa (la del host), interna sin salida; la base nunca en edge.
  const networks = config.networks ?? {};
  if (networks.edge?.external !== true || (networks.edge.name ?? 'edge') !== 'edge') problems.push('la red edge tiene que ser la externa `edge` del host');
  if (networks.interna?.internal !== true) problems.push('la red interna tiene que ser internal: true');
  const inNet = (name: string, net: string): boolean => Object.hasOwn(services[name]?.networks ?? {}, net);
  for (const name of ['db', 'migrate', 'setup']) if (services[name] && inNet(name, 'edge')) problems.push(`${name} no puede estar en edge`);
  for (const name of ['db', 'migrate', 'setup', 'auth']) if (services[name] && !inNet(name, 'interna')) problems.push(`${name} tiene que estar en la red interna`);
  if (services.portal && inNet('portal', 'interna')) problems.push('portal no puede estar en la red interna (no habla con la base)');
  const alias = (name: string): string[] => services[name]?.networks?.edge?.aliases ?? [];
  if (services.auth && !alias('auth').includes('nexo-auth')) problems.push('auth: falta el alias nexo-auth en edge');
  if (services.portal && !alias('portal').includes('nexo-portal')) problems.push('portal: falta el alias nexo-portal en edge');
  for (const [name, service] of Object.entries(services)) {
    for (const net of Object.keys(service.networks ?? {})) {
      if (net !== 'edge' && net !== 'interna' && !(name === 'db' && net === 'db-host')) problems.push(`${name} está en la red ${net} (no prevista)`);
    }
  }
  return problems;
};

// Plantillas: cada clave esperada presente y TODAS vacías (las plantillas se versionan; los valores, nunca).
export const checkTemplates = (templates: Record<string, string>): string[] => {
  const problems: string[] = [];
  for (const [file, keys] of Object.entries(ENV_TEMPLATES)) {
    const content = templates[file];
    if (content === undefined) {
      problems.push(`falta la plantilla ${file}.example`);
      continue;
    }
    const found: string[] = [];
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim();
      if (line === '' || line.startsWith('#')) continue;
      const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
      if (!match) {
        problems.push(`${file}.example: línea que no es CLAVE=`);
        continue;
      }
      const [, key, value] = match as unknown as [string, string, string];
      found.push(key);
      if (value !== '') problems.push(`${file}.example: ${key} trae un valor (las plantillas van vacías)`);
      if (!keys.includes(key)) problems.push(`${file}.example: ${key} no corresponde a este archivo`);
    }
    const missing = keys.filter((key) => !found.includes(key));
    if (missing.length > 0) problems.push(`${file}.example: faltan ${missing.join(', ')}`);
  }
  return problems;
};

const readTemplates = (): Record<string, string> =>
  Object.fromEntries(Object.keys(ENV_TEMPLATES).map((file) => {
    try {
      return [file, readFileSync(join(EXAMPLES_DIR, `${file}.example`), 'utf8')];
    } catch {
      return [file, undefined];
    }
  }).filter((entry): entry is [string, string] => entry[1] !== undefined));

// `docker compose config` (con TODOS los perfiles: sin `--profile '*'` omite los servicios con perfil) con las plantillas copiadas a un temporal (NEXO_ENV_DIR). Devuelve el exit code y el JSON.
const renderCompose = (tags: { auth?: string; portal?: string }): { code: number; config?: ComposeConfig; stderr: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'nexo-prod-check-'));
  try {
    for (const file of Object.keys(ENV_TEMPLATES)) copyFileSync(join(EXAMPLES_DIR, `${file}.example`), join(dir, file));
    const env: NodeJS.ProcessEnv = { ...process.env, NEXO_ENV_DIR: dir };
    delete env.AUTH_TAG;
    delete env.PORTAL_TAG;
    if (tags.auth) env.AUTH_TAG = tags.auth;
    if (tags.portal) env.PORTAL_TAG = tags.portal;
    const r = spawnSync('docker', ['compose', '-f', COMPOSE_FILE, '--profile', '*', 'config', '--format', 'json'], { encoding: 'utf8', env });
    const code = r.status ?? 1;
    return { code, stderr: r.stderr ?? '', ...(code === 0 ? { config: JSON.parse(r.stdout) as ComposeConfig } : {}) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export const runProdCheck = (): string[] => {
  const problems = checkTemplates(readTemplates());
  if (problems.length > 0) return problems;
  const tags = { auth: 'check-auth-sha', portal: 'check-portal-sha' };
  const rendered = renderCompose(tags);
  if (rendered.code !== 0 || !rendered.config) return [`docker compose config falló (código ${rendered.code}): ${rendered.stderr.trim().split(/\r?\n/).pop() ?? ''}`];
  problems.push(...checkCompose(rendered.config, tags));
  // Sin tags, compose tiene que negarse (nunca `latest` ni `local` por omisión).
  if (renderCompose({ portal: tags.portal }).code === 0) problems.push('compose arranca sin AUTH_TAG (tiene que ser obligatoria)');
  if (renderCompose({ auth: tags.auth }).code === 0) problems.push('compose arranca sin PORTAL_TAG (tiene que ser obligatoria)');
  return problems;
};

if (import.meta.main) {
  const problems = runProdCheck();
  for (const problem of problems) console.log(`FAIL ${problem}`);
  console.log(problems.length === 0 ? 'prod check: OK' : `\nprod check: ${problems.length} problema(s)`);
  process.exit(problems.length === 0 ? 0 : 1);
}
