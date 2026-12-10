import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

import { loadConfig } from '../../src/shared/config.ts';
import { BASE_ENV } from '../helpers/config.ts';

const VALID = BASE_ENV as Record<string, string>;

const exampleDatabaseUrl = (): string => {
  const text = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
  const line = text.split('\n').find((l) => l.startsWith('DATABASE_URL='));
  if (!line) throw new Error('.env.example sin DATABASE_URL');
  return line.slice('DATABASE_URL='.length).trim();
};

it('AUT-24-D7: frenos de la consola con defaults 60/900 y 10/86400, configurables y > 0', () => {
  expect(loadConfig({ ...BASE_ENV })).toMatchObject({ ok: true, config: { account: {
    writeLimit: 60, writeWindowS: 900, appCreateLimit: 10, appCreateWindowS: 86400,
  } } });
  expect(loadConfig({ ...BASE_ENV, APP_CREATE_LIMIT: '2', ACCOUNT_WRITE_WINDOW_S: '60' }))
    .toMatchObject({ ok: true, config: { account: { appCreateLimit: 2, writeWindowS: 60 } } });
  for (const name of ['ACCOUNT_WRITE_LIMIT', 'ACCOUNT_WRITE_WINDOW_S', 'APP_CREATE_LIMIT', 'APP_CREATE_WINDOW_S']) {
    expect(failed({ ...BASE_ENV, [name]: '0' })).toContainEqual(expect.objectContaining({ path: `/${name}` }));
  }
});

it('AUT-15-AC1: valida defaults y configuración de los frenos de registro', () => {
  const defaults = loadConfig({ ...BASE_ENV });
  expect(defaults).toMatchObject({ ok: true, config: { signup: {
    ipLimit: 20, emailLimit: 3, verifyIpLimit: 30, verifyEmailLimit: 10, windowS: 900,
  } } });
  expect(loadConfig({ ...BASE_ENV, SIGNUP_VERIFY_EMAIL_LIMIT: '2', SIGNUP_WINDOW_S: '60' }))
    .toMatchObject({ ok: true, config: { signup: { verifyEmailLimit: 2, windowS: 60 } } });
  for (const name of ['SIGNUP_IP_LIMIT', 'SIGNUP_EMAIL_LIMIT', 'SIGNUP_VERIFY_IP_LIMIT',
    'SIGNUP_VERIFY_EMAIL_LIMIT', 'SIGNUP_WINDOW_S']) {
    expect(failed({ ...BASE_ENV, [name]: '0' })).toContainEqual(expect.objectContaining({ path: `/${name}` }));
  }
  expect(failed({ ...BASE_ENV, SIGNUP_WINDOW_S: '901' })).toContainEqual(
    expect.objectContaining({ path: '/SIGNUP_WINDOW_S' }),
  );
});

it('AUT-29-D9: frenos de la recuperación con defaults 3/1/3600 y 30/900, configurables, > 0 y con tope', () => {
  expect(loadConfig({ ...BASE_ENV })).toMatchObject({ ok: true, config: { recovery: {
    ipLimit: 3, emailLimit: 1, windowS: 3600, verifyIpLimit: 30, verifyWindowS: 900,
  } } });
  expect(loadConfig({ ...BASE_ENV, RECOVERY_EMAIL_LIMIT: '2', RECOVERY_WINDOW_S: '86400', RECOVERY_VERIFY_WINDOW_S: '60' }))
    .toMatchObject({ ok: true, config: { recovery: { emailLimit: 2, windowS: 86400, verifyWindowS: 60 } } });
  for (const name of ['RECOVERY_IP_LIMIT', 'RECOVERY_EMAIL_LIMIT', 'RECOVERY_WINDOW_S', 'RECOVERY_VERIFY_IP_LIMIT',
    'RECOVERY_VERIFY_WINDOW_S']) {
    expect(failed({ ...BASE_ENV, [name]: '0' })).toContainEqual(expect.objectContaining({ path: `/${name}` }));
  }
  expect(failed({ ...BASE_ENV, RECOVERY_WINDOW_S: '86401' })).toContainEqual(expect.objectContaining({ path: '/RECOVERY_WINDOW_S' }));
  expect(failed({ ...BASE_ENV, RECOVERY_VERIFY_WINDOW_S: '901' })).toContainEqual(
    expect.objectContaining({ path: '/RECOVERY_VERIFY_WINDOW_S' }),
  );
});

