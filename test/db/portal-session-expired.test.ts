import { createHash } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  authorizeUrl,
  Browser,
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

const MIN = 60_000;
const OTRA = 'otra-test';

// AUT-19: `sessionExpired` en GET /v1/portal/interactions/:id.
describe('AUT-19 sessionExpired', () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack();
    const app = (
      await stack.db.query<{ id: string }>(
        `INSERT INTO applications (tenant_id, slug, name, self_signup) VALUES ($1, 'otra', 'Otra', false) RETURNING id`,
        [TENANT_ID],
      )
    ).rows[0]!.id;
    const client = (
      await stack.db.query<{ id: string }>(
        "INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash) VALUES ($1, $2, 'confidential', $3) RETURNING id",
        [app, OTRA, createHash('sha256').update('x').digest()],
      )
    ).rows[0]!.id;
    await stack.db.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [client, REDIRECT_URI]);
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
  });

  const origin = () => new URL(stack.issuer).origin;
  const freeze = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Math.floor(Date.now() / 1000) * 1000);
  };
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

  // Nuevo /oidc/auth con la sesión existente (cookie del browser) y devuelve el GET de la interacción.
  const interactionAfter = async (browser: Browser, params: { prompt?: string; clientId?: string } = {}) => {
    const url = authorizeUrl(stack.issuer, { redirectUri: REDIRECT_URI, challenge: pkcePair().challenge, resource: null, ...params });
    const first = await browser.follow(url);
    const location = new URL(first.res!.headers.get('location')!, url);
    expect(location.pathname).toMatch(/^\/login\/[\w-]+$/);
    const uid = location.pathname.split('/').pop()!;
    const res = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`);
    expect(res.status).toBe(200);
    return { uid, data: ((await res.json()) as any).data };
  };
  const loggedIn = async () => {
    const browser = new Browser();
    const flow = await runAuthorization(stack, browser);
    expect(flow.code).toBeTruthy();
    return { browser, flow };
  };

  it('AUT-19-AC5: 31 min sin actividad y un nuevo /oidc/auth -> sessionExpired:true (booleano, sin datos de la cuenta)', async () => {
    freeze();
    const { browser } = await loggedIn();
    advance(31 * MIN);
    const { data } = await interactionAfter(browser);
    expect(data.sessionExpired).toBe(true);
    expect(Object.keys(data).toSorted((x, y) => x.localeCompare(y))).toEqual(['appPaused', 'clientName', 'homeUrl', 'interactionId', 'mode', 'sessionExpired', 'signupAllowed']);
    expect(JSON.stringify(data)).not.toContain(EMAIL);
    expect(JSON.stringify(data)).not.toContain(stack.userId);
  });

  it('AUT-19-AC5: pasada la absoluta con la Session de la librería todavía viva (y fila ya revocada como expired) -> true', async () => {
    freeze();
    const { browser } = await loggedIn();
    // `expired` por re-login tardío o limpieza: la fila queda revocada por tiempo.
    await stack.db.query("UPDATE sso_sessions SET revoked_at = now(), revoke_reason = 'expired'");
    const { data } = await interactionAfter(browser, { prompt: 'login' });
    expect(data.sessionExpired).toBe(true);
  });

  it('AUT-19-AC5: pasada absolute_expires_at sin revocar -> true', async () => {
    freeze();
    const { browser } = await loggedIn();
    advance(5 * MIN);
    await stack.db.query("UPDATE sso_sessions SET absolute_expires_at = $1, last_seen_at = $2", [new Date(Date.now() - 1000), new Date()]);
    expect((await interactionAfter(browser)).data.sessionExpired).toBe(true);
  });

  it('AUT-19-AC5: sin sesión -> false', async () => {
    const browser = new Browser();
    const uid = await startInteraction(stack, browser);
    const res = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`);
    expect(((await res.json()) as any).data.sessionExpired).toBe(false);
  });

  it('AUT-19-AC5: sesión vigente a los 29 min con prompt=login -> false', async () => {
    freeze();
    const { browser } = await loggedIn();
    advance(29 * MIN);
    expect((await interactionAfter(browser, { prompt: 'login' })).data.sessionExpired).toBe(false);
  });

  it('AUT-19-AC5: sesión vigente sin acceso a la app (AUT-7-AC3) -> false', async () => {
    const { browser } = await loggedIn();
    const { uid, data } = await interactionAfter(browser, { clientId: OTRA });
    expect(data.sessionExpired).toBe(false);
    const denied = await postLogin(stack, browser, uid, EMAIL, PASSWORD);
    expect(denied.body).toEqual({ data: { access: 'denied' } });
  });

  it('AUT-19-AC5: Session de la librería viva con la fila revocada por logout -> false (no cualquier revocada es vencida)', async () => {
    const { browser } = await loggedIn();
    await stack.db.query("UPDATE sso_sessions SET revoked_at = now(), revoke_reason = 'logout'");
    expect((await interactionAfter(browser)).data.sessionExpired).toBe(false);
  });

  it('AUT-19-AC5: después de un logout (Session destruida) -> false', async () => {
    freeze();
    const { browser } = await loggedIn();
    advance(31 * MIN);
    const stale = await interactionAfter(browser);
    expect(stale.data.sessionExpired).toBe(true);
    // El logout central de la librería (library) destruye la Session; después el login es "en frío".
    const out = await browser.request(`${stack.issuer}/session/end`);
    expect(out.status).toBeLessThan(500);
    const form = await out.text();
    const xsrf = /name="xsrf" value="([^"]+)"/.exec(form)?.[1];
    expect(xsrf).toBeTruthy();
    const confirm = await browser.request(`${stack.issuer}/session/end/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ xsrf: xsrf!, logout: 'yes' }),
    });
    expect(confirm.status).toBeLessThan(400);
    expect((await interactionAfter(browser)).data.sessionExpired).toBe(false);
  });

  it('AUT-19-AC5: después de switch-account -> false (la nueva interacción nace sin sesión)', async () => {
    freeze();
    const { browser } = await loggedIn();
    advance(31 * MIN);
    const { uid, data } = await interactionAfter(browser);
    expect(data.sessionExpired).toBe(true);
    const res = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}/switch-account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: origin() },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const continuation = ((await res.json()) as any).data.continuation as string;
    const next = await browser.follow(`${stack.baseUrl}${continuation}`);
    const newUid = new URL(next.res!.headers.get('location')!, stack.baseUrl).pathname.split('/').pop()!;
    const get = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${newUid}`);
    expect(((await get.json()) as any).data.sessionExpired).toBe(false);
  });

  it('AUT-19-AC5: un refresh de la app a los 20 min renueva la inactividad: nuevo /oidc/auth a los 45 min -> false; a los 51 -> true', async () => {
    freeze();
    const browser = new Browser();
    const flow = await runAuthorization(stack, browser);
    const tokens = await tokenRequest(stack, {
      grant_type: 'authorization_code', code: flow.code!, redirect_uri: REDIRECT_URI, code_verifier: flow.verifier,
    });
    expect(tokens.status).toBe(200);
    advance(20 * MIN);
    const refreshed = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: tokens.json.refresh_token });
    expect(refreshed.status).toBe(200);
    advance(25 * MIN);
    expect((await interactionAfter(browser, { prompt: 'login' })).data.sessionExpired).toBe(false);
    advance(31 * MIN);
    expect((await interactionAfter(browser)).data.sessionExpired).toBe(true);
  });
});
