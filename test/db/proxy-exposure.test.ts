import { createHash } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { ensureAccountClient } from '../../src/account/account-client.ts';
import { ipKey } from '../../src/security/client-ip.ts';
import {
  authorizeUrl,
  Browser,
  EMAIL,
  PASSWORD,
  pkcePair,
  REDIRECT_URI,
  startStack,
  type Stack,
} from './oidc-harness.ts';

const EDGE_ORIGIN = 'https://auth.localhost:8443';
const FORWARDED = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'auth.localhost:8443' };
const WRONG = 'una-clave-incorrecta-larga';
const sha = (value: string) => createHash('sha256').update(value).digest();

const cookieLine = (lines: string[], name: string) => lines.find((l) => l.startsWith(`${name}=`));
const flags = (line: string | undefined) => (line ?? '').split(';').slice(1).map((s) => s.trim().toLowerCase());

// AUT-13: modo expuesto (peer confiable = 127.0.0.1, el de los fetch de este test) y loopback con lista explícita.
describe('AUT-13 proxy confiable y modo expuesto (PostgreSQL real)', () => {
  let exposed: Stack;
  let loopback: Stack;

  beforeAll(async () => {
    exposed = await startStack({
      env: { HOST: '0.0.0.0', TRUSTED_PROXIES: '127.0.0.1', OIDC_ISSUER: `${EDGE_ORIGIN}/oidc` },
    });
    await ensureAccountClient(exposed.db, { clientId: 'nexo-cuenta', issuerOrigin: EDGE_ORIGIN });
    loopback = await startStack({ env: { TRUSTED_PROXIES: '127.0.0.1' } });
  });
  afterAll(async () => {
    await exposed?.close();
    await loopback?.close();
  });
  afterEach(async () => {
    for (const s of [exposed, loopback]) await s.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
  });

  const count = async (s: Stack, table: string) =>
    ((await s.db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0] as { n: number }).n;

  // Sigue redirects reescribiendo el origen público del edge hacia el servidor de test; frena en /login/<uid>.
  const walk = async (browser: Browser, url: string) => {
    let current = url;
    for (let i = 0; i < 15; i++) {
      const res = await browser.request(current);
      const loc = res.headers.get('location');
      if (!(res.status >= 300 && res.status < 400 && loc)) return { res, url: current };
      const next = new URL(loc, current.startsWith(EDGE_ORIGIN) ? current : exposed.baseUrl);
      if (next.pathname.startsWith('/login/')) return { res, url: current, interactionId: next.pathname.split('/').pop()! };
      current = `${exposed.baseUrl}${next.pathname}${next.search}`;
    }
    throw new Error('too many redirects');
  };
  const proxiedBrowser = (extra: Record<string, string> = {}) => {
    const b = new Browser();
    b.defaultHeaders = { ...FORWARDED, ...extra };
    return b;
  };
  const authUrl = () =>
    authorizeUrl(`${exposed.baseUrl}/oidc`, { redirectUri: REDIRECT_URI, challenge: pkcePair().challenge, resource: null });
  const postSession = (browser: Browser, interactionId: string, email: string, password: string, headers: Record<string, string> = {}) =>
    browser.request(`${exposed.baseUrl}/v1/portal/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: EDGE_ORIGIN, ...headers },
      body: JSON.stringify({ interactionId, email, password }),
    });

  it('AUT-13-AC2: loopback con TRUSTED_PROXIES=127.0.0.1, peer ::1 con encabezados falsos: audita ::1, gasta el freno de ::1 y la cookie no es Secure', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' };
    const auth = await loopback.app.inject({
      method: 'GET',
      url: authorizeUrl('/oidc', { redirectUri: REDIRECT_URI, challenge: pkcePair().challenge, resource: null }),
      remoteAddress: '::1',
      headers,
    });
    expect(auth.statusCode).toBe(303);
    const lines = [auth.headers['set-cookie']].flat() as string[];
    const interaction = cookieLine(lines, '_interaction');
    expect(interaction).toBeDefined();
    expect(flags(interaction)).not.toContain('secure');
    const cookie = lines.map((l) => l.split(';')[0]).join('; ');
    const interactionId = new URL(auth.headers.location as string, 'http://x').pathname.split('/').pop();

    const res = await loopback.app.inject({
      method: 'POST',
      url: '/v1/portal/sessions',
      remoteAddress: '::1',
      headers: { ...headers, cookie, origin: new URL(loopback.issuer).origin, 'content-type': 'application/json' },
      payload: JSON.stringify({ interactionId, email: EMAIL, password: WRONG }),
    });
    expect(res.statusCode).toBe(401);
    const audit = await loopback.db.query("SELECT ip FROM audit_events WHERE action = 'auth.login.failed'");
    expect(audit.rows).toEqual([{ ip: '::1' }]);
    const throttle = await loopback.db.query("SELECT key_hash FROM login_throttle WHERE scope = 'login_ip'");
    expect(throttle.rows.map((r: any) => r.key_hash)).toEqual([sha(ipKey('::1'))]);
  });

  it('AUT-13-AC3: en proxied un peer no confiable recibe 403 y no llega a la lógica; /livez y /readyz pasan', async () => {
    const peer = '172.29.10.11';
    const calls = [
      { method: 'GET', url: '/oidc/.well-known/openid-configuration' },
      { method: 'GET', url: authUrl().replace(exposed.baseUrl, '') },
      { method: 'POST', url: '/v1/portal/sessions', payload: { interactionId: 'x', email: EMAIL, password: WRONG } },
      { method: 'GET', url: '/v1/portal/account' },
    ] as const;
    for (const call of calls) {
      const res = await exposed.app.inject({
        ...call, remoteAddress: peer, headers: { ...FORWARDED, origin: EDGE_ORIGIN, 'content-type': 'application/json' },
        ...('payload' in call ? { payload: JSON.stringify(call.payload) } : {}),
      });
      expect(res.statusCode, call.url).toBe(403);
      expect(res.json().error.code).toBe('UNTRUSTED_PEER');
    }
    expect(await count(exposed, 'audit_events')).toBe(0);
    expect(await count(exposed, 'login_throttle')).toBe(0);
    for (const url of ['/livez', '/readyz']) {
      expect((await exposed.app.inject({ method: 'GET', url, remoteAddress: peer })).statusCode, url).toBe(200);
    }
  });

  it('AUT-13-AC4/AC5: por el peer confiable, la discovery usa el issuer público y /oidc/auth marca Secure _interaction y _interaction_resume', async () => {
    const browser = proxiedBrowser({ 'x-forwarded-host': 'AUTH.localhost:8443' });
    const disco = await browser.request(`${exposed.baseUrl}/oidc/.well-known/openid-configuration`);
    expect(disco.status).toBe(200);
    const doc = (await disco.json()) as any;
    expect(doc.issuer).toBe(`${EDGE_ORIGIN}/oidc`);
    expect(doc.authorization_endpoint.startsWith(`${EDGE_ORIGIN}/oidc`)).toBe(true);

    const first = await walk(proxiedBrowser(), authUrl());
    expect(first.interactionId).toBeDefined();
    const b = proxiedBrowser();
    await walk(b, authUrl());
    for (const name of ['_interaction', '_interaction_resume']) {
      expect(flags(cookieLine(b.setCookies, name)), name).toContain('secure');
    }
  });

  it('AUT-13-AC5: el login deja __Host-nexo_session Secure, HttpOnly, SameSite=Lax, Path=/; el logout central la borra con Secure', async () => {
    const browser = proxiedBrowser();
    const { interactionId } = await walk(browser, `${exposed.baseUrl}/v1/portal/account/login`);
    expect(interactionId).toBeDefined();
    const login = await postSession(browser, interactionId!, EMAIL, PASSWORD);
    expect(login.status).toBe(200);
    const { data } = (await login.json()) as any;
    await walk(browser, `${exposed.baseUrl}${data.continuation}`);
    const session = cookieLine(browser.setCookies, '__Host-nexo_session');
    expect(session).toBeDefined();
    expect(flags(session)).toEqual(expect.arrayContaining(['secure', 'httponly', 'samesite=lax', 'path=/']));

    browser.setCookies = [];
    const out = await browser.request(`${exposed.baseUrl}/v1/portal/account/logout`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: EDGE_ORIGIN }, body: '{}',
    });
    expect(out.status).toBe(200);
    const cleared = cookieLine(browser.setCookies, '__Host-nexo_session');
    expect(cleared).toBeDefined();
    expect(flags(cleared)).toContain('secure');
  });

  it('AUT-13-AC6: detrás del proxy audita la IP más a la derecha que no es proxy y frena por esa IP', async () => {
    const browser = proxiedBrowser();
    const { interactionId } = await walk(browser, authUrl());
    const res = await postSession(browser, interactionId!, EMAIL, WRONG, { 'x-forwarded-for': '198.51.100.4, 203.0.113.7' });
    expect(res.status).toBe(401);
    expect((await exposed.db.query("SELECT ip FROM audit_events WHERE action = 'auth.login.failed'")).rows).toEqual([{ ip: '203.0.113.7' }]);

    await exposed.db.query('TRUNCATE login_throttle, audit_events');
    const attempt = async (n: number, xff: string) => {
      const b = proxiedBrowser();
      const { interactionId: id } = await walk(b, authUrl());
      return postSession(b, id!, `fallo-${n}@example.com`, WRONG, { 'x-forwarded-for': xff });
    };
    for (let i = 0; i < 30; i++) expect((await attempt(i, '203.0.113.7')).status, `intento ${i + 1}`).toBe(401);
    expect((await attempt(30, '203.0.113.7')).status).toBe(429);
    expect((await attempt(31, '203.0.113.8')).status).toBe(401);
  });
});