it('AUT-17-AC4 / AUT-30-AC8: OIDC_LOGOUT_UI ausente -> portal (default desde AUT-30 D12)', () => {
  expect(loadConfig({ ...BASE_ENV })).toMatchObject({ ok: true, config: { oidc: { logoutUi: 'portal' } } });
});

it('AUT-17-AC4: OIDC_LOGOUT_UI con un valor inválido falla nombrando el campo, sin el valor', () => {
  for (const bad of ['valor-raro-xyz', '']) {
    const errors = failed({ ...BASE_ENV, OIDC_LOGOUT_UI: bad });
    expect(errors.map((e) => e.path)).toContain('/OIDC_LOGOUT_UI');
    expect(JSON.stringify(errors)).not.toContain('valor-raro-xyz');
  }
  expect(loadConfig({ ...BASE_ENV, OIDC_LOGOUT_UI: 'library' })).toMatchObject({ ok: true });
});

it('AUT-20-AC8: OIDC_LOGOUT_UI=portal es válido y library sigue disponible', () => {
  expect(loadConfig({ ...BASE_ENV, OIDC_LOGOUT_UI: 'portal' })).toMatchObject({ ok: true, config: { oidc: { logoutUi: 'portal' } } });
  expect(loadConfig({ ...BASE_ENV, OIDC_LOGOUT_UI: 'library' })).toMatchObject({ ok: true, config: { oidc: { logoutUi: 'library' } } });
});

it('AUT-23-D1: ACCOUNT_CLIENT_ID default nexo-cuenta, acepta ^[a-z0-9-]{3,64}$ y rechaza el resto sin el valor', () => {
  expect(loadConfig({ ...BASE_ENV })).toMatchObject({ ok: true, config: { accountClientId: 'nexo-cuenta' } });
  expect(loadConfig({ ...BASE_ENV, ACCOUNT_CLIENT_ID: 'mi-consola-2' })).toMatchObject({ ok: true, config: { accountClientId: 'mi-consola-2' } });
  for (const bad of ['', 'ab', 'Mayuscula-x', 'con_guion_bajo', 'a'.repeat(65), 'con espacio']) {
    const errors = failed({ ...BASE_ENV, ACCOUNT_CLIENT_ID: bad });
    expect(errors.map((e) => e.path)).toContain('/ACCOUNT_CLIENT_ID');
    if (bad !== '') expect(JSON.stringify(errors)).not.toContain(bad);
  }
});

const failed = (env: Record<string, string | undefined>) => {
  const result = loadConfig(env);
  if (result.ok) throw new Error('se esperaba un error de config');
  return result.errors;
};

