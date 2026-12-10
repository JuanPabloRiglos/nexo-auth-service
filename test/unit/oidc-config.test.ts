import { describe, it, expect } from 'vitest';

import { loadConfig } from '../../src/shared/config.ts';
import { BASE_ENV } from '../helpers/config.ts';

const VALID = BASE_ENV as Record<string, string>;

const failed = (env: Record<string, string | undefined>) => {
  const result = loadConfig(env);
  if (result.ok) throw new Error('se esperaba un error de config');
  return result.errors;
};

const pathsOf = (env: Record<string, string | undefined>): string[] => failed(env).map((e) => e.path);

const firstKey = (): Record<string, unknown> => (JSON.parse(VALID.OIDC_JWKS as string) as { keys: Record<string, unknown>[] }).keys[0] as Record<string, unknown>;

describe('config OIDC (T9, T10)', () => {
  it('AUT-6-T9: faltan OIDC_ISSUER, OIDC_JWKS y OIDC_COOKIE_KEYS -> un error por path, sin default', () => {
    const paths = pathsOf({ NODE_ENV: 'test', DATABASE_URL: VALID.DATABASE_URL });
    expect(paths).toEqual(expect.arrayContaining(['/OIDC_ISSUER', '/OIDC_JWKS', '/OIDC_COOKIE_KEYS']));
  });

  it('AUT-6-T9: una JWK simétrica (oct) se rechaza y el error no trae el valor', () => {
    const jwks = JSON.stringify({ keys: [{ kty: 'oct', k: 'S3CRET-MARK', kid: 'a', alg: 'HS256' }] });
    const errors = failed({ ...VALID, OIDC_JWKS: jwks });
    expect(errors).toEqual([{ path: '/OIDC_JWKS', reason: 'symmetric keys (oct) are not allowed' }]);
    expect(JSON.stringify(errors)).not.toContain('S3CRET-MARK');
  });

  it('AUT-6-T9: JWK sin kid, sin d, kid repetido, JSON roto o más de 3 claves se rechazan', () => {
    const base = firstKey();
    const withoutKid = { ...base, kid: undefined };
    const withoutD = { ...base, d: undefined };
    expect(pathsOf({ ...VALID, OIDC_JWKS: JSON.stringify({ keys: [withoutKid] }) })).toEqual(['/OIDC_JWKS']);
    expect(pathsOf({ ...VALID, OIDC_JWKS: JSON.stringify({ keys: [withoutD] }) })).toEqual(['/OIDC_JWKS']);
    expect(pathsOf({ ...VALID, OIDC_JWKS: JSON.stringify({ keys: [base, base] }) })).toEqual(['/OIDC_JWKS']);
    expect(pathsOf({ ...VALID, OIDC_JWKS: '{not json' })).toEqual(['/OIDC_JWKS']);
    const many = [1, 2, 3, 4].map((n) => ({ ...base, kid: `k${n}` }));
    expect(pathsOf({ ...VALID, OIDC_JWKS: JSON.stringify({ keys: many }) })).toEqual(['/OIDC_JWKS']);
    expect(pathsOf({ ...VALID, OIDC_JWKS: JSON.stringify({ keys: [] }) })).toEqual(['/OIDC_JWKS']);
  });

  it('AUT-6-T9: una clave de cookie corta se rechaza sin citar el valor', () => {
    const errors = failed({ ...VALID, OIDC_COOKIE_KEYS: 'corta-S3CRET-MARK' }); // gitleaks:allow
    expect(errors.map((e) => e.path)).toEqual(['/OIDC_COOKIE_KEYS']);
    expect(JSON.stringify(errors)).not.toContain('S3CRET-MARK');
  });

  it('AUT-6-T10: issuer http solo a loopback y fuera de producción; path /oidc sin query ni fragment', () => {
    expect(pathsOf({ ...VALID, OIDC_ISSUER: 'http://auth.example.com/oidc' })).toEqual(['/OIDC_ISSUER']);
    expect(pathsOf({ ...VALID, NODE_ENV: 'production', MAIL_DELIVERY: 'sandbox', OIDC_ISSUER: 'http://127.0.0.1:3100/oidc' })).toEqual([
      '/OIDC_ISSUER',
    ]);
    expect(pathsOf({ ...VALID, OIDC_ISSUER: 'https://auth.localhost/otro' })).toEqual(['/OIDC_ISSUER']);
    expect(pathsOf({ ...VALID, OIDC_ISSUER: 'https://auth.localhost/oidc?x=1' })).toEqual(['/OIDC_ISSUER']);
    expect(pathsOf({ ...VALID, OIDC_ISSUER: 'https://auth.localhost/oidc#f' })).toEqual(['/OIDC_ISSUER']);
    expect(loadConfig({ ...VALID, OIDC_ISSUER: 'https://auth.localhost/oidc' }).ok).toBe(true);
    expect(loadConfig({ ...VALID, OIDC_ISSUER: 'http://127.0.0.1:3100/oidc' }).ok).toBe(true);
  });

  // AUT-13 reemplaza la restricción de HOST a loopback: un HOST expuesto exige TRUSTED_PROXIES e issuer https.
  it('AUT-6-T10: HOST=0.0.0.0 y HOST=192.168.1.10 sin TRUSTED_PROXIES se rechazan por el modo proxy de Koa', () => {
    for (const host of ['0.0.0.0', '192.168.1.10']) {
      const errors = failed({ ...VALID, HOST: host, OIDC_ISSUER: 'https://auth.localhost/oidc' });
      expect(errors).toHaveLength(1);
      expect(errors[0]?.path).toBe('/TRUSTED_PROXIES');
      expect(errors[0]?.reason).toContain('required');
      expect(JSON.stringify(errors)).not.toContain(host);
    }
    for (const host of ['127.0.0.1', '::1', 'localhost']) {
      expect(loadConfig({ ...VALID, HOST: host }).ok).toBe(true);
    }
  });
});
