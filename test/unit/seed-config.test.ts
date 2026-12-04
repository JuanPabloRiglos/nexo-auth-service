import { describe, it, expect, vi } from 'vitest';

import { loadSeedConfig } from '../../src/cli/seed-config.ts';
import { runSeed } from '../../src/cli/seed-dev.ts';
import { BASE_ENV } from '../helpers/config.ts';

const VALID: Record<string, string> = {
  ...(BASE_ENV as Record<string, string>),
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://u:p@127.0.0.1:5437/db',
  SEED_TENANT_ID: '0198a0b2-0000-7000-8000-000000000001',
  SEED_TENANT_NAME: 'Empresa de prueba',
  SEED_APP_SLUG: 'brujula',
  SEED_APP_NAME: 'Brújula',
  SEED_CLIENT_ID: 'brujula-dev',
  SEED_CLIENT_REDIRECT_URIS: 'http://localhost:5173/auth/callback,https://app.example.com/cb',
  SEED_USER_EMAIL: 'Dev@Example.com',
  SEED_USER_PASSWORD: 'una-clave-de-prueba-larga',
};

const SEED_KEYS = Object.keys(VALID).filter((k) => k.startsWith('SEED_'));

const errorsOf = (env: Record<string, string | undefined>) => {
  const r = loadSeedConfig(env);
  if (r.ok) throw new Error('se esperaba un error');
  return r.errors;
};

describe('loadSeedConfig', () => {
  it('AUT-5-AC1: acepta un env válido y normaliza email y redirects', () => {
    const r = loadSeedConfig(VALID);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.config.userEmail).toBe('dev@example.com');
      expect(r.config.redirectUris).toHaveLength(2);
    }
  });

  it.each(SEED_KEYS)('AUT-5-AC1: %s faltante o vacío falla nombrando el path sin el valor', (key) => {
    for (const env of [{ ...VALID, [key]: undefined }, { ...VALID, [key]: '' }]) {
      const errors = errorsOf(env);
      expect(errors.some((e) => e.path === `/${key}`)).toBe(true);
    }
  });

  it('AUT-5-AC1: password de 14 code points falla y de 15 pasa (cuenta code points, sin trim)', () => {
    expect(errorsOf({ ...VALID, SEED_USER_PASSWORD: 'a'.repeat(14) }).map((e) => e.path)).toContain(
      '/SEED_USER_PASSWORD',
    );
    expect(loadSeedConfig({ ...VALID, SEED_USER_PASSWORD: '😀'.repeat(15) }).ok).toBe(true);
    expect(loadSeedConfig({ ...VALID, SEED_USER_PASSWORD: ' '.repeat(15) }).ok).toBe(true);
    expect(errorsOf({ ...VALID, SEED_USER_PASSWORD: 'a'.repeat(129) }).map((e) => e.path)).toContain(
      '/SEED_USER_PASSWORD',
    );
  });

  it('AUT-5-AC1: redirect con fragment, comodín o http a host no local falla', () => {
    for (const bad of [
      'https://app.example.com/cb#x',
      'https://*.example.com/cb',
      'http://app.example.com/cb',
      '/relativa',
    ]) {
      expect(errorsOf({ ...VALID, SEED_CLIENT_REDIRECT_URIS: bad }).map((e) => e.path)).toContain(
        '/SEED_CLIENT_REDIRECT_URIS',
      );
    }
  });

  it('AUT-5-AC1: SEED_CLIENT_ID con espacio y SEED_TENANT_ID no uuid fallan', () => {
    expect(errorsOf({ ...VALID, SEED_CLIENT_ID: 'con espacio' }).map((e) => e.path)).toContain('/SEED_CLIENT_ID');
    expect(errorsOf({ ...VALID, SEED_TENANT_ID: 'no-uuid' }).map((e) => e.path)).toContain('/SEED_TENANT_ID');
  });

  it('AUT-5-AC1: los errores nunca incluyen el valor', () => {
    const errors = errorsOf({ ...VALID, SEED_USER_PASSWORD: 'corta-secreta' });
    expect(JSON.stringify(errors)).not.toContain('corta-secreta');
  });

  it('AUT-14-AC6: SEED_APP_SELF_SIGNUP default true, acepta true/false y rechaza otro valor', () => {
    const def = loadSeedConfig(VALID);
    expect(def.ok).toBe(true);
    if (def.ok) expect(def.config.selfSignup).toBe(true);

    const off = loadSeedConfig({ ...VALID, SEED_APP_SELF_SIGNUP: 'false' });
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.config.selfSignup).toBe(false);

    const bad = errorsOf({ ...VALID, SEED_APP_SELF_SIGNUP: 'maybe' });
    expect(bad.map((e) => e.path)).toContain('/SEED_APP_SELF_SIGNUP');
    expect(JSON.stringify(bad)).not.toContain('maybe');
  });

  it('AUT-7-AC1: SEED_APP_HOME_URL default es el origen de la primera redirect URI', () => {
    const r = loadSeedConfig(VALID);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.config.homeUrl).toBe('http://localhost:5173/');
    const other = loadSeedConfig({
      ...VALID,
      SEED_CLIENT_REDIRECT_URIS: 'https://app.example.com:8443/cb,http://localhost:5173/x',
    });
    expect(other.ok).toBe(true);
    if (other.ok) expect(other.config.homeUrl).toBe('https://app.example.com:8443/');
  });

  it('AUT-7-AC1: SEED_APP_HOME_URL explícita se normaliza y vacía da null', () => {
    const set = loadSeedConfig({ ...VALID, SEED_APP_HOME_URL: 'HTTPS://Brujula.example.com' });
    expect(set.ok).toBe(true);
    if (set.ok) expect(set.config.homeUrl).toBe('https://brujula.example.com/');
    const empty = loadSeedConfig({ ...VALID, SEED_APP_HOME_URL: '' });
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.config.homeUrl).toBeNull();
  });

  it('AUT-7-AC1: SEED_APP_HOME_URL inválida falla nombrando el campo y sin el valor', () => {
    for (const bad of ['http://brujula.example.com/', 'javascript:alert(1)', 'https://u:p@x.com/', 'https://x.com/#a']) {
      const errors = errorsOf({ ...VALID, SEED_APP_HOME_URL: bad });
      expect(errors.map((e) => e.path)).toContain('/SEED_APP_HOME_URL');
      expect(JSON.stringify(errors)).not.toContain(bad);
    }
  });
});