describe('loadConfig', () => {
  it('AUT-1-AC2: falta DATABASE_URL -> error con path /DATABASE_URL', () => {
    const errors = failed({ ...VALID, DATABASE_URL: undefined });
    expect(errors.map((e) => e.path)).toContain('/DATABASE_URL');
  });

  it('AUT-1-AC2: DATABASE_URL vacía -> error', () => {
    expect(failed({ ...VALID, DATABASE_URL: '' }).map((e) => e.path)).toContain('/DATABASE_URL');
  });

  it('AUT-1-AC2: falta NODE_ENV o es inválido -> error', () => {
    expect(failed({ ...VALID, NODE_ENV: undefined }).map((e) => e.path)).toContain('/NODE_ENV');
    expect(failed({ ...VALID, NODE_ENV: 'staging' }).map((e) => e.path)).toContain('/NODE_ENV');
  });

  it('AUT-1-AC2: PORT=abc -> error en /PORT', () => {
    expect(failed({ ...VALID, PORT: 'abc' }).map((e) => e.path)).toContain('/PORT');
  });

  it('AUT-1-AC2: DB_POOL_MAX fuera de 1..50 -> error', () => {
    expect(failed({ ...VALID, DB_POOL_MAX: '0' }).map((e) => e.path)).toContain('/DB_POOL_MAX');
    expect(failed({ ...VALID, DB_POOL_MAX: '51' }).map((e) => e.path)).toContain('/DB_POOL_MAX');
  });

  it('AUT-1-AC2: DATABASE_URL con esquema mysql -> error', () => {
    const errors = failed({ ...VALID, DATABASE_URL: 'mysql://u:p@h/db' });
    expect(errors).toContainEqual({ path: '/DATABASE_URL', reason: 'must be a postgres URL' });
  });

  it('AUT-1-AC2: URL malformada -> error sin el valor ni el error de new URL()', () => {
    const errors = failed({ ...VALID, DATABASE_URL: 'S3CRET-MARK' });
    expect(errors).toContainEqual({ path: '/DATABASE_URL', reason: 'must be a postgres URL' });
    expect(JSON.stringify(errors)).not.toContain('S3CRET-MARK');
  });

  it('AUT-1-AC2: password con percent-encoding inválido en production no tira y no filtra', () => {
    const run = () => failed({ ...VALID, NODE_ENV: 'production', MAIL_DELIVERY: 'sandbox', DATABASE_URL: 'postgres://u:S3CRET-MARK%zz@h/db', OIDC_ISSUER: 'https://auth.localhost/oidc' });
    expect(run).not.toThrow();
    const errors = run();
    expect(errors).toEqual([{ path: '/DATABASE_URL', reason: 'must be a postgres URL' }]);
    expect(JSON.stringify(errors)).not.toContain('S3CRET-MARK');
  });

  it('AUT-1-AC2: LOG_LEVEL y NODE_ENV inválidos dan un solo error por path', () => {
    const errors = failed({ ...VALID, NODE_ENV: 'staging', LOG_LEVEL: 'loud' });
    expect(errors.map((e) => e.path).sort()).toEqual(['/LOG_LEVEL', '/NODE_ENV']);
  });

  it('AUT-1-AC2: PORT fuera de 1..65535 -> error', () => {
    expect(failed({ ...VALID, PORT: '0' }).map((e) => e.path)).toContain('/PORT');
    expect(failed({ ...VALID, PORT: '65536' }).map((e) => e.path)).toContain('/PORT');
    expect(loadConfig({ ...VALID, PORT: '65535' }).ok).toBe(true);
  });

  it('AUT-1-AC2: la credencial de .env.example se rechaza con NODE_ENV=production', () => {
    const errors = failed({ ...VALID, NODE_ENV: 'production', MAIL_DELIVERY: 'sandbox', DATABASE_URL: exampleDatabaseUrl(), OIDC_ISSUER: 'https://auth.localhost/oidc' });
    expect(errors.map((e) => e.path)).toContain('/DATABASE_URL');
    // Con otro entorno, la misma URL es válida.
    expect(loadConfig({ ...VALID, NODE_ENV: 'development', DATABASE_URL: exampleDatabaseUrl() }).ok).toBe(true);
  });

  it('AUT-1-AC2: env completo -> config congelada con defaults', () => {
    // OIDC_LOGOUT_UI explícito: el default lo afirma un único test (AUT-17-AC4).
    const result = loadConfig({ ...VALID, OIDC_LOGOUT_UI: 'library' });
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.config).toEqual({
      nodeEnv: 'test',
      host: '127.0.0.1',
      exposure: 'loopback',
      trustedProxies: expect.any(Function),
      port: 3100,
      logLevel: 'info',
      databaseUrl: VALID.DATABASE_URL,
      dbPoolMax: 10,
      dbStatementTimeoutMs: 2000,
      oidc: { issuer: VALID.OIDC_ISSUER, jwks: JSON.parse(VALID.OIDC_JWKS as string), cookieKeys: [VALID.OIDC_COOKIE_KEYS], logoutUi: 'library' },
      accountClientId: 'nexo-cuenta',
      login: { emailLimit: 5, ipLimit: 30, windowS: 900 },
      hash: { concurrency: 3, queue: 16 },
      requestLimitPerMin: 300,
      mail: { smtpUrl: VALID.MAIL_SMTP_URL, from: VALID.MAIL_FROM, delivery: 'sandbox', allowedRecipients: [], timeoutMs: 5000 },
      signupCodeKey: VALID.SIGNUP_CODE_KEY,
      piiHashKey: VALID.PII_HASH_KEY,
      auditRetentionDays: 90,
      cleanupIntervalS: 3600,
      signup: { ipLimit: 20, emailLimit: 3, verifyIpLimit: 30, verifyEmailLimit: 10, windowS: 900 },
      account: { writeLimit: 60, writeWindowS: 900, appCreateLimit: 10, appCreateWindowS: 86400 },
      recovery: { ipLimit: 3, emailLimit: 1, windowS: 3600, verifyIpLimit: 30, verifyWindowS: 900 },
    });
    expect(Object.isFrozen(result.config.recovery)).toBe(true);
    expect(Object.isFrozen(result.config)).toBe(true);
    expect(Object.isFrozen(result.config.signup)).toBe(true);
    expect(Object.isFrozen(result.config.account)).toBe(true);
  });

  it('AUT-1-AC2: valores explícitos pisan los defaults', () => {
    const result = loadConfig({
      ...VALID,
      HOST: 'localhost',
      PORT: '4000',
      LOG_LEVEL: 'debug',
      DB_POOL_MAX: '5',
      DB_STATEMENT_TIMEOUT_MS: '500',
    });
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.config).toMatchObject({
      host: 'localhost',
      port: 4000,
      logLevel: 'debug',
      dbPoolMax: 5,
      dbStatementTimeoutMs: 500,
    });
  });
});

