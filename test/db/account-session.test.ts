import { createHash } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { ensureAccountClient } from '../../src/account/account-client.ts';
import { suspendUser } from '../../src/identity/user-status.ts';
import {
  Browser,
  createUser,
  EMAIL,
  PASSWORD,
  postLogin,
  REDIRECT_URI,
  runAuthorization,
  startStack,
  tokenRequest,
  type Stack,
} from './oidc-harness.ts';

const ACCOUNT_CLIENT = 'nexo-cuenta';
const COOKIE = '__Host-nexo_session';

// AUT-23: sesión de la consola (`requireAccount`) y rutas `/v1/portal/account/*`.
describe('AUT-23 sesión de la consola', () => {
  let stack: Stack;
  let origin: string;

  beforeAll(async () => {
    stack = await startStack();
    origin = new URL(stack.issuer).origin;
    await ensureAccountClient(stack.db, { clientId: ACCOUNT_CLIENT, issuerOrigin: origin });
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
    // Cada test arranca sin Membership ni acceso en el Tenant NEXO (los suma el login de la consola).
    await stack.db.query(
      `DELETE FROM application_accesses WHERE tenant_id = (SELECT a.tenant_id FROM oauth_clients c JOIN applications a ON a.id = c.application_id WHERE c.client_id = $1)`,
      [ACCOUNT_CLIENT],
    );
    await stack.db.query(
      `DELETE FROM memberships WHERE tenant_id = (SELECT a.tenant_id FROM oauth_clients c JOIN applications a ON a.id = c.application_id WHERE c.client_id = $1)`,
      [ACCOUNT_CLIENT],
    );
  });

  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  const callback = () => `${origin}/v1/portal/account/callback`;
  const get = (browser: Browser, path = '/v1/portal/account') => browser.request(`${stack.baseUrl}${path}`);
  const post = (browser: Browser, path: string, headers: Record<string, string> = { origin }, body = '{}') =>
    browser.request(`${stack.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });

  // /v1/portal/account/login -> /oidc/auth -> /login/<uid> (o /registro/<uid>), con el login hecho si hay credenciales.
  const enter = async (browser: Browser, opts: { crear?: boolean; email?: string; password?: string } = {}) => {
    const first = await browser.follow(`${stack.baseUrl}/v1/portal/account/login${opts.crear ? '?crear=1' : ''}`);
    const last = new URL(first.hops.at(-1)!);
    if (!/^\/(login|registro)\//.test(last.pathname)) return { hops: first.hops, interaction: undefined };
    if (opts.crear) return { hops: first.hops, interaction: last };
    const login = await postLogin(stack, browser, last.pathname.split('/').pop()!, opts.email ?? EMAIL, opts.password ?? PASSWORD);
    const done = await browser.follow(`${stack.baseUrl}${login.body.data.continuation}`);
    return { hops: [...first.hops, ...done.hops], interaction: last };
  };

  const makeUser = async (email: string) => {
    const id = await createUser(stack, { email, password: PASSWORD });
    await stack.db.query('UPDATE user_emails SET verified_at = now() WHERE user_id = $1', [id]);
    return id;
  };

  // Crea un tenant + app + client (+ membership y acceso del `userId` si se pide).
  let seq = 0;
  const makeApp = async (opts: {
    name: string; status?: string; owner?: string | null; homeUrl?: string | null; selfSignup?: boolean;
    access?: { userId: string; status?: string; membership?: string };
  }) => {
    const n = ++seq;
    const tenant = (await rows('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [opts.name]))[0].id;
    const app = (await rows(
      `INSERT INTO applications (tenant_id, slug, name, status, owner_user_id, home_url, self_signup)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [tenant, `app-${n}`, opts.name, opts.status ?? 'active', opts.owner ?? null, opts.homeUrl ?? null, opts.selfSignup ?? true],
    ))[0].id;
    const clientId = `app-${n}-client`;
    const client = (await rows(
      "INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash) VALUES ($1, $2, 'confidential', $3) RETURNING id",
      [app, clientId, createHash('sha256').update(clientId).digest()],
    ))[0].id;
    await stack.db.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [client, REDIRECT_URI]);
    if (opts.access) {
      const m = (await rows(
        'INSERT INTO memberships (tenant_id, user_id, status) VALUES ($1, $2, $3) RETURNING id',
        [tenant, opts.access.userId, opts.access.membership ?? 'active'],
      ))[0].id;
      await stack.db.query(
        'INSERT INTO application_accesses (tenant_id, membership_id, application_id, status) VALUES ($1, $2, $3, $4)',
        [tenant, m, app, opts.access.status ?? 'active'],
      );
    }
    return { clientId, appId: app, tenantId: tenant };
  };

  // ---------------------------------------------------------------- AC1
  it('AUT-23-AC1: login sin sesión -> /oidc/auth con PKCE, login, callback sin canje -> /cuenta?entrada=1 y GET 200 con el email', async () => {
    const browser = new Browser();
    const first = await browser.request(`${stack.baseUrl}/v1/portal/account/login`);
    expect(first.status).toBe(303);
    const loc = new URL(first.headers.get('location')!, origin);
    expect(loc.pathname).toBe('/oidc/auth');
    expect(Object.fromEntries(loc.searchParams)).toMatchObject({
      client_id: ACCOUNT_CLIENT, response_type: 'code', scope: 'openid', redirect_uri: callback(), code_challenge_method: 'S256',
    });
    expect(loc.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loc.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(loc.searchParams.has('prompt')).toBe(false);
    expect(first.headers.get('cache-control')).toBe('no-store');

    const { hops, interaction } = await enter(new Browser());
    expect(interaction?.pathname).toMatch(/^\/login\//);
    const cb = hops.map((h) => new URL(h)).find((u) => u.pathname === '/v1/portal/account/callback');
    expect(cb?.searchParams.get('code')).toBeTruthy();
    expect(hops.at(-1)).toBe(`${origin}/cuenta?entrada=1`);

    // El callback de verdad: 303 /cuenta?entrada=1, sin referrer, sin escribir nada.
    const before = await rows('SELECT (SELECT count(*) FROM oidc_payloads) AS p, (SELECT count(*) FROM audit_events) AS a');
    const raw = await new Browser().request(`${stack.baseUrl}/v1/portal/account/callback?code=x&state=y&redirect=https://evil.example.com`);
    expect(raw.status).toBe(303);
    expect(raw.headers.get('location')).toBe('/cuenta?entrada=1');
    expect(raw.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await rows('SELECT (SELECT count(*) FROM oidc_payloads) AS p, (SELECT count(*) FROM audit_events) AS a')).toEqual(before);

    const browser2 = new Browser();
    await enter(browser2);
    const res = await get(browser2);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(((await res.json()) as any).data.user.email).toBe(EMAIL);
  });

  it('AUT-23-AC1: ?crear=1 pide prompt=create y termina en /registro/<uid>; otro valor se ignora', async () => {
    const res = await new Browser().request(`${stack.baseUrl}/v1/portal/account/login?crear=1`);
    expect(new URL(res.headers.get('location')!, origin).searchParams.get('prompt')).toBe('create');
    const { interaction } = await enter(new Browser(), { crear: true });
    expect(interaction?.pathname).toMatch(/^\/registro\//);
    for (const q of ['?crear=0', '?crear=1&crear=1', '?crear=true', '?crear=', '?crear=1&return_to=https://evil.example.com']) {
      const r = await new Browser().request(`${stack.baseUrl}/v1/portal/account/login${q}`);
      const l = new URL(r.headers.get('location')!, origin);
      expect(l.origin + l.pathname).toBe(`${origin}/oidc/auth`);
      expect(l.searchParams.has('prompt')).toBe(q === '?crear=1&return_to=https://evil.example.com');
      expect(l.searchParams.get('redirect_uri')).toBe(callback());
      expect(l.search).not.toContain('evil');
    }
  });

  // ---------------------------------------------------------------- AC2
  it('AUT-23-AC2: con sesión abierta por Brújula, el login llega al callback sin /login y suma Membership y acceso (sso)', async () => {
    const browser = new Browser();
    expect((await runAuthorization(stack, browser)).code).toBeTruthy();
    expect(await rows('SELECT 1 FROM oauth_clients c JOIN applications a ON a.id = c.application_id JOIN memberships m ON m.tenant_id = a.tenant_id WHERE c.client_id = $1', [ACCOUNT_CLIENT])).toHaveLength(0);

    const { hops, interaction } = await enter(browser);
    expect(interaction).toBeUndefined();
    expect(hops.some((h) => /\/(login|registro)\//.test(h))).toBe(false);
    expect(hops.at(-1)).toBe(`${origin}/cuenta?entrada=1`);
    expect(await rows(
      `SELECT aa.status FROM oauth_clients c JOIN applications a ON a.id = c.application_id
         JOIN application_accesses aa ON aa.application_id = a.id WHERE c.client_id = $1`, [ACCOUNT_CLIENT])).toEqual([{ status: 'active' }]);
    expect(await rows("SELECT metadata->>'via' AS via FROM audit_events WHERE action = 'auth.access.self_granted'")).toEqual([{ via: 'sso' }]);
    expect((await get(browser)).status).toBe(200);
  });

  it('AUT-28-AC4: nexo-cuenta es first_party y entrar con la sesión abierta sigue siendo directo (sin /login)', async () => {
    expect(await rows('SELECT a.first_party FROM oauth_clients c JOIN applications a ON a.id = c.application_id WHERE c.client_id = $1', [ACCOUNT_CLIENT]))
      .toEqual([{ first_party: true }]);
    const browser = new Browser();
    expect((await runAuthorization(stack, browser)).code).toBeTruthy();
    const { hops, interaction } = await enter(browser);
    expect(interaction).toBeUndefined();
    expect(hops.some((h) => /\/(login|registro)\//.test(h))).toBe(false);
    expect(hops.at(-1)).toBe(`${origin}/cuenta?entrada=1`);
  });

  // ---------------------------------------------------------------- AC3
  it('AUT-23-AC3: sin cookie -> 401 UNAUTHENTICATED', async () => {
    const res = await get(new Browser());
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(((await res.json()) as any).error).toMatchObject({ type: 'authentication_error', code: 'UNAUTHENTICATED' });
  });

  it('AUT-23-AC3: sesión inactiva hace 31 min -> 401; con el user suspendido -> 401', async () => {
    const browser = new Browser();
    await enter(browser);
    expect((await get(browser)).status).toBe(200);
    await stack.db.query("UPDATE sso_sessions SET last_seen_at = now() - interval '31 minutes'");
    expect((await get(browser)).status).toBe(401);

    const other = new Browser();
    await enter(other);
    expect((await get(other)).status).toBe(200);
    await suspendUser(stack.db, { userId: stack.userId, now: new Date(), requestId: 'req_test' });
    expect((await get(other)).status).toBe(401);
    await stack.db.query("UPDATE users SET status = 'active' WHERE id = $1", [stack.userId]);
  });

  it('AUT-23-AC3: con sesión válida un GET mueve last_seen_at a ahora', async () => {
    const browser = new Browser();
    await enter(browser);
    await stack.db.query("UPDATE sso_sessions SET last_seen_at = now() - interval '10 minutes'");
    const before = Date.now();
    expect((await get(browser)).status).toBe(200);
    const seen = new Date((await rows('SELECT last_seen_at FROM sso_sessions'))[0].last_seen_at).getTime();
    expect(seen).toBeGreaterThanOrEqual(before - 1000);
  });

  // ---------------------------------------------------------------- AC4
  it('AUT-23-AC4: ownedApps y usedApps con estados, nombres, homeUrl revalidada y emailVerified', async () => {
    const me = stack.userId;
    await stack.db.query("UPDATE applications SET home_url = 'https://brujula.example.com/' WHERE id = $1", [stack.applicationId]);
    const own1 = await makeApp({ name: 'Mi app', owner: me, homeUrl: 'http://evil.example.com', access: { userId: me } });
    const own2 = await makeApp({ name: 'Mi pausa', owner: me, status: 'paused', selfSignup: false, homeUrl: 'https://pausa.example.com/', access: { userId: me } });
    await makeApp({ name: 'Suspendida', owner: null, access: { userId: me, status: 'suspended' } });
    await makeApp({ name: 'Ajena', owner: null, homeUrl: 'https://ajena.example.com/' });

    const browser = new Browser();
    await enter(browser);
    const body = (await (await get(browser)).json()) as any;
    expect(body.data.user).toEqual({ name: null, email: EMAIL, emailVerified: true });
    expect(body.data.limits).toEqual({ maxOwnedApps: 3 });
    expect(body.data.ownedApps).toEqual([
      { clientId: own1.clientId, name: 'Mi app', status: 'active', acceptsNewPeople: true, homeUrl: null },
      { clientId: own2.clientId, name: 'Mi pausa', status: 'paused', acceptsNewPeople: false, homeUrl: 'https://pausa.example.com/' },
    ]);
    expect(body.data.usedApps).toEqual([
      { clientId: 'brujula-test', name: 'Brújula', homeUrl: 'https://brujula.example.com/' },
      { clientId: own1.clientId, name: 'Mi app', homeUrl: null },
    ]);
    expect(JSON.stringify(body)).not.toContain(ACCOUNT_CLIENT);

    await stack.db.query('UPDATE user_emails SET verified_at = NULL WHERE user_id = $1', [me]);
    expect(((await (await get(browser)).json()) as any).data.user.emailVerified).toBe(false);
  });

  // ---------------------------------------------------------------- AC5
  it('AUT-23-AC5: cada persona ve solo sus apps', async () => {
    const a = await makeUser('a@example.com');
    const b = await makeUser('b@example.com');
    const appA = await makeApp({ name: 'App de A', owner: a, access: { userId: a } });
    const appB = await makeApp({ name: 'App de B', owner: b, access: { userId: b } });
    const ba = new Browser();
    const bb = new Browser();
    await enter(ba, { email: 'a@example.com' });
    await enter(bb, { email: 'b@example.com' });
    const da = ((await (await get(ba, '/v1/portal/account?owner=' + b)).json()) as any).data;
    const db_ = ((await (await get(bb)).json()) as any).data;
    expect(da.ownedApps.map((x: any) => x.clientId)).toEqual([appA.clientId]);
    expect(db_.ownedApps.map((x: any) => x.clientId)).toEqual([appB.clientId]);
    expect(da.usedApps.map((x: any) => x.clientId)).toEqual([appA.clientId]);
    expect(db_.usedApps.map((x: any) => x.clientId)).toEqual([appB.clientId]);
  });

  // ---------------------------------------------------------------- AC6
  it('AUT-23-AC6: logout cierra la sesión central, audita account_logout y mata el refresh de Brújula', async () => {
    const browser = new Browser();
    const flow = await runAuthorization(stack, browser);
    const tokens = await tokenRequest(stack, {
      grant_type: 'authorization_code', code: flow.code!, redirect_uri: REDIRECT_URI, code_verifier: flow.verifier,
    });
    expect(tokens.status).toBe(200);
    await enter(browser);

    // Sin Origin: 403 y la sesión sigue.
    expect((await post(browser, '/v1/portal/account/logout', {})).status).toBe(403);
    expect((await get(browser)).status).toBe(200);

    const res = await post(browser, '/v1/portal/account/logout');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ data: { redirectTo: '/sesion-cerrada' } });
    expect(browser.cookie(COOKIE)).toBeUndefined();
    expect(await rows('SELECT revoked_at IS NOT NULL AS revoked, revoke_reason FROM sso_sessions')).toEqual([{ revoked: true, revoke_reason: 'logout' }]);
    expect(await rows("SELECT metadata->>'reason' AS reason FROM audit_events WHERE action = 'auth.logout'")).toEqual([{ reason: 'account_logout' }]);
    const refreshed = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: tokens.json.refresh_token });
    expect(refreshed.status).toBe(400);
    expect(refreshed.json.error).toBe('invalid_grant');

    expect((await post(browser, '/v1/portal/account/logout')).status).toBe(401);
  });

  // ---------------------------------------------------------------- AC9
  it('AUT-23-AC9: acceso a nexo-cuenta suspendido -> 403 y el logout sigue andando', async () => {
    const browser = new Browser();
    await enter(browser);
    await stack.db.query(
      `UPDATE application_accesses SET status = 'suspended' WHERE application_id =
         (SELECT application_id FROM oauth_clients WHERE client_id = $1)`, [ACCOUNT_CLIENT]);
    const res = await get(browser);
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error).toMatchObject({ type: 'authorization_error', code: 'ACCESS_DENIED' });
    expect((await post(browser, '/v1/portal/account/logout')).status).toBe(200);
    expect(await rows('SELECT 1 FROM sso_sessions WHERE revoked_at IS NULL')).toHaveLength(0);
  });

  it('AUT-23-AC9: Membership del Tenant NEXO suspendida -> 403', async () => {
    const browser = new Browser();
    await enter(browser);
    await stack.db.query(
      `UPDATE memberships SET status = 'suspended' WHERE tenant_id =
         (SELECT a.tenant_id FROM oauth_clients c JOIN applications a ON a.id = c.application_id WHERE c.client_id = $1)`, [ACCOUNT_CLIENT]);
    expect((await get(browser)).status).toBe(403);
  });

  it('AUT-23-AC9: sesión abierta en Brújula y ningún acceso a nexo-cuenta -> 401', async () => {
    const browser = new Browser();
    await runAuthorization(stack, browser);
    const res = await get(browser);
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error.code).toBe('UNAUTHENTICATED');
  });

  it('AUT-23-AC9: en una mutación, Origin + body inválido + sin cookie -> 401 (no 400); sin Origin -> 403 antes que nada', async () => {
    const browser = new Browser();
    for (const body of ['[1]', '{no es json', '"texto"']) {
      expect((await post(browser, '/v1/portal/account/logout', { origin }, body)).status).toBe(401);
    }
    expect((await post(browser, '/v1/portal/account/logout', {}, '[1]')).status).toBe(403);
    // Con sesión, el mismo body inválido sí es 400.
    await enter(browser);
    expect((await post(browser, '/v1/portal/account/logout', { origin }, '[1]')).status).toBe(400);
  });
});