describe('guardia de runSeed', () => {
  const run = async (env: Record<string, string>) => {
    const createPool = vi.fn();
    const out: string[] = [];
    const logs: string[] = [];
    const code = await runSeed({
      env,
      argv: [],
      createPool,
      stdout: { write: (s: string) => void out.push(s) },
      logger: { info: (m: string) => void logs.push(m), error: (m: string) => void logs.push(m) },
    });
    return { code, createPool, out, logs };
  };

  it('AUT-5-AC1: NODE_ENV=production sale con 1 y no crea el pool', async () => {
    const r = await run({ ...VALID, NODE_ENV: 'production' });
    expect(r.code).toBe(1);
    expect(r.createPool).not.toHaveBeenCalled();
    expect(r.logs.join(' ')).toContain('production');
  });

  it('AUT-5-AC1: DATABASE_URL a un host no local sale con 1 y no crea el pool', async () => {
    const r = await run({ ...VALID, DATABASE_URL: 'postgres://u:p@db.example.com:5432/x' });
    expect(r.code).toBe(1);
    expect(r.createPool).not.toHaveBeenCalled();
    expect(r.logs.join(' ')).toContain('local');
    expect(r.logs.join(' ')).not.toContain('db.example.com');
  });

  it.each([
    ['?host=', 'postgres://u:p@localhost:5437/db?host=qa-bypass.invalid'],
    ['?hostaddr=', 'postgres://u:p@localhost:5437/db?hostaddr=203.0.113.9'],
    ['?host= socket', 'postgres://u:p@localhost:5437/db?host=%2Fvar%2Frun%2Fpostgresql'],
    ['host vacío', 'postgres:///db'],
  ])('AUT-5-AC1: DATABASE_URL con %s sale con 1 y no crea el pool', async (_name, url) => {
    const r = await run({ ...VALID, DATABASE_URL: url });
    expect(r.code).toBe(1);
    expect(r.createPool).not.toHaveBeenCalled();
    expect(r.logs.join(' ')).not.toContain('qa-bypass');
  });

  it('AUT-5-AC1: config inválida sale con 1 sin crear el pool ni imprimir valores', async () => {
    const r = await run({ ...VALID, SEED_USER_PASSWORD: 'corta' });
    expect(r.code).toBe(1);
    expect(r.createPool).not.toHaveBeenCalled();
    expect(r.logs.join(' ')).not.toContain('corta');
  });
  it('AUT-17-AC3: SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS ausente -> origen de la primera redirect URI con /', () => {
    const r = loadSeedConfig(VALID);
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.config.postLogoutRedirectUris).toEqual(['http://localhost:5173/']);
  });

  it('AUT-17-AC3: vacía -> ninguna; varias -> todas (sin duplicados, con trim)', () => {
    const empty = loadSeedConfig({ ...VALID, SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS: '' });
    if (!empty.ok) throw new Error(JSON.stringify(empty.errors));
    expect(empty.config.postLogoutRedirectUris).toEqual([]);
    const many = loadSeedConfig({
      ...VALID,
      SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS: 'http://localhost:5173/, https://app.example.com/bye,http://localhost:5173/',
    });
    if (!many.ok) throw new Error(JSON.stringify(many.errors));
    expect(many.config.postLogoutRedirectUris).toEqual(['http://localhost:5173/', 'https://app.example.com/bye']);
  });

  it('AUT-17-AC3: una inválida falla nombrando el campo, sin el valor', () => {
    for (const bad of ['http://evil.example.com/x-secreto', 'https://a.example.com/#frag', 'https://*.example.com/', '/relativa']) {
      const errors = errorsOf({ ...VALID, SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS: bad });
      expect(errors.map((e) => e.path)).toContain('/SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS');
      expect(JSON.stringify(errors)).not.toContain('secreto');
    }
  });
});