describe('loadConfig: límites de login y de hash (AUT-8)', () => {
  it('AUT-8-AC1: defaults 5 / 30 / 900 s, hash 3 + cola 16 y 300 requests por minuto', () => {
    const result = loadConfig(VALID);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.config.login).toEqual({ emailLimit: 5, ipLimit: 30, windowS: 900 });
    expect(result.config.hash).toEqual({ concurrency: 3, queue: 16 });
    expect(result.config.requestLimitPerMin).toBe(300);
  });

  it('AUT-8-AC1: valores explícitos pisan los defaults', () => {
    const result = loadConfig({
      ...VALID,
      LOGIN_EMAIL_LIMIT: '2',
      LOGIN_IP_LIMIT: '9',
      LOGIN_WINDOW_S: '60',
      HASH_CONCURRENCY: '2',
      HASH_QUEUE: '0',
      REQUEST_LIMIT_PER_MIN: '1000',
    });
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.config.login).toEqual({ emailLimit: 2, ipLimit: 9, windowS: 60 });
    expect(result.config.hash).toEqual({ concurrency: 2, queue: 0 });
    expect(result.config.requestLimitPerMin).toBe(1000);
  });

  it('AUT-8-AC1: 0, negativas y W > 900 se rechazan nombrando el campo y sin el valor', () => {
    for (const name of ['LOGIN_EMAIL_LIMIT', 'LOGIN_IP_LIMIT', 'LOGIN_WINDOW_S', 'HASH_CONCURRENCY', 'REQUEST_LIMIT_PER_MIN']) {
      expect(failed({ ...VALID, [name]: '0' }).map((e) => e.path), `${name}=0`).toContain(`/${name}`);
      expect(failed({ ...VALID, [name]: '-7' }).map((e) => e.path), `${name}=-7`).toContain(`/${name}`);
    }
    const errors = failed({ ...VALID, LOGIN_WINDOW_S: '901' });
    expect(errors.map((e) => e.path)).toContain('/LOGIN_WINDOW_S');
    expect(JSON.stringify(errors)).not.toContain('901');
    expect(failed({ ...VALID, HASH_QUEUE: '-1' }).map((e) => e.path)).toContain('/HASH_QUEUE');
  });
});

