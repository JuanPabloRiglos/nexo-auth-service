import { createHash } from 'node:crypto';

import * as jose from 'jose';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  authorizeUrl,
  Browser,
  CLIENT_ID,
  createUser,
  EMAIL,
  PASSWORD,
  pkcePair,
  postLogin,
  REDIRECT_URI,
  runAuthorization,
  startInteraction,
  startStack,
  tokenRequest,
  TENANT_ID,
  type Stack,
} from './oidc-harness.ts';
import { codeFromMail, startSignup } from './signup-harness.ts';

const OTRA = 'otra-test';
const OTRA_SECRET = 'secreto-de-la-otra-app';
const SESSION_COOKIE = '__Host-nexo_session';

// AUT-19: "Entrar con otra cuenta" (POST /v1/portal/interactions/:id/switch-account).
describe('AUT-19 switch-account', () => {
  let stack: Stack;
  let origin: string;
  let otraAppId: string;

  beforeAll(async () => {
    stack = await startStack();
    origin = new URL(stack.issuer).origin;
    // App Y: cerrada (self_signup = false), del mismo tenant; A no tiene acceso. AUT-21: una app abierta daría acceso solo.
    otraAppId = (
      await stack.db.query<{ id: string }>(
        `INSERT INTO applications (tenant_id, slug, name, self_signup) VALUES ($1, 'otra', 'Otra', false) RETURNING id`,
        [TENANT_ID],
      )
    ).rows[0]!.id;
    const client = (
      await stack.db.query<{ id: string }>(
        "INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash) VALUES ($1, $2, 'confidential', $3) RETURNING id",
        [otraAppId, OTRA, createHash('sha256').update(OTRA_SECRET, 'utf8').digest()],
      )
    ).rows[0]!.id;
    await stack.db.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [client, REDIRECT_URI]);
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    await stack.db.query("UPDATE application_accesses SET status = 'active'");
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events, signup_challenges');
  });

  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  const switchAccount = (browser: Browser, uid: string, init: { headers?: Record<string, string>; body?: string } = {}) =>
    browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}/switch-account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, ...init.headers },
      body: init.body ?? '{}',
    });
  const getInteraction = (browser: Browser, uid: string) => browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`);

  // Authorize contra la app Y (cerrada) con PKCE propio: devuelve la interacción y lo que la app espera de vuelta.
  const startOtra = async (browser: Browser, extra: { prompt?: string; idTokenHint?: string } = {}) => {
    const { verifier, challenge } = pkcePair();
    const state = 'state-original';
    const nonce = 'nonce-original';
    const url = authorizeUrl(stack.issuer, {
      clientId: OTRA,
      redirectUri: REDIRECT_URI,
      challenge,
      resource: null,
      state,
      nonce,
      ...(extra.prompt ? { prompt: extra.prompt } : {}),
    });
    const first = await browser.follow(extra.idTokenHint ? `${url}&id_token_hint=${extra.idTokenHint}` : url);
    const location = new URL(first.res!.headers.get('location')!, url);
    expect(location.pathname).toMatch(/^\/login\/[\w-]+$/);
    return { uid: location.pathname.split('/').pop()!, verifier, challenge, state, nonce };
  };

  // A con sesión viva en Brújula (con refresh R) que llega a la app Y sin acceso y pone su contraseña: denied.
  const aDeniedInOtra = async () => {
    const browser = new Browser();
    const flow = await runAuthorization(stack, browser);
    const tokens = await tokenRequest(stack, {
      grant_type: 'authorization_code',
      code: flow.code!,
      redirect_uri: REDIRECT_URI,
      code_verifier: flow.verifier,
    });
    expect(tokens.status).toBe(200);
    const otra = await startOtra(browser);
    const res = await postLogin(stack, browser, otra.uid, EMAIL, PASSWORD);
    expect(res.body).toEqual({ data: { access: 'denied' } });
    return { browser, refresh: tokens.json.refresh_token as string, ...otra };
  };
  const query = (continuation: string) => new URL(continuation, stack.baseUrl).searchParams;

  it('AUT-19-AC1: SSO sin acceso -> otra cuenta: cierra la sesión de A y B entra a la MISMA app con el state original', async () => {
    const { browser, refresh, uid, state, nonce, challenge, verifier } = await aDeniedInOtra();
    const sessionsBefore = await rows('SELECT id FROM sso_sessions');
    expect(sessionsBefore).toHaveLength(1);

    const res = await switchAccount(browser, uid, { headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.7' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as any;
    const continuation = body.data.continuation as string;
    expect(Object.keys(body)).toEqual(['data']);
    expect(Object.keys(body.data)).toEqual(['continuation']);
    expect(continuation.startsWith('/oidc/auth?')).toBe(true);
    expect(continuation).not.toContain('#');
    const q = query(continuation);
    expect(q.get('client_id')).toBe(OTRA);
    expect(q.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(q.get('state')).toBe(state);
    expect(q.get('nonce')).toBe(nonce);
    expect(q.get('code_challenge')).toBe(challenge);
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.getAll('prompt')).toEqual(['login']);
    expect(continuation).not.toContain(uid);

    // Sin poll: R muerto, fila de A con logout, auditoría, cookie borrada.
    const rt = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: refresh });
    expect(rt.status).toBe(400);
    expect(rt.json.error).toBe('invalid_grant');
    const sso = await rows('SELECT revoke_reason, revoked_at FROM sso_sessions');
    expect(sso.map((r) => r.revoke_reason)).toEqual(['logout']);
    const audit = await rows("SELECT actor_user_id, host(ip) AS ip, metadata FROM audit_events WHERE action = 'auth.logout'");
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_user_id).toBe(stack.userId);
    expect(audit[0].metadata.reason).toBe('switch_account');
    expect(audit[0].ip).toBe('203.0.113.7');
    expect(JSON.stringify(audit[0].metadata)).not.toContain(state);
    expect(res.headers.getSetCookie().some((c) => new RegExp(`^${SESSION_COOKIE}=(;|$)`).test(c))).toBe(true);
    expect(await rows("SELECT 1 FROM oidc_payloads WHERE kind IN ('Session','RefreshToken')")).toHaveLength(0);

    // Seguir la continuation: 303 a /login/<uid nuevo>; B (con acceso a Y) entra y la app recibe UN callback.
    const bId = await createUser(stack, { email: 'b@example.com', password: PASSWORD });
    await stack.db.query('INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2)', [TENANT_ID, bId]);
    await stack.db.query(
      `INSERT INTO application_accesses (tenant_id, membership_id, application_id)
       SELECT tenant_id, id, $1 FROM memberships WHERE user_id = $2`,
      [otraAppId, bId],
    );
    const next = await browser.follow(`${stack.baseUrl}${continuation}`);
    const loc = new URL(next.res!.headers.get('location')!, stack.baseUrl);
    expect(next.res!.status).toBe(303);
    expect(loc.pathname).toMatch(/^\/login\/[\w-]+$/);
    const newUid = loc.pathname.split('/').pop()!;
    expect(newUid).not.toBe(uid);
    const login = await postLogin(stack, browser, newUid, 'b@example.com', PASSWORD);
    expect(login.body.data.access).toBe('granted');
    const end = await browser.follow(`${stack.baseUrl}${login.body.data.continuation}`);
    expect(end.callback?.searchParams.get('state')).toBe(state);
    expect(end.callback?.searchParams.get('error')).toBeNull();
    const code = end.callback!.searchParams.get('code')!;
    const exchange = await tokenRequest(
      stack,
      { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: verifier },
      OTRA_SECRET,
      OTRA,
    );
    expect(exchange.status).toBe(200);
  });

  it('AUT-19-AC1: la respuesta no lleva datos de la cuenta ni params del pedido en los logs', async () => {
    const { browser, uid, state } = await aDeniedInOtra();
    const res = await switchAccount(browser, uid);
    const text = JSON.stringify(await res.json());
    for (const secret of [EMAIL, stack.userId, 'dev@']) expect(text).not.toContain(secret);
    expect(JSON.stringify(stack.logs.lines())).not.toContain(state);
  });

  it('AUT-19-AC2: login denegado sin sesión previa -> continuation, sin auth.logout, y la interacción vieja da 404', async () => {
    await stack.db.query("UPDATE application_accesses SET status = 'suspended'");
    const browser = new Browser();
    const uid = await startInteraction(stack, browser);
    const denied = await postLogin(stack, browser, uid, EMAIL, PASSWORD);
    expect(denied.body).toEqual({ data: { access: 'denied', reason: 'blocked' } }); // AUT-22 D5

    const res = await switchAccount(browser, uid);
    expect(res.status).toBe(200);
    const continuation = ((await res.json()) as any).data.continuation as string;
    expect(query(continuation).get('client_id')).toBe(CLIENT_ID);
    expect(query(continuation).get('prompt')).toBe('login');
    expect(await rows("SELECT 1 FROM audit_events WHERE action = 'auth.logout'")).toHaveLength(0);
    expect(res.headers.getSetCookie().some((c) => c.startsWith(SESSION_COOKIE))).toBe(false);
    expect((await getInteraction(browser, uid)).status).toBe(404);
    expect((await switchAccount(browser, uid)).status).toBe(404);
  });

  it('AUT-19-AC2: una interacción sin sesión NO cierra la sesión que otra pestaña abrió en el navegador', async () => {
    const browser = new Browser();
    const uid = await startInteraction(stack, browser); // nace sin sesión
    const other = new Browser();
    expect((await runAuthorization(stack, other)).code).toBeTruthy(); // otra pestaña: sesión viva de A
    // El navegador original ahora trae la cookie de esa sesión nueva.
    const keep = new Browser();
    keep.jar = [...browser.jar.filter((c) => c.path === '/v1/portal'), ...other.jar.filter((c) => c.path !== '/v1/portal')];
    const res = await switchAccount(keep, uid);
    expect(res.status).toBe(200);
    expect((await rows('SELECT revoked_at FROM sso_sessions')).map((r) => r.revoked_at)).toEqual([null]);
    expect(await rows("SELECT 1 FROM audit_events WHERE action = 'auth.logout'")).toHaveLength(0);
  });

  it('AUT-19-AC2: con la interacción atada a la sesión S1 y OTRA sesión (S2) en la cookie, no se cierra S2', async () => {
    const a = await aDeniedInOtra(); // interacción atada a la sesión de A
    const bId = await createUser(stack, { email: 'c@example.com', password: PASSWORD });
    const bBrowser = new Browser();
    expect((await runAuthorization(stack, bBrowser, { email: 'c@example.com' })).code).toBeTruthy();
    expect(await rows('SELECT id FROM sso_sessions')).toHaveLength(2);
    const mixed = new Browser();
    mixed.jar = [
      ...a.browser.jar.filter((c) => c.path === '/v1/portal'),
      ...bBrowser.jar.filter((c) => c.path !== '/v1/portal'),
    ];
    const res = await switchAccount(mixed, a.uid);
    expect(res.status).toBe(200);
    const alive = await rows('SELECT user_id FROM sso_sessions WHERE revoked_at IS NULL');
    const byId = (x: string, y: string) => x.localeCompare(y);
    expect(alive.map((r) => r.user_id as string).toSorted(byId)).toEqual([bId, stack.userId].toSorted(byId));
    expect(await rows("SELECT 1 FROM audit_events WHERE action = 'auth.logout'")).toHaveLength(0);
  });

  it('AUT-19-AC3: desde el registro (/verify denied, interacción resuelta con access_denied) -> prompt=login, sin error', async () => {
    const flow = await startSignup(stack, new Browser());
    expect((await flow.post('', { email: EMAIL })).status).toBe(202);
    const code = codeFromMail(stack.mailer, EMAIL);
    await stack.db.query("UPDATE application_accesses SET status = 'suspended'");
    const verify = await flow.post('/verify', { code });
    expect(verify.body.data?.account?.access).toBe('denied');

    const res = await switchAccount(flow.browser, flow.interactionId);
    expect(res.status).toBe(200);
    const continuation = ((await res.json()) as any).data.continuation as string;
    const q = query(continuation);
    expect(q.getAll('prompt')).toEqual(['login']);
    expect(q.has('error')).toBe(false);
    expect(q.get('client_id')).toBe(CLIENT_ID);
    expect(continuation.startsWith('/oidc/auth?')).toBe(true);
    // La continuation lleva al login (no al registro).
    const next = await flow.browser.follow(`${stack.baseUrl}${continuation}`);
    expect(new URL(next.res!.headers.get('location')!, stack.baseUrl).pathname).toMatch(/^\/login\//);
  });

  it('AUT-19-AC4: sin Origin u Origin ajeno -> 403 y no se toca nada', async () => {
    const { browser, uid } = await aDeniedInOtra();
    for (const headers of [{ origin: 'https://evil.example' }, { origin: '' }]) {
      const res = await switchAccount(browser, uid, { headers });
      expect(res.status).toBe(403);
      expect(((await res.json()) as any).error.code).toBe('ACCESS_DENIED');
    }
    const noOrigin = await fetch(`${stack.baseUrl}/v1/portal/interactions/${uid}/switch-account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: browser.jar.filter((c) => c.path === '/v1/portal').map((c) => `${c.name}=${c.value}`).join('; ') },
      body: '{}',
    });
    expect(noOrigin.status).toBe(403);
    expect((await rows('SELECT revoked_at FROM sso_sessions')).map((r) => r.revoked_at)).toEqual([null]);
    expect((await getInteraction(browser, uid)).status).toBe(200);
  });

  it('AUT-19-AC4: interacción inexistente, sin cookie o de otra cookie -> 404 genérico', async () => {
    const { browser, uid } = await aDeniedInOtra();
    expect((await switchAccount(browser, 'no-existe')).status).toBe(404);
    expect((await switchAccount(new Browser(), uid)).status).toBe(404); // sin cookie de interacción
    const other = new Browser();
    const otherUid = await startInteraction(stack, other);
    expect((await switchAccount(other, uid)).status).toBe(404); // uid ajeno a la cookie
    expect((await switchAccount(browser, otherUid)).status).toBe(404);
    expect((await rows('SELECT revoked_at FROM sso_sessions')).map((r) => r.revoked_at)).toEqual([null]);
    const res = await switchAccount(new Browser(), uid);
    expect(((await res.json()) as any).error.code).toBe('NOT_FOUND');
  });

  it('AUT-19-AC4: un body con redirect_uri, client_id, prompt o state se ignora: la continuation sale de la interacción', async () => {
    const { browser, uid, state } = await aDeniedInOtra();
    const evil = JSON.stringify({
      redirect_uri: 'https://evil.example/cb',
      client_id: CLIENT_ID,
      prompt: 'none',
      state: 'robado',
      continuation: 'https://evil.example/',
    });
    const res = await switchAccount(browser, uid, {
      body: evil,
      headers: { referer: 'https://evil.example/?redirect_uri=x', 'x-forwarded-host': 'evil.example' },
    });
    expect(res.status).toBe(200);
    const continuation = ((await res.json()) as any).data.continuation as string;
    expect(continuation).not.toContain('evil');
    expect(continuation).not.toContain('robado');
    const q = query(continuation);
    expect(q.get('client_id')).toBe(OTRA);
    expect(q.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(q.get('state')).toBe(state);
    expect(q.getAll('prompt')).toEqual(['login']);
  });

  it('AUT-19-AC4: el pedido original trae id_token_hint y la continuation no (y es solo ASCII imprimible)', async () => {
    const browser = new Browser();
    expect((await runAuthorization(stack, browser)).code).toBeTruthy(); // A con sesión
    const key = stack.jwks.keys[0] as jose.JWK;
    const now = Math.floor(Date.now() / 1000);
    const hint = await new jose.SignJWT({ sub: stack.userId })
      .setProtectedHeader({ alg: 'ES256', kid: key.kid as string })
      .setIssuer(stack.issuer)
      .setAudience(OTRA)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(await jose.importJWK(key, 'ES256'));
    const { uid } = await startOtra(browser, { idTokenHint: hint });
    // El hint quedó guardado en los params de la interacción.
    const stored = await rows("SELECT payload->'params'->>'id_token_hint' AS hint FROM oidc_payloads WHERE kind = 'Interaction'");
    expect(stored.map((r) => r.hint)).toContain(hint);
    const res = await switchAccount(browser, uid);
    const continuation = ((await res.json()) as any).data.continuation as string;
    expect(continuation).toMatch(/^\/oidc\/auth\?[\x21\x22\x24-\x5b\x5d-\x7e]+$/);
    expect(continuation.length).toBeLessThanOrEqual(4096);
    expect(query(continuation).has('id_token_hint')).toBe(false);
    expect(continuation).not.toContain(hint);
  });
});
