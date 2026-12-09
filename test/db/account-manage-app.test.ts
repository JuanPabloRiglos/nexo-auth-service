import { createHash, randomBytes } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { ensureAccountClient } from '../../src/account/account-client.ts';
import {
  authorizeUrl,
  Browser,
  createUser,
  EMAIL,
  PASSWORD,
  pkcePair,
  postLogin,
  runAuthorization,
  sha256,
  startStack,
  TENANT_ID,
  tokenRequest,
  type Stack,
} from './oidc-harness.ts';

const ACCOUNT_CLIENT = 'nexo-cuenta';
const APPS = '/v1/portal/account/apps';
const REDIRECT = 'http://localhost:5173/api/cb';
const NUEVA = 'http://localhost:5173/api/nueva';
const strip = (j: any) => ({ ...j, error: { ...j.error, requestId: undefined } });

// AUT-25: administrar una app propia (PATCH, secreto nuevo, pausa, reactivar, eliminar).
describe('AUT-25 administrar una app desde la consola', () => {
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
    const { db } = stack;
    await db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
    await db.query('DELETE FROM application_accesses WHERE membership_id IN (SELECT id FROM memberships WHERE user_id <> $1)', [stack.userId]);
    await db.query('DELETE FROM memberships WHERE user_id <> $1', [stack.userId]);
    const owned = '(SELECT id FROM applications WHERE owner_user_id IS NOT NULL)';
    await db.query(`DELETE FROM signup_challenges WHERE application_id IN ${owned}`);
    await db.query(`DELETE FROM application_accesses WHERE application_id IN ${owned}`);
    await db.query(`DELETE FROM oauth_clients WHERE application_id IN ${owned}`);
    const tenants = (await db.query('SELECT tenant_id FROM applications WHERE owner_user_id IS NOT NULL')).rows.map((r) => r.tenant_id);
    await db.query('DELETE FROM applications WHERE tenant_id = ANY($1::uuid[])', [tenants]);
    await db.query('DELETE FROM memberships WHERE tenant_id = ANY($1::uuid[])', [tenants]);
    await db.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenants]);
    await db.query('DELETE FROM credentials WHERE user_id <> $1', [stack.userId]);
    await db.query('DELETE FROM user_emails WHERE user_id <> $1', [stack.userId]);
    await db.query('DELETE FROM users WHERE id <> $1', [stack.userId]);
    const nexo = '(SELECT a.tenant_id FROM oauth_clients c JOIN applications a ON a.id = c.application_id WHERE c.client_id = $1)';
    await db.query(`DELETE FROM application_accesses WHERE tenant_id = ${nexo}`, [ACCOUNT_CLIENT]);
    await db.query(`DELETE FROM memberships WHERE tenant_id = ${nexo}`, [ACCOUNT_CLIENT]);
  });

  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  const session = async (email = EMAIL) => {
    const browser = new Browser();
    const first = await browser.follow(`${stack.baseUrl}/v1/portal/account/login`);
    const last = new URL(first.hops.at(-1)!);
    const login = await postLogin(stack, browser, last.pathname.split('/').pop()!, email, PASSWORD);
    await browser.follow(`${stack.baseUrl}${login.body.data.continuation}`);
    return browser;
  };
  const call = (browser: Browser, method: string, path: string, payload: unknown = {}, headers: Record<string, string> | null = null, raw = false) =>
    browser.request(`${stack.baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(headers ?? { origin }) },
      body: raw ? (payload as string) : JSON.stringify(payload),
    });
  const patch = (b: Browser, clientId: string, payload: unknown) => call(b, 'PATCH', `${APPS}/${clientId}`, payload);
  const secret = (b: Browser, clientId: string) => call(b, 'POST', `${APPS}/${clientId}/secret`);
  const pause = (b: Browser, clientId: string) => call(b, 'POST', `${APPS}/${clientId}/pause`);
  const resume = (b: Browser, clientId: string) => call(b, 'POST', `${APPS}/${clientId}/resume`);
  const del = (b: Browser, clientId: string, confirmName = 'Brújula') => call(b, 'DELETE', `${APPS}/${clientId}`, { confirmName });
  const errorOf = async (res: Response) => ((await res.json()) as any).error;

  // App creada por la consola (con su secreto real).
  const createApp = async (browser: Browser, extra: Record<string, unknown> = {}) => {
    const res = await call(browser, 'POST', APPS, {
      name: 'Brújula', homeUrl: 'https://brujula.example.com', redirectUri: REDIRECT, postLogoutRedirectUri: null, acceptsNewPeople: false, ...extra,
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as any;
    const [row] = await rows(
      'SELECT a.id, a.tenant_id, c.id AS pk FROM applications a JOIN oauth_clients c ON c.application_id = a.id WHERE c.client_id = $1',
      [json.data.app.clientId],
    );
    return {
      clientId: json.data.app.clientId as string, secret: json.data.clientSecret as string,
      appId: row.id as string, tenantId: row.tenant_id as string, pk: row.pk as string,
    };
  };
  // Login + code + canje.
  const signIn = async (clientId: string, secretValue: string, email = EMAIL) => {
    const flow = await runAuthorization(stack, new Browser(), { clientId, redirectUri: REDIRECT, email });
    if (!flow.code) return { flow, tokens: undefined };
    const tokens = await tokenRequest(
      stack, { grant_type: 'authorization_code', code: flow.code, redirect_uri: REDIRECT, code_verifier: flow.verifier }, secretValue, clientId,
    );
    return { flow, tokens };
  };
  const refresh = (clientId: string, secretValue: string, token: string) =>
    tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: token }, secretValue, clientId);
  const addPerson = async (tenantId: string, appId: string, userId: string, status = 'active') => {
    const m = (await rows(
      'INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) ON CONFLICT (tenant_id, user_id) DO UPDATE SET status = memberships.status RETURNING id',
      [tenantId, userId],
    ))[0].id;
    await stack.db.query('INSERT INTO application_accesses (tenant_id, membership_id, application_id, status) VALUES ($1, $2, $3, $4)', [tenantId, m, appId, status]);
  };
  const audit = (action: string) => rows('SELECT actor_user_id, tenant_id, metadata FROM audit_events WHERE action = $1', [action]);
  const authError = async (clientId: string, redirectUri: string) => {
    const res = await new Browser().request(authorizeUrl(stack.issuer, { clientId, redirectUri, challenge: pkcePair().challenge }));
    return { status: res.status, location: res.headers.get('location') };
  };
  // Foto completa de una app para comprobar "sin cambios".
  const snapshot = async (clientId: string) => ({
    app: await rows('SELECT a.status, a.home_url, a.self_signup, a.security_version, a.updated_at FROM applications a JOIN oauth_clients c ON c.application_id = a.id WHERE c.client_id = $1', [clientId]),
    client: await rows('SELECT secret_hash, updated_at FROM oauth_clients WHERE client_id = $1', [clientId]),
    uris: await rows('SELECT r.redirect_uri, p.post_logout_redirect_uri AS p FROM oauth_clients c LEFT JOIN oauth_redirect_uris r ON r.oauth_client_id = c.id LEFT JOIN oauth_post_logout_redirect_uris p ON p.oauth_client_id = c.id WHERE c.client_id = $1', [clientId]),
    accesses: await rows('SELECT aa.status FROM application_accesses aa JOIN oauth_clients c ON c.application_id = aa.application_id WHERE c.client_id = $1 ORDER BY aa.id', [clientId]),
    payloads: await rows("SELECT count(*)::int AS n FROM oidc_payloads WHERE payload->>'clientId' = $1", [clientId]),
    audits: await rows("SELECT count(*)::int AS n FROM audit_events WHERE action LIKE 'app.%' AND action <> 'app.created'"),
  });

  // ---------------------------------------------------------------- AC1
  it('AUT-25-AC1: PATCH de redirectUri -> la URI vieja da el error de la librería y la nueva llega al callback, sin reiniciar', async () => {
    const browser = await session();
    const app = await createApp(browser);
    expect((await signIn(app.clientId, app.secret)).flow.code).toBeTruthy();
    const res = await patch(browser, app.clientId, { redirectUri: NUEVA });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const json = (await res.json()) as any;
    expect(json.data.app).toEqual({
      clientId: app.clientId, name: 'Brújula', status: 'active', acceptsNewPeople: false, homeUrl: 'https://brujula.example.com/',
      redirectUri: NUEVA, postLogoutRedirectUri: 'https://brujula.example.com/', issuer: stack.config.oidc.issuer, people: { total: 1, blocked: 0 },
    });
    expect(await authError(app.clientId, REDIRECT)).toEqual({ status: 400, location: null });
    const flow = await runAuthorization(stack, new Browser(), { clientId: app.clientId, redirectUri: NUEVA });
    expect(flow.code).toBeTruthy();
    expect(flow.callback?.href.startsWith(NUEVA)).toBe(true);
    expect(await rows('SELECT redirect_uri FROM oauth_redirect_uris WHERE oauth_client_id = $1', [app.pk])).toEqual([{ redirect_uri: NUEVA }]);
  });

  it('AUT-25-AC1: PATCH con http://x.example.com -> 400 HTTPS_REQUIRED y nada cambia; mismas reglas que el alta', async () => {
    const browser = await session();
    const app = await createApp(browser);
    const before = await snapshot(app.clientId);
    const res = await patch(browser, app.clientId, { redirectUri: 'http://x.example.com' });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({ type: 'validation_error', code: 'VALIDATION_FAILED', details: [{ field: 'redirectUri', code: 'HTTPS_REQUIRED' }] });
    const many = await patch(browser, app.clientId, { homeUrl: 'ftp://x.example.com', redirectUri: 'https://a.example.com/#f', postLogoutRedirectUri: 'https://u:p@a.example.com' });
    expect((await errorOf(many)).details).toEqual([
      { field: 'homeUrl', code: 'INVALID_URL' }, { field: 'redirectUri', code: 'INVALID_URL' }, { field: 'postLogoutRedirectUri', code: 'INVALID_URL' },
    ]);
    expect(await snapshot(app.clientId)).toEqual(before);
  });

  it('AUT-25-AC1: { postLogoutRedirectUri: null, homeUrl } -> la post-logout queda la homeUrl nueva; app.updated con los campos exactos y sin URLs', async () => {
    const browser = await session();
    const app = await createApp(browser, { postLogoutRedirectUri: 'https://brujula.example.com/chau' });
    const res = await patch(browser, app.clientId, { postLogoutRedirectUri: null, homeUrl: 'https://nueva.example.com' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.app).toMatchObject({ homeUrl: 'https://nueva.example.com/', postLogoutRedirectUri: 'https://nueva.example.com/' });
    expect(await rows('SELECT post_logout_redirect_uri AS u FROM oauth_post_logout_redirect_uris WHERE oauth_client_id = $1', [app.pk]))
      .toEqual([{ u: 'https://nueva.example.com/' }]);
    const events = await audit('app.updated');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor_user_id: stack.userId, tenant_id: app.tenantId, metadata: { clientId: app.clientId, fields: ['homeUrl', 'postLogoutRedirectUri'] } });
    expect(JSON.stringify(await rows('SELECT * FROM audit_events'))).not.toMatch(/nueva\.example|brujula\.example|localhost/);
    // Un PATCH que no cambia nada: 200 sin auditoría; "" también vale como vacía.
    expect((await patch(browser, app.clientId, { homeUrl: 'https://nueva.example.com', postLogoutRedirectUri: '', acceptsNewPeople: false })).status).toBe(200);
    expect(await audit('app.updated')).toHaveLength(1);
  });

  it('AUT-25-AC1: app con home_url NULL: post-logout vacía sin mandar homeUrl -> 400 REQUIRED en homeUrl; con homeUrl pasa', async () => {
    const browser = await session();
    const app = await createApp(browser);
    await stack.db.query('UPDATE applications SET home_url = NULL WHERE id = $1', [app.appId]);
    const res = await patch(browser, app.clientId, { postLogoutRedirectUri: null });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).details).toEqual([{ field: 'homeUrl', code: 'REQUIRED' }]);
    expect((await patch(browser, app.clientId, { redirectUri: NUEVA })).status).toBe(200);
    expect((await patch(browser, app.clientId, { postLogoutRedirectUri: null, homeUrl: 'https://h.example.com' })).status).toBe(200);
  });

  it('AUT-25-AC1: tipos estrictos: "true"/1/["true"]/null, name, campo extra, body vacío o roto -> 400 sin cambios', async () => {
    const browser = await session();
    const app = await createApp(browser);
    const before = await snapshot(app.clientId);
    for (const payload of [
      { acceptsNewPeople: 'true' }, { acceptsNewPeople: 1 }, { acceptsNewPeople: ['true'] }, { acceptsNewPeople: null }, { homeUrl: 5 }, { homeUrl: null },
      { redirectUri: null }, { postLogoutRedirectUri: 5 }, { name: 'Otro' }, { owner: 'x' }, {}, [], 'texto',
    ]) {
      const res = await patch(browser, app.clientId, payload);
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(await errorOf(res)).toMatchObject({ type: 'validation_error', code: 'VALIDATION_FAILED' });
    }
    expect((await call(browser, 'PATCH', `${APPS}/${app.clientId}`, '{rota', null, true)).status).toBe(400);
    for (const path of ['secret', 'pause', 'resume']) {
      expect((await call(browser, 'POST', `${APPS}/${app.clientId}/${path}`, { x: 1 })).status, path).toBe(400);
    }
    for (const payload of [{ confirmName: 5 }, { confirmName: null }, {}, { confirmName: 'Brújula', x: 1 }]) {
      expect((await call(browser, 'DELETE', `${APPS}/${app.clientId}`, payload)).status, JSON.stringify(payload)).toBe(400);
    }
    const noBody = await browser.request(`${stack.baseUrl}${APPS}/${app.clientId}`, { method: 'DELETE', headers: { origin } });
    expect(noBody.status).toBe(400);
    expect(await snapshot(app.clientId)).toEqual(before);
  });

  // ---------------------------------------------------------------- AC2
  it('AUT-25-AC2: acceptsNewPeople false -> cuenta sin acceso denied sin reason, la que tenía acceso entra; true -> la sin acceso entra', async () => {
    const browser = await session();
    const app = await createApp(browser, { acceptsNewPeople: true });
    const conAcceso = await createUser(stack, { email: 'con@example.com', password: PASSWORD });
    await createUser(stack, { email: 'sin@example.com', password: PASSWORD });
    await addPerson(app.tenantId, app.appId, conAcceso);
    const off = await patch(browser, app.clientId, { acceptsNewPeople: false });
    expect(off.status).toBe(200);
    expect(((await off.json()) as any).data.app.acceptsNewPeople).toBe(false);
    expect(await rows('SELECT self_signup FROM applications WHERE id = $1', [app.appId])).toEqual([{ self_signup: false }]);

    const denied = await runAuthorization(stack, new Browser(), { clientId: app.clientId, redirectUri: REDIRECT, email: 'sin@example.com' });
    expect(denied.loginResponse?.body.data.access).toBe('denied');
    expect(denied.loginResponse?.body.data).not.toHaveProperty('reason');
    expect(denied.code).toBeUndefined();
    const enters = await runAuthorization(stack, new Browser(), { clientId: app.clientId, redirectUri: REDIRECT, email: 'con@example.com' });
    expect(enters.loginResponse?.body.data.access).toBe('granted');
    expect(enters.code).toBeTruthy();

    expect((await patch(browser, app.clientId, { acceptsNewPeople: true })).status).toBe(200);
    const open = await runAuthorization(stack, new Browser(), { clientId: app.clientId, redirectUri: REDIRECT, email: 'sin@example.com' });
    expect(open.loginResponse?.body.data.access).toBe('granted');
    expect(open.code).toBeTruthy();
    expect((await audit('app.updated')).map((e) => e.metadata.fields)).toEqual([['acceptsNewPeople'], ['acceptsNewPeople']]);
  });

  // ---------------------------------------------------------------- AC3
  it('AUT-25-AC3: secreto nuevo -> el viejo da invalid_client, con el nuevo el refresh vigente canjea 200; auditoría y logs sin el secreto', async () => {
    const browser = await session();
    const app = await createApp(browser);
    const { tokens } = await signIn(app.clientId, app.secret);
    const refreshToken: string = tokens!.json.refresh_token;
    expect(refreshToken).toBeTruthy();
    const payloadsBefore = await rows("SELECT count(*)::int AS n FROM oidc_payloads WHERE kind IN ('Grant', 'RefreshToken', 'Session')");

    const res = await secret(browser, app.clientId);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const json = (await res.json()) as any;
    const fresh: string = json.data.clientSecret;
    expect(Object.keys(json.data)).toEqual(['clientSecret']);
    expect(fresh).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fresh).not.toBe(app.secret);
    expect(Buffer.compare((await rows('SELECT secret_hash FROM oauth_clients WHERE client_id = $1', [app.clientId]))[0].secret_hash, sha256(fresh))).toBe(0);
    expect(await rows("SELECT count(*)::int AS n FROM oidc_payloads WHERE kind IN ('Grant', 'RefreshToken', 'Session')")).toEqual(payloadsBefore);

    const old = await refresh(app.clientId, app.secret, refreshToken);
    expect(old.status).toBe(401);
    expect(old.json.error).toBe('invalid_client');
    const ok = await refresh(app.clientId, fresh, refreshToken);
    expect(ok.status).toBe(200);
    expect(ok.json.refresh_token).toBeTruthy();

    const events = await audit('app.secret_rotated');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor_user_id: stack.userId, tenant_id: app.tenantId, metadata: { clientId: app.clientId } });
    expect(Object.keys(events[0].metadata)).toEqual(['clientId']);
    expect(JSON.stringify(await rows('SELECT * FROM audit_events'))).not.toContain(fresh);
    expect(stack.logs.raw().join('\n')).not.toContain(fresh);
    expect(stack.logs.raw().join('\n')).not.toContain(app.secret);
    // El detalle nunca lo devuelve.
    expect(await (await browser.request(`${stack.baseUrl}${APPS}/${app.clientId}`)).text()).not.toContain(fresh);
  });

  // ---------------------------------------------------------------- AC4
  it('AUT-25-AC4: pausa -> refresh y code sin canjear invalid_grant, login reason paused; reactivar no revive y un login nuevo entra; pausar dos veces audita una', async () => {
    const browser = await session();
    const app = await createApp(browser);
    const { tokens } = await signIn(app.clientId, app.secret);
    const refreshToken: string = tokens!.json.refresh_token;
    const pending = await runAuthorization(stack, new Browser(), { clientId: app.clientId, redirectUri: REDIRECT });
    expect(pending.code).toBeTruthy();

    const res = await pause(browser, app.clientId);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data.app.status).toBe('paused');
    expect((await refresh(app.clientId, app.secret, refreshToken)).json.error).toBe('invalid_grant');
    const code = await tokenRequest(stack, { grant_type: 'authorization_code', code: pending.code!, redirect_uri: REDIRECT, code_verifier: pending.verifier }, app.secret, app.clientId);
    expect(code.status).toBe(400);
    expect(code.json.error).toBe('invalid_grant');
    const login = await runAuthorization(stack, new Browser(), { clientId: app.clientId, redirectUri: REDIRECT });
    expect(login.loginResponse?.body.data).toMatchObject({ access: 'denied', reason: 'paused' });

    // Idempotente: otro /pause seguido no suma auditoría ni security_version.
    expect((await pause(browser, app.clientId)).status).toBe(200);
    expect(await audit('app.paused')).toHaveLength(1);
    expect(await rows('SELECT security_version FROM applications WHERE id = $1', [app.appId])).toEqual([{ security_version: 1 }]);

    const back = await resume(browser, app.clientId);
    expect(back.status).toBe(200);
    expect(((await back.json()) as any).data.app.status).toBe('active');
    expect((await refresh(app.clientId, app.secret, refreshToken)).json.error).toBe('invalid_grant');
    const again = await signIn(app.clientId, app.secret);
    expect(again.tokens?.status).toBe(200);
    // Reactivar una activa: 200 sin otra auditoría.
    expect((await resume(browser, app.clientId)).status).toBe(200);
    expect(await audit('app.resumed')).toHaveLength(1);
    expect((await audit('app.paused'))[0]).toMatchObject({ tenant_id: app.tenantId, metadata: { clientId: app.clientId } });
  });

  // ---------------------------------------------------------------- AC5
  it('AUT-25-AC5: app suspendida por NEXO -> PATCH (aun con body inválido), secret, pause, resume y DELETE dan 409 APP_SUSPENDED sin cambios ni auditoría', async () => {
    const browser = await session();
    const app = await createApp(browser);
    await signIn(app.clientId, app.secret);
    await addPerson(app.tenantId, app.appId, await createUser(stack, { email: 'otra@example.com', password: PASSWORD }));
    await stack.db.query("UPDATE applications SET status = 'suspended' WHERE id = $1", [app.appId]);
    const before = await snapshot(app.clientId);
    expect(before.payloads[0].n).toBeGreaterThan(0);
    expect(before.accesses).toHaveLength(2);

    const results = [
      await patch(browser, app.clientId, { redirectUri: NUEVA }),
      await patch(browser, app.clientId, { redirectUri: 'http://x.example.com' }),
      await secret(browser, app.clientId),
      await pause(browser, app.clientId),
      await resume(browser, app.clientId),
      await del(browser, app.clientId),
      await del(browser, app.clientId, 'otro nombre'),
    ];
    for (const res of results) {
      expect(res.status).toBe(409);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await errorOf(res)).toMatchObject({ type: 'conflict', code: 'APP_SUSPENDED' });
    }
    expect(await snapshot(app.clientId)).toEqual(before);
    expect(await rows('SELECT 1 FROM applications WHERE id = $1', [app.appId])).toHaveLength(1);
    expect(await rows("SELECT 1 FROM audit_events WHERE action LIKE 'app.%' AND action <> 'app.created'")).toHaveLength(0);
  });

  // ---------------------------------------------------------------- AC6
  it('AUT-25-AC6: DELETE con 3 personas, desafío y refresh -> 204 y no queda nada de la app; las cuentas siguen y el tope libera un lugar', async () => {
    const browser = await session();
    // El tope es 3: con estas 3 apps no entra una cuarta; al borrar una queda lugar.
    const app = await createApp(browser);
    await createApp(browser, { name: 'Segunda' });
    await createApp(browser, { name: 'Tercera' });
    const cuarta = { name: 'Cuarta', homeUrl: 'https://c.example.com', redirectUri: REDIRECT };
    expect((await call(browser, 'POST', APPS, cuarta)).status).toBe(409);

    const dos = await createUser(stack, { email: 'dos@example.com', password: PASSWORD });
    const tres = await createUser(stack, { email: 'tres@example.com', password: PASSWORD });
    await addPerson(app.tenantId, app.appId, dos);
    await addPerson(app.tenantId, app.appId, tres, 'suspended');
    // `dos` también entra a la Brújula del seed (otra app, otro tenant).
    await addPerson(TENANT_ID, stack.applicationId, dos);
    await stack.db.query(
      `INSERT INTO signup_challenges (interaction_uid, client_id, application_id, email_normalized, code_hmac, created_at, expires_at)
       VALUES ('uid-1', $1, $2, 'nuevo@example.com', $3, now(), now() + interval '10 minutes')`,
      [app.clientId, app.appId, randomBytes(32)],
    );
    const { tokens } = await signIn(app.clientId, app.secret);
    const refreshToken: string = tokens!.json.refresh_token;
    expect((await rows("SELECT count(*)::int AS n FROM oidc_payloads WHERE payload->>'clientId' = $1", [app.clientId]))[0].n).toBeGreaterThan(0);
    const detail = (await (await browser.request(`${stack.baseUrl}${APPS}/${app.clientId}`)).json()) as any;
    expect(detail.data.app.people).toEqual({ total: 3, blocked: 1 });

    // Confirmación que no coincide exacto: 400 MISMATCH y nada cambia.
    const before = await snapshot(app.clientId);
    for (const wrong of ['brujula', 'Brújul', '', 'Segunda']) {
      const bad = await del(browser, app.clientId, wrong);
      expect(bad.status, wrong).toBe(400);
      expect(await errorOf(bad)).toMatchObject({ type: 'validation_error', code: 'VALIDATION_FAILED', details: [{ field: 'confirmName', code: 'MISMATCH' }] });
    }
    expect(await snapshot(app.clientId)).toEqual(before);

    const res = await del(browser, app.clientId, ' Brújula ');
    expect(res.status).toBe(204);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toBe('');

    const gone = async (sql: string, params: unknown[]) => expect(await rows(sql, params), sql).toEqual([]);
    await gone('SELECT 1 FROM applications WHERE id = $1', [app.appId]);
    await gone('SELECT 1 FROM oauth_clients WHERE client_id = $1 OR application_id = $2', [app.clientId, app.appId]);
    await gone('SELECT 1 FROM oauth_redirect_uris WHERE oauth_client_id = $1', [app.pk]);
    await gone('SELECT 1 FROM oauth_post_logout_redirect_uris WHERE oauth_client_id = $1', [app.pk]);
    await gone('SELECT 1 FROM application_accesses WHERE application_id = $1', [app.appId]);
    await gone('SELECT 1 FROM signup_challenges WHERE application_id = $1', [app.appId]);
    await gone("SELECT 1 FROM oidc_payloads WHERE kind IN ('Grant', 'AuthorizationCode', 'AccessToken', 'RefreshToken') AND payload->>'clientId' = $1", [app.clientId]);
    await gone('SELECT 1 FROM tenants WHERE id = $1', [app.tenantId]);
    await gone('SELECT 1 FROM memberships WHERE tenant_id = $1', [app.tenantId]);
    // Las 3 cuentas siguen activas con email y contraseña; una sigue entrando a Brújula del seed.
    const people = await rows(
      `SELECT u.status, count(DISTINCT e.id)::int AS emails, count(DISTINCT c.id)::int AS creds FROM users u
         JOIN user_emails e ON e.user_id = u.id JOIN credentials c ON c.user_id = u.id WHERE u.id = ANY($1::uuid[]) GROUP BY u.id, u.status`,
      [[stack.userId, dos, tres]],
    );
    expect(people).toHaveLength(3);
    for (const person of people) expect(person).toEqual({ status: 'active', emails: 1, creds: 1 });
    expect((await runAuthorization(stack, new Browser(), { email: 'dos@example.com' })).code).toBeTruthy();
    // El client borrado: error de la librería; el refresh ya no existe.
    expect(await authError(app.clientId, REDIRECT)).toEqual({ status: 400, location: null });
    expect((await refresh(app.clientId, app.secret, refreshToken)).status).toBe(401);

    const events = await audit('app.deleted');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor_user_id: stack.userId, tenant_id: app.tenantId, metadata: { clientId: app.clientId } });
    expect(JSON.stringify(events[0].metadata)).not.toContain('Brújula');
    const account = (await (await browser.request(`${stack.baseUrl}/v1/portal/account`)).json()) as any;
    expect(account.data.ownedApps.map((a: any) => a.name).sort()).toEqual(['Segunda', 'Tercera']);
    expect((await call(browser, 'POST', APPS, cuarta)).status).toBe(201);
    expect((await browser.request(`${stack.baseUrl}${APPS}/${app.clientId}`)).status).toBe(404);
  });

  it('AUT-25-AC6: si el tenant tiene otra application, se borra la app pero el tenant y sus Memberships quedan', async () => {
    const browser = await session();
    const app = await createApp(browser);
    await stack.db.query("INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'otra-del-tenant', 'Otra')", [app.tenantId]);
    expect((await del(browser, app.clientId)).status).toBe(204);
    expect(await rows('SELECT 1 FROM tenants WHERE id = $1', [app.tenantId])).toHaveLength(1);
    expect(await rows('SELECT 1 FROM memberships WHERE tenant_id = $1', [app.tenantId])).toHaveLength(1);
    expect(await rows('SELECT 1 FROM applications WHERE tenant_id = $1', [app.tenantId])).toHaveLength(1);
    expect(await rows('SELECT 1 FROM application_accesses WHERE tenant_id = $1', [app.tenantId])).toHaveLength(0);
  });

  it('AUT-25-AC6: un error a mitad del borrado deja la app como estaba (una transacción)', async () => {
    const browser = await session();
    const app = await createApp(browser);
    await signIn(app.clientId, app.secret);
    // Un trigger que falla al borrar la app simula un error del DELETE: nada de lo anterior queda aplicado.
    await stack.db.query(`CREATE FUNCTION fail_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
    await stack.db.query('CREATE TRIGGER fail_delete BEFORE DELETE ON applications FOR EACH ROW EXECUTE FUNCTION fail_delete()');
    try {
      const before = await snapshot(app.clientId);
      expect(before.payloads[0].n).toBeGreaterThan(0);
      expect((await del(browser, app.clientId)).status).toBe(500);
      expect(await snapshot(app.clientId)).toEqual(before);
    } finally {
      await stack.db.query('DROP TRIGGER fail_delete ON applications');
      await stack.db.query('DROP FUNCTION fail_delete()');
    }
  });

  // ---------------------------------------------------------------- AC7
  it('AUT-25-AC7: las 5 operaciones sobre la app de otra persona o inexistente -> mismo 404, sin cambios (aun con body inválido)', async () => {
    const other = await createUser(stack, { email: 'ajena@example.com', password: PASSWORD });
    const t = (await rows("INSERT INTO tenants (name) VALUES ('Ajena') RETURNING id"))[0].id;
    const a = (await rows(
      "INSERT INTO applications (tenant_id, slug, name, owner_user_id, home_url) VALUES ($1, 'ajena-x', 'Ajena', $2, 'https://ajena.example.com/') RETURNING id", [t, other],
    ))[0].id;
    const c = (await rows(
      "INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash) VALUES ($1, 'ajena-x', 'confidential', $2) RETURNING id",
      [a, createHash('sha256').update('x').digest()],
    ))[0].id;
    await stack.db.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [c, REDIRECT]);
    await stack.db.query("INSERT INTO oauth_post_logout_redirect_uris (oauth_client_id, post_logout_redirect_uri) VALUES ($1, 'https://ajena.example.com/')", [c]);
    await addPerson(t, a, other);

    const browser = await session();
    const before = await snapshot('ajena-x');
    const attempts = (id: string) => [
      patch(browser, id, { redirectUri: NUEVA }), patch(browser, id, { redirectUri: 'http://x.example.com' }), secret(browser, id),
      pause(browser, id), resume(browser, id), del(browser, id, 'Ajena'),
    ];
    const ajena = await Promise.all(attempts('ajena-x'));
    const inexistente = await Promise.all(attempts('no-existe-abc123'));
    const bodies: any[] = [];
    for (const [i, res] of ajena.entries()) {
      expect(res.status, String(i)).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const error = await errorOf(res);
      expect(error).toMatchObject({ type: 'not_found', code: 'NOT_FOUND' });
      bodies.push(error);
      expect(inexistente[i]!.status).toBe(404);
    }
    expect(strip({ error: bodies[0] })).toEqual(strip({ error: await errorOf(inexistente[0]!) }));
    expect(await snapshot('ajena-x')).toEqual(before);
    expect(await rows('SELECT 1 FROM applications WHERE id = $1', [a])).toHaveLength(1);
    expect(await rows('SELECT 1 FROM tenants WHERE id = $1', [t])).toHaveLength(1);
  });

  it('AUT-25-AC7: sin Origin (o con otro) -> 403 ACCESS_DENIED y nada cambia, aun sin sesión', async () => {
    const browser = await session();
    const app = await createApp(browser);
    const before = await snapshot(app.clientId);
    for (const headers of [{}, { origin: 'https://evil.example.com' }] as Record<string, string>[]) {
      const sends = [
        call(browser, 'PATCH', `${APPS}/${app.clientId}`, { redirectUri: NUEVA }, headers), call(browser, 'POST', `${APPS}/${app.clientId}/secret`, {}, headers),
        call(browser, 'POST', `${APPS}/${app.clientId}/pause`, {}, headers), call(browser, 'POST', `${APPS}/${app.clientId}/resume`, {}, headers),
        call(browser, 'DELETE', `${APPS}/${app.clientId}`, { confirmName: 'Brújula' }, headers),
        call(new Browser(), 'DELETE', `${APPS}/${app.clientId}`, '[1]', headers, true),
      ];
      for (const res of await Promise.all(sends)) {
        expect(res.status).toBe(403);
        expect((await errorOf(res)).code).toBe('ACCESS_DENIED');
      }
    }
    expect(await snapshot(app.clientId)).toEqual(before);
    expect(await rows("SELECT 1 FROM login_throttle WHERE scope = 'account_write' AND tat > now() + interval '1 hour'")).toHaveLength(0);
  });

  it('AUT-25-AC7: orden de errores: 401 sin sesión -> 429 -> 400 de schema -> 404 -> 409 -> 400 con details', async () => {
    const browser = await session();
    const app = await createApp(browser);
    // 401: sin sesión (con Origin), aun con body inválido.
    expect((await call(new Browser(), 'PATCH', `${APPS}/${app.clientId}`, '[1]', undefined, true)).status).toBe(401);
    // 400 de schema gana al 404; el 404 gana al 400 con details.
    expect((await patch(browser, 'no-existe-abc123', {})).status).toBe(400);
    expect((await patch(browser, 'no-existe-abc123', { redirectUri: 'http://x.example.com' })).status).toBe(404);
    // 409 gana al 400 con details.
    await stack.db.query("UPDATE applications SET status = 'suspended' WHERE id = $1", [app.appId]);
    expect((await patch(browser, app.clientId, { redirectUri: 'http://x.example.com' })).status).toBe(409);
    await stack.db.query("UPDATE applications SET status = 'active' WHERE id = $1", [app.appId]);
    expect((await patch(browser, app.clientId, { redirectUri: 'http://x.example.com' })).status).toBe(400);
    // 429: con el freno agotado, ni el schema ni el 404 se miran.
    const key = createHash('sha256').update(`user:${stack.userId}`).digest();
    await stack.db.query("UPDATE login_throttle SET tat = $2 WHERE scope = 'account_write' AND key_hash = $1", [key, new Date(Date.now() + 900_000)]);
    for (const res of [await patch(browser, app.clientId, {}), await secret(browser, 'no-existe-abc123'), await del(browser, app.clientId)]) {
      expect(res.status).toBe(429);
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect((await errorOf(res)).code).toBe('RATE_LIMITED');
    }
    // Estas operaciones no gastan el freno de alta: solo está el del createApp.
    expect(await rows("SELECT count(*)::int AS n FROM login_throttle WHERE scope = 'app_create'")).toEqual([{ n: 1 }]);
  });

  it('AUT-25-AC7: un clientId con formato inválido en las rutas nuevas -> 400', async () => {
    const browser = await session();
    for (const bad of ['AB', 'con_guion', 'x'.repeat(65)]) {
      expect((await patch(browser, bad, { acceptsNewPeople: true })).status).toBe(400);
      expect((await del(browser, bad)).status).toBe(400);
      expect((await pause(browser, bad)).status).toBe(400);
    }
  });
});