describe('loadConfig: mail y SIGNUP_CODE_KEY (AUT-14)', () => {
  it.each(['MAIL_SMTP_URL', 'MAIL_FROM', 'SIGNUP_CODE_KEY'])(
    'AUT-14-AC1: falta %s o está vacío -> error nombrando el campo',
    (key) => {
      expect(failed({ ...VALID, [key]: undefined }).map((e) => e.path)).toContain(`/${key}`);
      expect(failed({ ...VALID, [key]: '' }).map((e) => e.path)).toContain(`/${key}`);
    },
  );

  it('AUT-14-AC1: MAIL_SMTP_URL con http:// o malformada se rechaza sin filtrar el valor', () => {
    for (const bad of ['http://127.0.0.1:1025', 'https://mail.example.com', 'S3CRET-SMTP-VAL']) {
      const errors = failed({ ...VALID, MAIL_SMTP_URL: bad });
      expect(errors.map((e) => e.path)).toContain('/MAIL_SMTP_URL');
      expect(JSON.stringify(errors)).not.toContain(bad);
    }
    expect(loadConfig({ ...VALID, MAIL_SMTP_URL: 'smtps://user:pass@smtp.example.com:465' }).ok).toBe(true);
  });

  it('AUT-14-AC1: MAIL_FROM fuera de 3..254 o con caracteres de control se rechaza sin el valor', () => {
    for (const bad of ['ab', 'a'.repeat(255), 'Nexo\nBcc: x@y.com', 'Nexo\r<a@b.c>', 'Nexo\x00<a@b.c>', 'Nexo\x7f<a@b.c>']) {
      const errors = failed({ ...VALID, MAIL_FROM: bad });
      expect(errors.map((e) => e.path)).toContain('/MAIL_FROM');
      expect(JSON.stringify(errors)).not.toContain(bad);
    }
  });

  it('AUT-14-AC1: SIGNUP_CODE_KEY corta o no-base64url se rechaza sin filtrar el valor', () => {
    for (const bad of ['a'.repeat(42), `${'a'.repeat(42)}=`, 'a'.repeat(42) + '!']) {
      const errors = failed({ ...VALID, SIGNUP_CODE_KEY: bad });
      expect(errors.map((e) => e.path)).toContain('/SIGNUP_CODE_KEY');
      expect(JSON.stringify(errors)).not.toContain(bad);
    }
  });
});

