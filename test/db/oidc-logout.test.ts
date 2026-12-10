import { createHash } from 'node:crypto';

import * as jose from 'jose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  Browser,
  CLIENT_ID,
  EMAIL,
  REDIRECT_URI,
  runAuthorization,
  startStack,
  tokenRequest,
  type Stack,
} from './oidc-harness.ts';

const BACK = 'http://localhost:5173/';
const CLIENT2_ID = 'brujula-test-2';
const REDIRECT2_URI = 'http://localhost:5174/auth/callback';
const BACK2 = 'http://localhost:5174/';
const SECRET2 = 'segundo-secreto-de-prueba';

const hooks: { afterFind?: (kind: string) => Promise<void> | void; beforeTokenSign?: () => Promise<void> | void; afterConsume?: (kind: string) => Promise<void> | void } = {};

const epoch = () => Math.floor(Date.now() / 1000);

describe('AUT-20 logout central (OIDC_LOGOUT_UI=portal)', () => {
  let stack: Stack;
  let origin: string;

  beforeAll(async () => {
    stack = await startStack({
      env: { OIDC_LOGOUT_UI: 'portal' },
      hooks: { afterFind: (kind) => hooks.afterFind?.(kind), beforeTokenSign: () => hooks.beforeTokenSign?.(), afterConsume: (kind) => hooks.afterConsume?.(kind) },
    });
    origin = new URL(stack.issuer).origin;
    // Segundo client de la MISMA application (dos apps de la misma sesión) y URIs de vuelta registradas.
    const c1 = await stack.db.query<{ id: string; application_id: string }>(
      'SELECT id, application_id FROM oauth_clients WHERE client_id = $1',
      [CLIENT_ID],
    );
    const c2 = await stack.db.query<{ id: string }>(
      `INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash)
       VALUES ($1, $2, 'confidential', $3) RETURNING id`,
      [c1.rows[0]!.application_id, CLIENT2_ID, createHash('sha256').update(SECRET2, 'utf8').digest()],
    );
    await stack.db.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [c2.rows[0]!.id, REDIRECT2_URI]);
    await stack.db.query(
      'INSERT INTO oauth_post_logout_redirect_uris (oauth_client_id, post_logout_redirect_uri) VALUES ($1, $2)',
      [c2.rows[0]!.id, BACK2],
    );
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    vi.useRealTimers();
    hooks.afterFind = undefined;
    hooks.beforeTokenSign = undefined;
    hooks.afterConsume = undefined;
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
  });

  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  const count = async (sql: string, params: unknown[] = []) => Number((await rows(sql, params))[0].n);
  const freeze = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Math.floor(Date.now() / 1000) * 1000);
  };

  // Login + canje con el client 1: devuelve el browser (sesión viva) y los tokens.
  const loggedIn = async (browser = new Browser()) => {
    const flow = await runAuthorization(stack, browser);
    const res = await tokenRequest(stack, {
      grant_type: 'authorization_code',
      code: flow.code!,
      redirect_uri: REDIRECT_URI,
      code_verifier: flow.verifier,
    });
    expect(res.status).toBe(200);
    return { browser, tokens: res.json as Record<string, any> };
  };
  const refresh = (rt: string, clientId = CLIENT_ID, secret = stack.clientSecret) =>
    tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: rt }, secret, clientId);

  const endSession = (browser: Browser, params: Record<string, string>) =>
    browser.request(`${stack.issuer}/session/end?${new URLSearchParams(params).toString()}`);
  const getLogout = (browser: Browser) => browser.request(`${stack.baseUrl}/v1/portal/logout`);
  const postLogout = (browser: Browser, headers: Record<string, string> = { origin }) =>
    browser.request(`${stack.baseUrl}/v1/portal/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{}',
    });

  // id_token firmado a mano con la clave del stack, para armar hints que la librería acepta pero que no son de la sesión.
  const signHint = async (claims: { sub: string; aud: string; iat: number }) => {
    const key = stack.jwks.keys[0] as jose.JWK;
    return new jose.SignJWT({ sub: claims.sub })
      .setProtectedHeader({ alg: 'ES256', kid: key.kid as string })
      .setIssuer(stack.issuer)
      .setAudience(claims.aud)
      .setIssuedAt(claims.iat)
      .setExpirationTime(claims.iat + 300)
      .sign(await jose.importJWK(key, 'ES256'));
  };
  const loginTsOf = async () => Number((await rows("SELECT payload->>'loginTs' AS ts FROM oidc_payloads WHERE kind = 'Session'"))[0].ts);

  // ---------------------------------------------------------------- AC1
  it('AUT-20-AC1: hint válido de esta sesión -> 303 /salir y GET con confirm:false', async () => {
    const { browser, tokens } = await loggedIn();
    const res = await endSession(browser, { id_token_hint: tokens.id_token, post_logout_redirect_uri: BACK, state: 's1' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/salir');
    const get = await getLogout(browser);
    expect(get.status).toBe(200);
    expect(get.headers.get('cache-control')).toBe('no-store');
    const body = (await get.json()) as any;
    expect(body).toEqual({ data: { clientName: 'Brújula', homeUrl: 'http://localhost:5173/', confirm: false } });
    const text = JSON.stringify(body);
    for (const secret of [tokens.id_token, stack.userId, EMAIL, 'xsrf']) expect(text).not.toContain(secret);
  });

  it('AUT-20-AC1: confirm:true sin hint, con hint de otra persona, de antes del re-login y de un client no autorizado', async () => {
    const { browser, tokens } = await loggedIn();
    const confirmOf = async (params: Record<string, string>) => {
      const res = await endSession(browser, { post_logout_redirect_uri: BACK, state: 's1', ...params });
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe('/salir');
      const get = await getLogout(browser);
      expect(get.status).toBe(200);
      return ((await get.json()) as any).data.confirm;
    };
    const now = epoch();
    expect(await confirmOf({ client_id: CLIENT_ID })).toBe(true); // sin hint
    expect(await confirmOf({ id_token_hint: await signHint({ sub: '0198a0b2-0000-7000-8000-00000000ffff', aud: CLIENT_ID, iat: now }) })).toBe(true); // otra persona
    expect(await confirmOf({ id_token_hint: await signHint({ sub: stack.userId, aud: CLIENT2_ID, iat: now }), post_logout_redirect_uri: BACK2 })).toBe(true); // client que esta sesión no autorizó
    expect(await confirmOf({ id_token_hint: await signHint({ sub: stack.userId, aud: CLIENT_ID, iat: (await loginTsOf()) - 1 }) })).toBe(true); // anterior al login
    expect(await confirmOf({ id_token_hint: tokens.id_token })).toBe(false); // control: el real sigue siendo de esta sesión
  });

  it('AUT-20-AC1: un id_token de antes de un re-login (prompt=login) pide confirmar', async () => {
    freeze();
    const { browser, tokens } = await loggedIn();
    vi.setSystemTime(Date.now() + 5000);
    const again = await runAuthorization(stack, browser, { prompt: 'login' });
    expect(again.code).toBeTruthy();
    const res = await endSession(browser, { id_token_hint: tokens.id_token, post_logout_redirect_uri: BACK });
    expect(res.status).toBe(303);
    expect((await (await getLogout(browser)).json() as any).data.confirm).toBe(true);
  });

  it('AUT-20-AC1: una post_logout_redirect_uri no registrada da error de la librería, sin 303 /salir', async () => {
    const { browser, tokens } = await loggedIn();
    const res = await endSession(browser, { id_token_hint: tokens.id_token, post_logout_redirect_uri: 'http://localhost:9999/x' });
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
    expect((await getLogout(browser)).status).toBe(404);
  });

  // ---------------------------------------------------------------- AC2
  it('AUT-20-AC2: el POST cierra todo sin poll: refresh y code sin canjear en invalid_grant, filas, cookie y auditoría', async () => {
    const { browser, tokens } = await loggedIn();
    const sso = await runAuthorization(stack, browser); // code emitido y sin canjear
    expect(sso.code).toBeTruthy();
    const oldCookie = browser.cookie('__Host-nexo_session')!;
    await endSession(browser, { id_token_hint: tokens.id_token, post_logout_redirect_uri: BACK, state: 's1' });
    const res = await postLogout(browser, { origin, 'x-forwarded-for': '198.51.100.1, 203.0.113.7' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ data: { redirectTo: `${BACK}?state=s1` } });
    expect(res.headers.getSetCookie().some((c) => /^__Host-nexo_session=;/.test(c) && /expires=Thu, 01 Jan 1970/i.test(c))).toBe(true);

    // Sin poll: todo está hecho cuando vuelve la respuesta.
    const old = await refresh(tokens.refresh_token);
    expect(old.status).toBe(400);
    expect(old.json.error).toBe('invalid_grant');
    const code = await tokenRequest(stack, {
      grant_type: 'authorization_code', code: sso.code!, redirect_uri: REDIRECT_URI, code_verifier: sso.verifier,
    });
    expect(code.status).toBe(400);
    expect(code.json.error).toBe('invalid_grant');
    expect((await rows('SELECT revoke_reason, revoked_at FROM sso_sessions')).map((r) => r.revoke_reason)).toEqual(['logout']);
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind IN ('Session','Grant','RefreshToken','AuthorizationCode')")).toBe(0);
    const audit = await rows("SELECT actor_user_id, host(ip) AS ip, metadata FROM audit_events WHERE action = 'auth.logout'");
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_user_id).toBe(stack.userId);
    expect(audit[0].metadata).toEqual({ clientId: CLIENT_ID, reason: 'rp_logout' });
    expect(audit[0].ip).toBe('203.0.113.7'); // nunca el primer X-Forwarded-For, que pone el cliente
    expect(JSON.stringify(audit[0].metadata)).not.toContain('s1');

    // Ni la cookie nueva ni la vieja sirven: un /oidc/auth va a /login.
    const fresh = await runAuthorization(stack, browser);
    expect(fresh.interactionUrl).toBeTruthy();
    const stale = new Browser();
    stale.jar.push({ name: '__Host-nexo_session', value: oldCookie, path: '/', attrs: [] });
    expect((await runAuthorization(stack, stale, { password: 'x'.repeat(20) })).interactionUrl).toBeTruthy();
  });

  it('AUT-20-AC2: sin post_logout_redirect_uri el redirectTo es /sesion-cerrada; un segundo POST da 404', async () => {
    const { browser } = await loggedIn();
    await endSession(browser, { client_id: CLIENT_ID });
    const res = await postLogout(browser);
    expect(await res.json()).toEqual({ data: { redirectTo: '/sesion-cerrada' } });
    expect((await postLogout(browser)).status).toBe(404);
    expect((await getLogout(browser)).status).toBe(404);
  });

  it('AUT-20-AC2: dos POST simultáneos -> [200, 404] y una sola fila auth.logout', async () => {
    const { browser, tokens } = await loggedIn();
    await endSession(browser, { id_token_hint: tokens.id_token, post_logout_redirect_uri: BACK });
    // Barrera: los dos POST leen la Session viva antes de que cualquiera cierre.
    let arrived = 0;
    let open!: () => void;
    const both = new Promise<void>((r) => (open = r));
    hooks.afterFind = async (kind) => {
      if (kind !== 'Session' || arrived >= 2) return;
      arrived += 1;
      if (arrived === 2) open();
      await both;
    };
    const statuses = (await Promise.all([postLogout(browser), postLogout(browser)])).map((r) => r.status);
    expect(statuses.toSorted((a, b) => a - b)).toEqual([200, 404]);
    expect(await count("SELECT count(*) AS n FROM audit_events WHERE action = 'auth.logout'")).toBe(1);
  });

  // ---------------------------------------------------------------- AC3
  it('AUT-20-AC3: con dos apps en la misma sesión, el logout desde una corta el refresh de las dos', async () => {
    const { browser, tokens } = await loggedIn();
    const two = await runAuthorization(stack, browser, { clientId: CLIENT2_ID, redirectUri: REDIRECT2_URI });
    expect(two.code).toBeTruthy();
    expect(two.interactionUrl).toBeUndefined(); // SSO
    const t2 = await tokenRequest(
      stack,
      { grant_type: 'authorization_code', code: two.code!, redirect_uri: REDIRECT2_URI, code_verifier: two.verifier },
      SECRET2,
      CLIENT2_ID,
    );
    expect(t2.status).toBe(200);
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'Grant'")).toBe(2);
    await endSession(browser, { id_token_hint: tokens.id_token, post_logout_redirect_uri: BACK });
    expect((await postLogout(browser)).status).toBe(200);
    expect((await refresh(tokens.refresh_token)).json.error).toBe('invalid_grant');
    expect((await refresh(t2.json.refresh_token, CLIENT2_ID, SECRET2)).json.error).toBe('invalid_grant');
    // No quedan Grants ni refresh de NINGUNA app (no solo la del pedido).
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind IN ('Grant','RefreshToken','Session')")).toBe(0);
  });

  // ---------------------------------------------------------------- AC4
  it('AUT-20-AC4: el access token emitido antes del logout sigue verificando con el JWKS', async () => {
    const { browser, tokens } = await loggedIn();
    await endSession(browser, { id_token_hint: tokens.id_token, post_logout_redirect_uri: BACK });
    expect((await postLogout(browser)).status).toBe(200);
    const jwks = jose.createLocalJWKSet({ keys: stack.jwks.keys.map(({ d: _d, ...pub }) => pub) as jose.JWK[] });
    const { payload } = await jose.jwtVerify(tokens.access_token, jwks, { issuer: stack.issuer });
    expect(payload.sub).toBe(stack.userId);
  });

  // ---------------------------------------------------------------- AC5
  // Corre un refresh que se frena en `hook`; mientras espera, completa el logout. Devuelve su respuesta.
  const refreshDuringLogout = async (hook: 'beforeTokenSign' | 'afterConsume') => {
    const { browser, tokens } = await loggedIn();
    await endSession(browser, { id_token_hint: tokens.id_token, post_logout_redirect_uri: BACK });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reachedAt = 0;
    let reached!: () => void;
    const waiting = new Promise<void>((r) => (reached = r));
    let armed = true;
    const barrier = async (kind?: string) => {
      if (!armed || (kind !== undefined && kind !== 'RefreshToken')) return;
      armed = false;
      reachedAt = epoch();
      reached();
      await gate;
    };
    hooks[hook] = barrier as never;
    const pending = refresh(tokens.refresh_token);
    await waiting;
    expect((await getLogout(browser)).status).toBe(200);
    expect((await postLogout(browser)).status).toBe(200);
    release();
    return { result: await pending, reachedAt };
  };

  it('AUT-20-AC5: el logout antes del consume -> 400 invalid_grant, sin hijo y sin reuse_detected', async () => {
    const { result } = await refreshDuringLogout('beforeTokenSign');
    expect(result.status).toBe(400);
    expect(result.json.error).toBe('invalid_grant');
    await new Promise((r) => setTimeout(r, 300)); // el handler de auditoría de reuse es asíncrono
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'RefreshToken'")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM audit_events WHERE action = 'auth.refresh.reuse_detected'")).toBe(0);
  });

  it('AUT-20-AC5: el logout después del consume -> 200, pero el hijo da invalid_grant y el access vence ≤ t_decisión + 300', async () => {
    const { result, reachedAt } = await refreshDuringLogout('afterConsume');
    expect(result.status).toBe(200);
    expect(jose.decodeJwt(result.json.access_token).exp!).toBeLessThanOrEqual(reachedAt + 300);
    const child = await refresh(result.json.refresh_token);
    expect(child.status).toBe(400);
    expect(child.json.error).toBe('invalid_grant');
  });

  // ---------------------------------------------------------------- AC6
  it('AUT-20-AC6: el pedido vence a los 300 s: a los 301 s GET y POST dan 404 y la sesión sigue viva; a los 299 s cierra', async () => {
    freeze();
    const a = await loggedIn();
    await endSession(a.browser, { id_token_hint: a.tokens.id_token, post_logout_redirect_uri: BACK });
    vi.setSystemTime(Date.now() + 301_000);
    expect((await getLogout(a.browser)).status).toBe(404);
    expect((await postLogout(a.browser)).status).toBe(404);
    const rotated = await refresh(a.tokens.refresh_token);
    expect(rotated.status).toBe(200);
    expect(await count("SELECT count(*) AS n FROM sso_sessions WHERE revoked_at IS NULL")).toBe(1);

    const b = await loggedIn();
    await endSession(b.browser, { id_token_hint: b.tokens.id_token, post_logout_redirect_uri: BACK });
    vi.setSystemTime(Date.now() + 299_000);
    expect((await postLogout(b.browser)).status).toBe(200);
  });

  // ---------------------------------------------------------------- AC7
  it('AUT-20-AC7: POST sin Origin o con otro -> 403 ACCESS_DENIED; sin cookie, sin pedido o ya cerrada -> 404', async () => {
    const { browser, tokens } = await loggedIn();
    // sesión sin pedido pendiente
    expect((await getLogout(browser)).status).toBe(404);
    expect((await postLogout(browser)).status).toBe(404);
    await endSession(browser, { id_token_hint: tokens.id_token, post_logout_redirect_uri: BACK });
    for (const headers of [{} as Record<string, string>, { origin: 'https://evil.example' }]) {
      const res = await postLogout(browser, headers);
      expect(res.status).toBe(403);
      expect(((await res.json()) as any).error.code).toBe('ACCESS_DENIED');
    }
    expect(await count('SELECT count(*) AS n FROM sso_sessions WHERE revoked_at IS NULL')).toBe(1);
    const anon = new Browser();
    expect((await getLogout(anon)).status).toBe(404);
    expect((await postLogout(anon)).status).toBe(404);
  });

  it('AUT-20-AC7: sin sesión central el auto-posteo de la librería termina en la URI registrada con state, o en /sesion-cerrada', async () => {
    const run = async (params: Record<string, string>) => {
      const browser = new Browser();
      const res = await endSession(browser, params);
      expect(res.status).toBe(200);
      const html = await res.text();
      const action = /action="([^"]+)"/.exec(html)![1]!;
      const fields = new URLSearchParams();
      for (const m of html.matchAll(/name="(\w+)" value="([^"]*)"/g)) fields.set(m[1]!, m[2]!);
      const post = await browser.request(new URL(action, stack.baseUrl).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: fields,
      });
      expect(post.status).toBe(303);
      const location = post.headers.get('location')!;
      if (location.startsWith(BACK)) return location;
      const success = await browser.request(new URL(location, stack.baseUrl).toString());
      expect(success.status).toBe(303);
      return success.headers.get('location')!;
    };
    expect(await run({ client_id: CLIENT_ID, post_logout_redirect_uri: BACK, state: 's2' })).toBe(`${BACK}?state=s2`);
    expect(await run({ client_id: CLIENT_ID })).toBe('/sesion-cerrada');
  });
});

describe('AUT-20 modo library', () => {
  let stack: Stack;
  beforeAll(async () => {
    stack = await startStack({ env: { OIDC_LOGOUT_UI: 'library' } });
  });
  afterAll(async () => {
    await stack?.close();
  });

  it('AUT-20-AC8: con library, session/end muestra la página de la librería y /v1/portal/logout da 404', async () => {
    const browser = new Browser();
    const flow = await runAuthorization(stack, browser);
    const tokens = await tokenRequest(stack, {
      grant_type: 'authorization_code', code: flow.code!, redirect_uri: REDIRECT_URI, code_verifier: flow.verifier,
    });
    const q = new URLSearchParams({ id_token_hint: tokens.json.id_token, post_logout_redirect_uri: BACK });
    const res = await browser.request(`${stack.issuer}/session/end?${q.toString()}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    expect(await res.text()).toContain('Do you want to sign-out');
    expect((await browser.request(`${stack.baseUrl}/v1/portal/logout`)).status).toBe(404);
    const post = await browser.request(`${stack.baseUrl}/v1/portal/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(stack.issuer).origin },
      body: '{}',
    });
    expect(post.status).toBe(404);
  });
});

describe('AUT-30 logout por defecto', () => {
  let stack: Stack;
  beforeAll(async () => {
    // Sin OIDC_LOGOUT_UI en el entorno: el default es `portal` (D12).
    stack = await startStack({ env: { OIDC_LOGOUT_UI: undefined } });
  });
  afterAll(async () => {
    await stack?.close();
  });

  it('AUT-30-AC8: sin OIDC_LOGOUT_UI, /oidc/session/end redirige a /salir y GET /v1/portal/logout responde (no 404)', async () => {
    const browser = new Browser();
    const flow = await runAuthorization(stack, browser);
    const tokens = await tokenRequest(stack, {
      grant_type: 'authorization_code', code: flow.code!, redirect_uri: REDIRECT_URI, code_verifier: flow.verifier,
    });
    const q = new URLSearchParams({ id_token_hint: tokens.json.id_token, post_logout_redirect_uri: BACK });
    const res = await browser.request(`${stack.issuer}/session/end?${q.toString()}`);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/salir');
    expect((await browser.request(`${stack.baseUrl}/v1/portal/logout`)).status).not.toBe(404);
  });
});
