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
    const run = () => failed({ ...VALID, NODE_ENV: 'production', DATABASE_URL: 'postgres://u:S3CRET-MARK%zz@h/db', OIDC_ISSUER: 'https://auth.localhost/oidc' });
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
    const errors = failed({ ...VALID, NODE_ENV: 'production', DATABASE_URL: exampleDatabaseUrl(), OIDC_ISSUER: 'https://auth.localhost/oidc' });
    expect(errors.map((e) => e.path)).toContain('/DATABASE_URL');
    // Con otro entorno, la misma URL es válida.
    expect(loadConfig({ ...VALID, NODE_ENV: 'development', DATABASE_URL: exampleDatabaseUrl() }).ok).toBe(true);
  });

  it('AUT-1-AC2: env completo -> config congelada con defaults', () => {
    const result = loadConfig(VALID);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.config).toEqual({
      nodeEnv: 'test',
      host: '127.0.0.1',
      port: 3100,
      logLevel: 'info',
      databaseUrl: VALID.DATABASE_URL,
      dbPoolMax: 10,
      dbStatementTimeoutMs: 2000,
      oidc: { issuer: VALID.OIDC_ISSUER, jwks: JSON.parse(VALID.OIDC_JWKS as string), cookieKeys: [VALID.OIDC_COOKIE_KEYS] },
    });
    expect(Object.isFrozen(result.config)).toBe(true);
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