describe('loadConfig: PII_HASH_KEY, retención y limpieza (AUT-32)', () => {
  it('AUT-32-AC2: sin PII_HASH_KEY o con 42 caracteres falla en /PII_HASH_KEY sin filtrar el valor', () => {
    const { PII_HASH_KEY: _omit, ...without } = BASE_ENV as Record<string, string>;
    expect(failed(without).map((e) => e.path)).toContain('/PII_HASH_KEY');
    const short = 'k'.repeat(42);
    const errors = failed({ ...BASE_ENV, PII_HASH_KEY: short });
    expect(errors.map((e) => e.path)).toContain('/PII_HASH_KEY');
    expect(JSON.stringify(errors)).not.toContain(short);
    expect(loadConfig({ ...BASE_ENV, PII_HASH_KEY: 'k'.repeat(43) }).ok).toBe(true);
  });

  it('AUT-32-AC2: AUDIT_RETENTION_DAYS default 90, acepta 7 y 730, rechaza 6 y 731', () => {
    expect(loadConfig({ ...BASE_ENV })).toMatchObject({ ok: true, config: { auditRetentionDays: 90 } });
    for (const ok of ['7', '730']) {
      expect(loadConfig({ ...BASE_ENV, AUDIT_RETENTION_DAYS: ok })).toMatchObject({ ok: true, config: { auditRetentionDays: Number(ok) } });
    }
    for (const bad of ['6', '731']) {
      expect(failed({ ...BASE_ENV, AUDIT_RETENTION_DAYS: bad }).map((e) => e.path)).toContain('/AUDIT_RETENTION_DAYS');
    }
  });

  it('AUT-32-AC2: CLEANUP_INTERVAL_S default 3600, 0 es válido (apaga), 86401 se rechaza', () => {
    expect(loadConfig({ ...BASE_ENV })).toMatchObject({ ok: true, config: { cleanupIntervalS: 3600 } });
    expect(loadConfig({ ...BASE_ENV, CLEANUP_INTERVAL_S: '0' })).toMatchObject({ ok: true, config: { cleanupIntervalS: 0 } });
    expect(failed({ ...BASE_ENV, CLEANUP_INTERVAL_S: '86401' }).map((e) => e.path)).toContain('/CLEANUP_INTERVAL_S');
  });
});

describe('AUT-13 exposición y proxies confiables', () => {
  const exposed = { HOST: '0.0.0.0', TRUSTED_PROXIES: '172.29.10.10', OIDC_ISSUER: 'https://auth.localhost:8443/oidc' };
  const pathsOf = (env: Record<string, string | undefined>) => failed(env).map((e) => e.path);

  it('AUT-13-AC1: HOST no loopback sin TRUSTED_PROXIES falla en /TRUSTED_PROXIES (también HOST=::)', () => {
    for (const host of ['0.0.0.0', '::', '192.168.1.10']) {
      const errors = failed({ ...VALID, HOST: host, OIDC_ISSUER: exposed.OIDC_ISSUER });
      expect(errors.map((e) => e.path)).toEqual(['/TRUSTED_PROXIES']);
      expect(JSON.stringify(errors)).not.toContain(host);
    }
  });

  it('AUT-13-AC1: modo expuesto con issuer http falla en /OIDC_ISSUER', () => {
    expect(pathsOf({ ...VALID, HOST: '0.0.0.0', TRUSTED_PROXIES: '172.29.10.10' })).toEqual(['/OIDC_ISSUER']);
  });

  it('AUT-13-AC1: TRUSTED_PROXIES inválida falla en /TRUSTED_PROXIES sin citar el valor', () => {
    for (const bad of ['0.0.0.0/0', '::/0', '10.0.0.0/8', 'caddy', '']) {
      const errors = failed({ ...VALID, ...exposed, TRUSTED_PROXIES: bad });
      expect(errors.map((e) => e.path)).toEqual(['/TRUSTED_PROXIES']);
      if (bad !== '') expect(JSON.stringify(errors)).not.toContain(bad);
    }
  });

  it('AUT-13-AC1: HOST con un nombre de host falla en /HOST sin citarlo', () => {
    const errors = failed({ ...VALID, HOST: 'auth.example.com', TRUSTED_PROXIES: '172.29.10.10' });
    expect(errors.map((e) => e.path)).toContain('/HOST');
    expect(JSON.stringify(errors)).not.toContain('auth.example.com');
  });

  it('AUT-13-AC1: expuesta y válida -> proxied con la regla parseada', () => {
    const result = loadConfig({ ...VALID, ...exposed });
    expect(result).toMatchObject({ ok: true, config: { exposure: 'proxied', host: '0.0.0.0' } });
    if (!result.ok) return;
    expect(result.config.trustedProxies('172.29.10.10')).toBe(true);
    expect(result.config.trustedProxies('::ffff:172.29.10.10')).toBe(true);
    expect(result.config.trustedProxies(undefined)).toBe(false);
    expect(result.config.trustedProxies('127.0.0.1')).toBe(false);
  });

  it('AUT-13-AC1: exposure se calcula también con NODE_ENV=production y HOST loopback', () => {
    const prod = loadConfig({
      ...VALID, NODE_ENV: 'production', MAIL_DELIVERY: 'sandbox', OIDC_ISSUER: exposed.OIDC_ISSUER,
      DATABASE_URL: 'postgres://u:otra-clave@127.0.0.1:5437/db',
    });
    expect(prod).toMatchObject({ ok: true, config: { exposure: 'proxied' } });
  });

  it('AUT-13-AC1: la config de siempre es loopback y confía solo en loopback', () => {
    const result = loadConfig({ ...VALID });
    expect(result).toMatchObject({ ok: true, config: { exposure: 'loopback' } });
    if (!result.ok) return;
    expect(result.config.trustedProxies('127.0.0.1')).toBe(true);
    expect(result.config.trustedProxies('::1')).toBe(true);
    expect(result.config.trustedProxies('192.0.2.1')).toBe(false);
    for (const host of ['127.0.0.1', '::1', 'localhost']) expect(loadConfig({ ...VALID, HOST: host }).ok).toBe(true);
  });
});

