import { describe, expect, it } from 'vitest';

import { checkCompose, checkTemplates, type ComposeConfig } from '../../ops/prod/check.ts';

// AUT-33: el chequeo del compose de producción tiene que romper con cada regresión de mínimo privilegio o exposición.
const TAGS = { auth: 'abc1234', portal: 'def5678' };
const hardening = { read_only: true, cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'] };
const authEnv = (): Record<string, string> => ({
  NODE_ENV: 'production', HOST: '0.0.0.0', PORT: '3100', TRUSTED_PROXIES: '172.30.0.2', MAIL_DELIVERY: 'live',
  DATABASE_URL: '', OIDC_ISSUER: '', OIDC_JWKS: '', OIDC_COOKIE_KEYS: '', SIGNUP_CODE_KEY: '', PII_HASH_KEY: '', MAIL_SMTP_URL: '', MAIL_FROM: '',
});
const health = { test: ['CMD', 'x'] };

const valid = (): ComposeConfig => ({
  services: {
    db: {
      image: 'postgres:18.4-alpine', restart: 'unless-stopped', healthcheck: health,
      environment: { POSTGRES_USER: 'nexo_admin', POSTGRES_DB: 'nexo_auth', POSTGRES_PASSWORD: '', NEXO_AUTH_OWNER_PASSWORD: '', NEXO_AUTH_APP_PASSWORD: '' },
      ports: [{ host_ip: '127.0.0.1', target: 5432, published: '5439' }],
      networks: { interna: null, 'db-host': null },
    },
    migrate: {
      image: `nexo-auth-service:${TAGS.auth}`, pull_policy: 'never', restart: 'no', ...hardening,
      environment: { MIGRATIONS_DATABASE_URL: '' }, networks: { interna: null },
    },
    setup: {
      image: `nexo-auth-service:${TAGS.auth}`, pull_policy: 'never', restart: 'no', ...hardening,
      environment: authEnv(), networks: { interna: null },
    },
    auth: {
      image: `nexo-auth-service:${TAGS.auth}`, pull_policy: 'never', restart: 'unless-stopped', healthcheck: health, ...hardening,
      environment: authEnv(), networks: { interna: {}, edge: { aliases: ['nexo-auth'] } },
    },
    portal: {
      image: `nexo-auth-portal:${TAGS.portal}`, pull_policy: 'never', restart: 'unless-stopped', healthcheck: health, ...hardening,
      environment: { HOST: '0.0.0.0', PORT: '4321' }, networks: { edge: { aliases: ['nexo-portal'] } },
    },
  },
  networks: { edge: { name: 'edge', external: true }, interna: { internal: true }, 'db-host': {} },
});

const mutate = (fn: (c: ComposeConfig) => void): string[] => {
  const config = valid();
  fn(config);
  return checkCompose(config, TAGS);
};

describe('checkCompose (AUT-33)', () => {
  it('acepta el compose esperado', () => {
    expect(checkCompose(valid(), TAGS)).toEqual([]);
  });

  it.each([
    ['auth recibe la credencial del dueño', (c: ComposeConfig) => { c.services.auth!.environment!.MIGRATIONS_DATABASE_URL = ''; }, /auth recibe credenciales prohibidas: MIGRATIONS_DATABASE_URL/],
    ['setup recibe la contraseña de postgres', (c: ComposeConfig) => { c.services.setup!.environment!.POSTGRES_PASSWORD = ''; }, /setup recibe credenciales prohibidas: POSTGRES_PASSWORD/],
    ['auth recibe variables de backup', (c: ComposeConfig) => { c.services.auth!.environment!.BACKUP_ENCRYPTION_KEY = ''; }, /BACKUP_ENCRYPTION_KEY/],
    ['migrate recibe la config del servicio', (c: ComposeConfig) => { c.services.migrate!.environment!.OIDC_JWKS = ''; }, /migrate recibe claves que no le corresponden: OIDC_JWKS/],
    ['portal recibe DATABASE_URL', (c: ComposeConfig) => { c.services.portal!.environment!.DATABASE_URL = ''; }, /portal recibe claves que no le corresponden: DATABASE_URL/],
    ['db recibe DATABASE_URL', (c: ComposeConfig) => { c.services.db!.environment!.DATABASE_URL = ''; }, /db recibe claves que no le corresponden/],
    ['db publica en 0.0.0.0', (c: ComposeConfig) => { c.services.db!.ports = [{ host_ip: '0.0.0.0', target: 5432 }]; }, /db publica el 5432 en 0\.0\.0\.0/],
    ['db publica sin host_ip', (c: ComposeConfig) => { c.services.db!.ports = [{ target: 5432 }]; }, /en 0\.0\.0\.0/],
    ['auth publica un puerto aunque sea loopback', (c: ComposeConfig) => { c.services.auth!.ports = [{ host_ip: '127.0.0.1', target: 3100 }]; }, /auth publica un puerto/],
    ['TRUSTED_PROXIES con la subred', (c: ComposeConfig) => { c.services.auth!.environment!.TRUSTED_PROXIES = '172.30.0.0/24'; }, /TRUSTED_PROXIES/],
    ['MAIL_DELIVERY sandbox', (c: ComposeConfig) => { c.services.auth!.environment!.MAIL_DELIVERY = 'sandbox'; }, /MAIL_DELIVERY tiene que ser live/],
    ['límites por IP del staging', (c: ComposeConfig) => { c.services.auth!.environment!.LOGIN_IP_LIMIT = '100000'; }, /pisa límites por IP .*: LOGIN_IP_LIMIT/],
    ['falta PII_HASH_KEY', (c: ComposeConfig) => { delete c.services.auth!.environment!.PII_HASH_KEY; }, /auth no recibe: PII_HASH_KEY/],
    ['vuelve Caddy', (c: ComposeConfig) => { c.services.caddy = { image: 'caddy:2.11.9' }; }, /servicios:/],
    ['vuelve Mailpit', (c: ComposeConfig) => { c.services.mail = { image: 'axllent/mailpit' }; }, /servicios:/],
    ['db en edge', (c: ComposeConfig) => { c.services.db!.networks!.edge = null; }, /db no puede estar en edge/],
    ['edge no externa', (c: ComposeConfig) => { c.networks!.edge = { name: 'nexo-auth_edge' }; }, /red edge/],
    ['interna con salida', (c: ComposeConfig) => { c.networks!.interna = {}; }, /internal: true/],
    ['auth sin alias', (c: ComposeConfig) => { c.services.auth!.networks!.edge = {}; }, /alias nexo-auth/],
    ['imagen fija en vez de AUTH_TAG', (c: ComposeConfig) => { c.services.auth!.image = 'nexo-auth-service:local'; }, /auth: la imagen no sale de AUTH_TAG/],
    ['pull de la imagen', (c: ComposeConfig) => { delete c.services.portal!.pull_policy; }, /portal: pull_policy/],
    ['auth sin read_only', (c: ComposeConfig) => { c.services.auth!.read_only = false; }, /auth: falta read_only/],
    ['auth sin healthcheck', (c: ComposeConfig) => { delete c.services.auth!.healthcheck; }, /auth: falta healthcheck/],
    ['db sin restart', (c: ComposeConfig) => { delete c.services.db!.restart; }, /db: restart/],
    ['un servicio con perfil', (c: ComposeConfig) => { c.services.auth!.profiles = ['debug']; }, /auth declara profiles/],
    ['auth privileged', (c: ComposeConfig) => { c.services.auth!.privileged = true; }, /privileged/],
    ['portal con cap_add', (c: ComposeConfig) => { c.services.portal!.cap_add = ['NET_ADMIN']; }, /cap_add/],
    ['auth monta /etc/nexo', (c: ComposeConfig) => { c.services.auth!.volumes = [{ source: '/etc/nexo', target: '/secrets' }]; }, /directorio de secretos/],
    ['migrate se reinicia', (c: ComposeConfig) => { c.services.migrate!.restart = 'always'; }, /migrate: restart tiene que ser "no"/],
  ])('rompe si %s', (_name, fn, expected) => {
    expect(mutate(fn).join('\n')).toMatch(expected);
  });
});

describe('checkTemplates (AUT-33)', () => {
  const ok = {
    'auth.env': '# c\nDATABASE_URL=\nOIDC_ISSUER=\nOIDC_JWKS=\nOIDC_COOKIE_KEYS=\nSIGNUP_CODE_KEY=\nPII_HASH_KEY=\nMAIL_SMTP_URL=\nMAIL_FROM=\n',
    'auth-migrate.env': 'MIGRATIONS_DATABASE_URL=\n',
    'auth-db.env': 'POSTGRES_PASSWORD=\nNEXO_AUTH_OWNER_PASSWORD=\nNEXO_AUTH_APP_PASSWORD=\n',
  };

  it('acepta plantillas vacías y completas', () => {
    expect(checkTemplates(ok)).toEqual([]);
  });

  it('rompe si una plantilla trae un valor, sin repetirlo', () => {
    const problems = checkTemplates({ ...ok, 'auth-db.env': ok['auth-db.env'].replace('POSTGRES_PASSWORD=', 'POSTGRES_PASSWORD=s3creto-marca') });
    expect(problems.join('\n')).toMatch(/POSTGRES_PASSWORD trae un valor/);
    expect(problems.join('\n')).not.toContain('s3creto-marca');
  });

  it('rompe si falta una clave o una credencial cae en el archivo equivocado', () => {
    expect(checkTemplates({ ...ok, 'auth.env': ok['auth.env'].replace('PII_HASH_KEY=\n', '') }).join('\n')).toMatch(/faltan PII_HASH_KEY/);
    expect(checkTemplates({ ...ok, 'auth.env': `${ok['auth.env']}MIGRATIONS_DATABASE_URL=\n` }).join('\n')).toMatch(/MIGRATIONS_DATABASE_URL no corresponde/);
  });
});
