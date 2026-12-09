import * as jose from 'jose';
import * as oidcClient from 'openid-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import * as passwordModule from '../../src/identity/password.ts';
import {
  Browser,
  authorizeUrl,
  CLIENT_ID,
  EMAIL,
  exchangeCode,
  PASSWORD,
  pkcePair,
  REDIRECT_URI,
  runAuthorization,
  startStack,
  tokenRequest,
  type Stack,
} from './oidc-harness.ts';

vi.mock('../../src/identity/password.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/identity/password.ts')>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});

const MIN = 60_000;
const HOUR = 60 * MIN;

// Hooks mutables: el test arma la barrera de Q6 y el avance de reloj de Q9.
const hooks: { afterFind?: (kind: string) => Promise<void> | void; beforeTokenSign?: () => void } = {};

describe('AUT-6 login de punta a punta (lado servicio)', () => {
  let stack: Stack;
  let t0: number;

  beforeAll(async () => {
    stack = await startStack({
      hooks: { afterFind: (kind) => hooks.afterFind?.(kind), beforeTokenSign: () => hooks.beforeTokenSign?.() },
    });
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    vi.useRealTimers();
    hooks.afterFind = undefined;
    hooks.beforeTokenSign = undefined;
    vi.mocked(passwordModule.verifyPassword).mockClear();
    await stack.db.query('UPDATE users SET status = $1, security_version = 0', ['active']);
    await stack.db.query("UPDATE application_accesses SET status = 'active'");
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
  });

  const freeze = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    t0 = Math.floor(Date.now() / 1000) * 1000;
    vi.setSystemTime(t0);
  };
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  const count = async (sql: string) => Number((await rows(sql))[0].n);

  const jwksOf = () => jose.createLocalJWKSet({ keys: stack.jwks.keys.map(({ d: _d, ...pub }) => pub) as jose.JWK[] });

  // ---------------------------------------------------------------- AC2
  it('AUT-6-AC2: recorrido completo con openid-client: ID token y AT JWT de 300 s firmados ES256; replay del code falla', async () => {
    freeze();
    const browser = new Browser();
    const config = await oidcClient.discovery(new URL(stack.issuer), CLIENT_ID, undefined, oidcClient.ClientSecretBasic(stack.clientSecret), {
      execute: [oidcClient.allowInsecureRequests],
    });
    const verifier = oidcClient.randomPKCECodeVerifier();
    const state = oidcClient.randomState();
    const nonce = oidcClient.randomNonce();
    const url = authorizeUrl(stack.issuer, {
      redirectUri: REDIRECT_URI,
      challenge: await oidcClient.calculatePKCECodeChallenge(verifier),
      state,
      nonce,
    });
    const first = await browser.follow(url);
    expect(first.res?.status).toBe(303);
    const loginUrl = new URL(first.res!.headers.get('location')!, url);
    expect(loginUrl.pathname).toMatch(/^\/login\/[\w-]+$/);
    const interactionId = loginUrl.pathname.split('/').pop()!;
    const origin = new URL(stack.issuer).origin;

    const details = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${interactionId}`);
    expect(details.status).toBe(200);
    expect(await details.json()).toEqual({
      data: { interactionId, clientName: 'Brújula', mode: 'login', signupAllowed: true, homeUrl: 'http://localhost:5173/', sessionExpired: false, appPaused: false },
    });

    const login = await browser.request(`${stack.baseUrl}/v1/portal/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ interactionId, email: EMAIL, password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const loginBody = (await login.json()) as any;
    expect(loginBody.data.access).toBe('granted');
    const continuation = loginBody.data.continuation as string;
    expect(continuation).toMatch(/^\/oidc\/auth\/[\w-]+$/);

    const done = await browser.follow(`${stack.baseUrl}${continuation}`);
    const callback = done.callback!;
    expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT_URI);
    expect(callback.searchParams.get('state')).toBe(state);
    const code = callback.searchParams.get('code')!;

    const tokens = await oidcClient.authorizationCodeGrant(config, callback, {
      pkceCodeVerifier: verifier,
      expectedState: state,
      expectedNonce: nonce,
    });
    const claims = tokens.claims()!;
    expect(claims.iss).toBe(stack.issuer);
    expect(claims.aud).toBe(CLIENT_ID);
    expect(claims.nonce).toBe(nonce);
    expect(claims.sub).toBe(stack.userId);

    const at = tokens.access_token;
    const header = jose.decodeProtectedHeader(at);
    expect(header.typ).toBe('at+jwt');
    expect(header.alg).toBe('ES256');
    expect(stack.jwks.keys.map((k) => k.kid)).toContain(header.kid);
    const { payload } = await jose.jwtVerify(at, jwksOf(), { issuer: stack.issuer, audience: `urn:nexo:app:${stack.applicationId}` });
    expect(payload.exp! - payload.iat!).toBe(300);
    expect(tokens.expires_in).toBe(300);
    const idHeader = jose.decodeProtectedHeader(tokens.id_token!);
    expect(idHeader.alg).toBe('ES256');

    const replay = await exchangeCode(stack, code, verifier);
    expect(replay.status).toBe(400);
    expect(replay.json.error).toBe('invalid_grant');
  });

  it('AUT-6-AC2: Q9, exp queda atado a la decisión aunque la firma se demore 20 s (expires_in = 280)', async () => {
    freeze();
    const flow = await runAuthorization(stack, new Browser());
    hooks.beforeTokenSign = () => advance(20_000);
    const res = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(res.status).toBe(200);
    const payload = jose.decodeJwt(res.json.access_token);
    expect(payload.exp).toBe(t0 / 1000 + 300);
    expect(res.json.expires_in).toBe(280);
  });

  it('AUT-6-AC2: Q6, dos canjes concurrentes del mismo code dan [200, 400] y el Grant queda destruido', async () => {
    const flow = await runAuthorization(stack, new Browser());
    const grants = await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'Grant'");
    expect(grants).toBe(1);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    hooks.afterFind = async (kind) => {
      if (kind !== 'AuthorizationCode') return;
      arrived += 1;
      if (arrived >= 2) release();
      await gate;
    };
    const results = await Promise.all([exchangeCode(stack, flow.code!, flow.verifier), exchangeCode(stack, flow.code!, flow.verifier)]);
    expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 400]);
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'Grant'")).toBe(0);
  });

  // ---------------------------------------------------------------- AC3
  it('AUT-6-AC3: redirect_uri no registrado, con barra, con query, otro puerto u omitido -> 400 sin Location y sin filas nuevas', async () => {
    const { challenge } = pkcePair();
    const variants: (string | undefined)[] = [
      'http://localhost:5173/otro',
      `${REDIRECT_URI}/`,
      `${REDIRECT_URI}?x=1`,
      'http://localhost:5174/auth/callback',
      undefined,
    ];
    for (const redirectUri of variants) {
      const res = await fetch(authorizeUrl(stack.issuer, { ...(redirectUri === undefined ? {} : { redirectUri }), challenge }), { redirect: 'manual' });
      expect(res.status, String(redirectUri)).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind IN ('Interaction', 'AuthorizationCode')")).toBe(0);
  });

  it('AUT-6-AC3: sin code_challenge o con plain -> error por redirect sin code; verifier incorrecto -> invalid_grant', async () => {
    for (const p of [{ challenge: null as string | null }, { challenge: pkcePair().challenge, method: 'plain' }]) {
      const res = await fetch(authorizeUrl(stack.issuer, { redirectUri: REDIRECT_URI, ...(p.challenge ? { challenge: p.challenge } : {}), ...(p.method ? { method: p.method } : {}) }), { redirect: 'manual' });
      expect(res.status).toBe(303);
      const loc = new URL(res.headers.get('location')!);
      expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT_URI);
      expect(loc.searchParams.get('error')).toBeTruthy();
      expect(loc.searchParams.get('code')).toBeNull();
    }
    const flow = await runAuthorization(stack, new Browser());
    const res = await exchangeCode(stack, flow.code!, pkcePair().verifier);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('invalid_grant');
  });

  // ---------------------------------------------------------------- AC4
  it('AUT-6-AC4: la sesión dura 8 h absolutas y la cookie sale HttpOnly, SameSite=Lax, Path=/ (y Secure tras el proxy)', async () => {
    freeze();
    const plain = new Browser();
    await runAuthorization(stack, plain);
    const [row] = await rows('SELECT created_at, absolute_expires_at, auth_time FROM sso_sessions');
    expect(new Date(row.absolute_expires_at).getTime() - new Date(row.created_at).getTime()).toBe(8 * HOUR);
    expect(await count('SELECT count(*) AS n FROM sso_sessions')).toBe(1);
    const cookie = plain.setCookies.find((c) => c.startsWith('__Host-nexo_session='))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\//i);

    const proxied = new Browser();
    proxied.defaultHeaders = { 'x-forwarded-proto': 'https' };
    await runAuthorization(stack, proxied);
    const secure = proxied.setCookies.find((c) => c.startsWith('__Host-nexo_session='))!;
    expect(secure).toMatch(/;\s*secure/i);
  });

  it('AUT-6-AC4: SSO a +29 y +29 min vuelve con code; tras 31 min sin uso pide login; con uso cada 29 min, a las 8 h + 1 s pide login', async () => {
    freeze();
    const browser = new Browser();
    await runAuthorization(stack, browser);
    advance(29 * MIN);
    expect((await runAuthorization(stack, browser)).code).toBeTruthy();
    advance(29 * MIN);
    const sso = await runAuthorization(stack, browser);
    expect(sso.code).toBeTruthy();
    expect(sso.interactionUrl).toBeUndefined();
    advance(31 * MIN);
    const idle = await runAuthorization(stack, browser, { password: 'x'.repeat(20) });
    expect(idle.interactionUrl).toBeTruthy();

    // uso cada 29 min hasta el absoluto
    const b2 = new Browser();
    await runAuthorization(stack, b2);
    const start = Date.now();
    while (Date.now() - start + 29 * MIN < 8 * HOUR) {
      advance(29 * MIN);
      expect((await runAuthorization(stack, b2)).code).toBeTruthy();
    }
    vi.setSystemTime(start + 8 * HOUR + 1000);
    const late = await runAuthorization(stack, b2, { password: 'x'.repeat(20) });
    expect(late.interactionUrl).toBeTruthy();
    expect(late.code).toBeUndefined();
  });

  it('AUT-6-AC4: prompt=login con sesión vigente -> 200, la fila vieja queda reauthenticated y hay una sola vigente', async () => {
    freeze();
    const browser = new Browser();
    await runAuthorization(stack, browser);
    advance(MIN);
    const again = await runAuthorization(stack, browser, { prompt: 'login' });
    expect(again.loginResponse?.status).toBe(200);
    expect(again.code).toBeTruthy();
    const all = await rows('SELECT revoked_at, revoke_reason FROM sso_sessions ORDER BY created_at');
    expect(all).toHaveLength(2);
    expect(all[0].revoke_reason).toBe('reauthenticated');
    expect(all[1].revoked_at).toBeNull();
    expect((await exchangeCode(stack, again.code!, again.verifier)).status).toBe(200);
  });

  it('AUT-6-AC4: re-login tras 31 min de idle deja la fila nueva vigente y el canje da 200', async () => {
    freeze();
    const browser = new Browser();
    await runAuthorization(stack, browser);
    advance(31 * MIN);
    const again = await runAuthorization(stack, browser);
    expect(again.loginResponse?.status).toBe(200);
    const all = await rows('SELECT revoked_at, revoke_reason FROM sso_sessions ORDER BY created_at');
    expect(all[0].revoke_reason).toBe('expired');
    expect(all[1].revoked_at).toBeNull();
    expect((await exchangeCode(stack, again.code!, again.verifier)).status).toBe(200);
  });

  it('AUT-6-AC4: subir users.security_version pide login; revocar la fila entre code y canje -> invalid_grant', async () => {
    const browser = new Browser();
    await runAuthorization(stack, browser);
    await stack.db.query('UPDATE users SET security_version = security_version + 1');
    const next = await runAuthorization(stack, browser, { password: 'x'.repeat(20) });
    expect(next.interactionUrl).toBeTruthy();
    await stack.db.query('UPDATE users SET security_version = 0');

    const b2 = new Browser();
    const flow = await runAuthorization(stack, b2);
    await stack.db.query("UPDATE sso_sessions SET revoked_at = now(), revoke_reason = 'logout' WHERE revoked_at IS NULL");
    const res = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('invalid_grant');
  });

  it('AUT-6-AC4: subir users.security_version entre el code y el canje -> invalid_grant', async () => {
    const flow = await runAuthorization(stack, new Browser());
    expect(flow.code).toBeTruthy();
    await stack.db.query('UPDATE users SET security_version = security_version + 1');
    const res = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('invalid_grant');
  });

  it('AUT-6-AC4: otro usuario sobre la sesión viva pasa por end_session_confirm y la fila anterior queda logout', async () => {
    const SECOND = 'segundo@example.com';
    const created = await stack.db.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id');
    const secondId = created.rows[0]!.id;
    await stack.db.query('INSERT INTO user_emails (user_id, email_normalized, verified_at, is_primary) VALUES ($1, $2, now(), true)', [secondId, SECOND]);
    await stack.db.query("INSERT INTO credentials (user_id, kind, secret_hash) VALUES ($1, 'password', $2)", [secondId, await passwordModule.hashPassword(PASSWORD)]);
    const m = await stack.db.query<{ id: string; tenant_id: string; app: string }>(
      'WITH m AS (INSERT INTO memberships (tenant_id, user_id) SELECT id, $1 FROM tenants RETURNING id, tenant_id) SELECT m.id, m.tenant_id, (SELECT id FROM applications LIMIT 1) AS app FROM m',
      [secondId],
    );
    await stack.db.query('INSERT INTO application_accesses (tenant_id, membership_id, application_id) VALUES ($1, $2, $3)', [m.rows[0]!.tenant_id, m.rows[0]!.id, m.rows[0]!.app]);

    const browser = new Browser();
    await runAuthorization(stack, browser);
    const first = await rows('SELECT id FROM sso_sessions WHERE revoked_at IS NULL');
    expect(first).toHaveLength(1);

    // Segundo usuario: authorize con prompt=login, POST al Portal y resume -> página con el form de logout.
    const { verifier, challenge } = pkcePair();
    const start = await browser.follow(authorizeUrl(stack.issuer, { redirectUri: REDIRECT_URI, challenge, prompt: 'login' }));
    const interactionId = new URL(start.res!.headers.get('location')!, stack.baseUrl).pathname.split('/').pop()!;
    const login = await browser.request(`${stack.baseUrl}/v1/portal/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(stack.issuer).origin },
      body: JSON.stringify({ interactionId, email: SECOND, password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const continuation = ((await login.json()) as any).data.continuation as string;
    const page = await browser.request(`${stack.baseUrl}${continuation}`);
    const html = await page.text();
    const action = /action="([^"]+)"/.exec(html)?.[1];
    expect(action, 'la librería tiene que pedir end_session_confirm').toContain('/session/end/confirm');
    const fields = new URLSearchParams();
    for (const [, name, value] of html.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) fields.set(name!, value!);
    const confirm = await browser.request(action!, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: fields });
    expect(confirm.status).toBe(303);
    const resumed = await browser.follow(new URL(confirm.headers.get('location')!, stack.baseUrl).toString());
    const code = resumed.callback?.searchParams.get('code');
    expect(code, 'el segundo usuario termina con code').toBeTruthy();

    // El evento session.destroyed no se espera: poll acotado.
    let old: any[] = [];
    for (let i = 0; i < 50 && !(old[0]?.revoke_reason === 'logout'); i += 1) {
      old = await rows('SELECT revoke_reason FROM sso_sessions WHERE id = $1', [first[0].id]);
      if (old[0]?.revoke_reason !== 'logout') await new Promise((r) => setTimeout(r, 100));
    }
    expect(old[0].revoke_reason).toBe('logout');
    const current = await rows('SELECT user_id FROM sso_sessions WHERE revoked_at IS NULL');
    expect(current).toEqual([{ user_id: secondId }]);
    expect((await exchangeCode(stack, code!, verifier)).status).toBe(200);
  });

  // ---------------------------------------------------------------- AC5
  it('AUT-6-AC5: email inexistente, password incorrecto y user suspendido -> mismo 401 y verifyPassword una vez en cada uno', async () => {
    const bodies: any[] = [];
    const attempts: [string, string, boolean][] = [
      ['nadie@example.com', PASSWORD, false],
      [EMAIL, 'password-incorrecto-largo', false],
      [EMAIL, PASSWORD, true],
    ];
    for (const [email, password, suspend] of attempts) {
      if (suspend) await stack.db.query("UPDATE users SET status = 'suspended'");
      vi.mocked(passwordModule.verifyPassword).mockClear();
      const flow = await runAuthorization(stack, new Browser(), { email, password });
      expect(flow.loginResponse?.status).toBe(401);
      expect(vi.mocked(passwordModule.verifyPassword)).toHaveBeenCalledTimes(1);
      const { requestId, ...rest } = flow.loginResponse!.body.error;
      expect(requestId).toMatch(/^req_/);
      bodies.push(rest);
    }
    expect(bodies[0]).toEqual({ type: 'authentication_error', code: 'INVALID_CREDENTIALS', message: 'Invalid credentials' });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
  });

  it('AUT-6-AC5: POST sin Origin o con otro origen -> 403; interacción ajena o vencida -> 404', async () => {
    const browser = new Browser();
    const flow = await runAuthorization(stack, browser, { password: 'x'.repeat(20) });
    const interactionId = new URL(flow.interactionUrl!).pathname.split('/').pop()!;
    const post = (headers: Record<string, string>, id = interactionId, b = browser) =>
      b.request(`${stack.baseUrl}/v1/portal/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ interactionId: id, email: EMAIL, password: PASSWORD }),
      });
    expect((await post({})).status).toBe(403);
    expect((await post({ origin: 'https://evil.example' })).status).toBe(403);
    const origin = { origin: new URL(stack.issuer).origin };
    expect((await post(origin, 'otro-uid')).status).toBe(404);
    expect((await post(origin, interactionId, new Browser())).status).toBe(404); // sin la cookie _interaction
    const get = await new Browser().request(`${stack.baseUrl}/v1/portal/interactions/${interactionId}`);
    expect(get.status).toBe(404);
  });

  it('AUT-6-AC5: user sin ApplicationAccess -> 200 access denied (AUT-7), sin error hacia la app y 0 codes; acceso quitado entre code y canje -> invalid_grant', async () => {
    await stack.db.query("UPDATE application_accesses SET status = 'suspended'");
    const denied = await runAuthorization(stack, new Browser());
    expect(denied.loginResponse?.status).toBe(200);
    expect(denied.loginResponse?.body).toEqual({ data: { access: 'denied', reason: 'blocked' } }); // AUT-22 D5
    expect(denied.error).toBeUndefined();
    expect(denied.code).toBeUndefined();
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'AuthorizationCode'")).toBe(0);
    expect(await count('SELECT count(*) AS n FROM sso_sessions')).toBe(0);

    await stack.db.query("UPDATE application_accesses SET status = 'active'");
    const flow = await runAuthorization(stack, new Browser());
    await stack.db.query("UPDATE application_accesses SET status = 'suspended'");
    const res = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('invalid_grant');
  });

  it('AUT-6-AC5: M6, con sesión vigente y el acceso quitado, authorize sin prompt da 0 codes y vuelve a /login', async () => {
    const browser = new Browser();
    expect((await runAuthorization(stack, browser)).code).toBeTruthy();
    const before = await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'AuthorizationCode'");
    await stack.db.query("UPDATE application_accesses SET status = 'suspended'");
    const flow = await runAuthorization(stack, browser, { password: 'x'.repeat(20) });
    expect(flow.code).toBeUndefined();
    expect(flow.interactionUrl).toMatch(/\/login\//);
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'AuthorizationCode'")).toBe(before);
  });

  it('AUT-6-AC5: POST /oidc/token con Content-Length de 33 KiB -> 413', async () => {
    const res = await fetch(`${stack.issuer}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'a=' + 'x'.repeat(33 * 1024),
    });
    expect(res.status).toBe(413);
  });

  // ---------------------------------------------------------------- AC6
  it('AUT-6-AC6: ni el code ni la cookie de sesión aparecen en oidc_payloads (tampoco a mitad de un re-login) ni en los logs', async () => {
    const browser = new Browser();
    await runAuthorization(stack, browser);
    const sessionCookie = browser.cookie('__Host-nexo_session')!;
    // Re-login con sesión previa: la Interaction lleva `session`. Se frena antes del POST.
    const { challenge } = pkcePair();
    const mid = await browser.follow(authorizeUrl(stack.issuer, { redirectUri: REDIRECT_URI, challenge, prompt: 'login' }));
    expect(mid.res?.status).toBe(303);
    const interaction = await rows("SELECT payload::text AS p FROM oidc_payloads WHERE kind = 'Interaction'");
    expect(interaction).toHaveLength(1);
    expect(JSON.parse(interaction[0].p).session).toBeDefined();
    expect(interaction[0].p).not.toContain(sessionCookie);

    const flow = await runAuthorization(stack, browser);
    const tokens = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(tokens.status).toBe(200);
    const all = (await rows('SELECT payload::text AS p FROM oidc_payloads')).map((r) => r.p).join('\n');
    expect(all).not.toContain(flow.code!);
    expect(all).not.toContain(sessionCookie);
    const logs = stack.logs.raw().join('\n');
    for (const secret of [PASSWORD, stack.clientSecret, flow.code!, tokens.json.access_token, tokens.json.id_token, sessionCookie]) {
      expect(logs).not.toContain(secret);
    }
    const bad = await tokenRequest(stack, { grant_type: 'authorization_code', code: 'x', redirect_uri: REDIRECT_URI }, 'mal');
    expect(bad.status).toBe(401);
  });
});