describe('AUT-30: correo (MAIL_DELIVERY, MAIL_ALLOWED_RECIPIENTS, MAIL_TIMEOUT_MS)', () => {
  const LIVE_PROD = {
    ...BASE_ENV, NODE_ENV: 'production', MAIL_DELIVERY: 'live',
    DATABASE_URL: 'postgres://u:otra-clave@127.0.0.1:5437/db', OIDC_ISSUER: 'https://auth.localhost/oidc',
    MAIL_SMTP_URL: 'smtps://usr:clave@mail.ejemplo.com:465', MAIL_FROM: 'NEXO <no-reply@nexo.com.ar>',
  } as Record<string, string>;
  const paths = (env: Record<string, string | undefined>) => failed(env).map((e) => e.path);

  it('AUT-30-AC2: con NODE_ENV=production y sin MAIL_DELIVERY falla nombrando /MAIL_DELIVERY', () => {
    const { MAIL_DELIVERY: _omitted, ...env } = LIVE_PROD;
    expect(failed(env)).toEqual([{ path: '/MAIL_DELIVERY', reason: 'is required when NODE_ENV is production' }]);
  });

  it('AUT-30-AC5: fuera de producción MAIL_DELIVERY default sandbox, MAIL_TIMEOUT_MS 5000 y lista vacía', () => {
    expect(loadConfig({ ...BASE_ENV })).toMatchObject({ ok: true, config: { mail: { delivery: 'sandbox', allowedRecipients: [], timeoutMs: 5000 } } });
  });

  it('AUT-30-AC5: MAIL_DELIVERY inválido se rechaza sin el valor', () => {
    const errors = failed({ ...BASE_ENV, MAIL_DELIVERY: 'valor-raro-xyz' });
    expect(errors.map((e) => e.path)).toContain('/MAIL_DELIVERY');
    expect(JSON.stringify(errors)).not.toContain('valor-raro-xyz');
  });

  it('AUT-30-AC5: live con NODE_ENV=development -> error en /MAIL_DELIVERY', () => {
    expect(paths({ ...LIVE_PROD, NODE_ENV: 'development' })).toContain('/MAIL_DELIVERY');
  });

  it('AUT-30-AC5: live válido (smtps con credenciales y MAIL_FROM real) -> ok', () => {
    expect(loadConfig(LIVE_PROD)).toMatchObject({ ok: true, config: { mail: { delivery: 'live' } } });
    // smtp: con STARTTLS obligatorio también vale.
    expect(loadConfig({ ...LIVE_PROD, MAIL_SMTP_URL: 'smtp://usr:clave@mail.ejemplo.com:587' }).ok).toBe(true);
    // El usuario y la clave se aceptan con percent-encoding válido.
    expect(loadConfig({ ...LIVE_PROD, MAIL_SMTP_URL: 'smtps://usr%40ejemplo.com:p%40ss@mail.ejemplo.com:465' }).ok).toBe(true);
  });

  it('AUT-30-AC5: live rechaza loopback, sin credenciales, %zz, query y MAIL_FROM reservado, nombrando el campo y sin el valor', () => {
    const smtp = (url: string) => ({ ...LIVE_PROD, MAIL_SMTP_URL: url });
    const bad = [
      'smtp://127.0.0.1:1025', 'smtps://u:p@localhost:465', 'smtps://u:p@[::1]:465', 'smtps://u:p@mail.localhost:465',
      'smtps://mail.ejemplo.com:465', 'smtps://usr@mail.ejemplo.com:465', 'smtps://:clave@mail.ejemplo.com:465',
      'smtps://usr:S3CRET-MARK%zz@mail.ejemplo.com:465',
      'smtps://usr:S3CRET-MARK@mail.ejemplo.com:465?ignoreTLS=true', 'smtps://usr:S3CRET-MARK@mail.ejemplo.com:465/#f',
    ];
    for (const url of bad) {
      const errors = failed(smtp(url));
      expect(errors.map((e) => e.path), url).toEqual(['/MAIL_SMTP_URL']);
      expect(JSON.stringify(errors)).not.toContain('S3CRET-MARK');
    }
    for (const from of ['NEXO <no-reply@nexo.localhost>', 'a@x.test', 'a@x.example', 'a@x.invalid', 'a@example.com', 'a@mail.example.org', 'NEXO <a@example.net>']) {
      expect(paths({ ...LIVE_PROD, MAIL_FROM: from }), from).toEqual(['/MAIL_FROM']);
    }
  });

  it('AUT-30-AC5: MAIL_ALLOWED_RECIPIENTS con live -> error; en sandbox se normaliza y valida', () => {
    expect(paths({ ...LIVE_PROD, MAIL_ALLOWED_RECIPIENTS: 'bea@empresa.com' })).toEqual(['/MAIL_ALLOWED_RECIPIENTS']);
    expect(loadConfig({ ...BASE_ENV, MAIL_ALLOWED_RECIPIENTS: ' Bea@Empresa.com , @Equipo.com ' })).toMatchObject({
      ok: true, config: { mail: { allowedRecipients: ['bea@empresa.com', '@equipo.com'] } },
    });
    for (const bad of ['sin-arroba', 'a@', '@', 'a@b@c.com', 'a b@c.com', '@a,,@b.com', '@com', 'a@com', '@.com', '@equipo.']) {
      expect(paths({ ...BASE_ENV, MAIL_ALLOWED_RECIPIENTS: bad }), bad).toEqual(['/MAIL_ALLOWED_RECIPIENTS']);
    }
    expect(loadConfig({ ...BASE_ENV, MAIL_ALLOWED_RECIPIENTS: '' })).toMatchObject({ ok: true, config: { mail: { allowedRecipients: [] } } });
  });

  it('AUT-30-AC5: MAIL_TIMEOUT_MS entero entre 1000 y 30000', () => {
    expect(loadConfig({ ...BASE_ENV, MAIL_TIMEOUT_MS: '1000' })).toMatchObject({ ok: true, config: { mail: { timeoutMs: 1000 } } });
    expect(loadConfig({ ...BASE_ENV, MAIL_TIMEOUT_MS: '30000' }).ok).toBe(true);
    for (const bad of ['999', '30001', 'abc', '']) expect(paths({ ...BASE_ENV, MAIL_TIMEOUT_MS: bad }), bad).toEqual(['/MAIL_TIMEOUT_MS']);
  });
});
