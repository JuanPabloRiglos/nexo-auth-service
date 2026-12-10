import { createHash } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { ensureAccountClient } from '../../src/account/account-client.ts';
import {
  Browser,
  CLIENT_ID,
  createUser,
  EMAIL,
  PASSWORD,
  postLogin,
  runAuthorization,
  startStack,
  TENANT_ID,
  tokenRequest,
  type Stack,
} from './oidc-harness.ts';

const ACCOUNT_CLIENT = 'nexo-cuenta';
const APPS = '/v1/portal/account/apps';
const REDIRECT = 'http://localhost:5173/api/cb';
const SEED_REDIRECT = 'http://localhost:5173/auth/callback';
const UUID_X = '0198a0b2-0000-7000-8000-00000000ffff';
const strip = (j: any) => ({ ...j, error: { ...j.error, requestId: undefined } });

// AUT-26: las personas de una app en la consola (lista, bloquear, reactivar).
describe('AUT-26 personas de una app', () => {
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
    await db.query("UPDATE application_accesses SET status = 'active', last_login_at = NULL, security_version = 0");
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
  const list = (b: Browser, clientId: string, query = '') => b.request(`${stack.baseUrl}${APPS}/${clientId}/people${query}`);
  const setAccess = (b: Browser, clientId: string, userId: string, payload: unknown = { access: 'blocked' }, headers: Record<string, string> | null = null) =>
    call(b, 'PATCH', `${APPS}/${clientId}/people/${userId}`, payload, headers);
  const errorOf = async (res: Response) => ((await res.json()) as any).error;

  const createApp = async (browser: Browser, extra: Record<string, unknown> = {}) => {
    const res = await call(browser, 'POST', APPS, {
      name: 'Brújula', homeUrl: 'https://brujula.example.com', redirectUri: REDIRECT, postLogoutRedirectUri: null, acceptsNewPeople: false, ...extra,
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as any;
    const [row] = await rows('SELECT a.id, a.tenant_id FROM applications a JOIN oauth_clients c ON c.application_id = a.id WHERE c.client_id = $1', [json.data.app.clientId]);
    return { clientId: json.data.app.clientId as string, secret: json.data.clientSecret as string, appId: row.id as string, tenantId: row.tenant_id as string };
  };
  const addPerson = async (tenantId: string, appId: string, userId: string, o: { status?: string; lastLoginAt?: Date | null } = {}) => {
    const m = (await rows(
      'INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) ON CONFLICT (tenant_id, user_id) DO UPDATE SET status = memberships.status RETURNING id',
      [tenantId, userId],
    ))[0].id;
    await stack.db.query(
      'INSERT INTO application_accesses (tenant_id, membership_id, application_id, status, last_login_at) VALUES ($1, $2, $3, $4, $5)',
      [tenantId, m, appId, o.status ?? 'active', o.lastLoginAt ?? null],
    );
  };
  const named = async (email: string, name: string | null) => {
    const id = await createUser(stack, { email, password: PASSWORD });
    if (name) await stack.db.query('UPDATE users SET display_name = $2 WHERE id = $1', [id, name]);
    return id;
  };
  const day = (n: number) => new Date(Date.now() - n * 86_400_000);
  const audit = (action: string) => rows('SELECT actor_user_id, tenant_id, metadata FROM audit_events WHERE action = $1', [action]);
  const data = async (res: Response) => ((await res.json()) as any).data;

  // App con dueño (sin ingresos), Ana (ayer), Martín (hace 3 días), Lucía (bloqueada).
  const scenario = async () => {
    const owner = await session();
    const app = await createApp(owner);
    const ana = await named('ana@example.com', 'Ana');
    const martin = await named('martin@example.com', 'Martín');
    const lucia = await named('lucia@example.com', null);
    await addPerson(app.tenantId, app.appId, ana, { lastLoginAt: day(1) });
    await addPerson(app.tenantId, app.appId, martin, { lastLoginAt: day(3) });
    await addPerson(app.tenantId, app.appId, lucia, { status: 'suspended' });
    return { owner, app, ana, martin, lucia };
  };

  // ---------------------------------------------------------------- AC1
  it('AUT-26-AC1: lista con dueño primero, orden por último ingreso, filtros, búsqueda escapada y counts de toda la app', async () => {
    const { owner, app, ana, martin, lucia } = await scenario();
    // Otra app del mismo dueño con una persona que NO es de la primera: no aparece, ni su email.
    const other = await createApp(owner, { name: 'Otra' });
    const zoe = await named('zoe-secreta@example.com', 'Zoe');
    await addPerson(other.tenantId, other.appId, zoe);

    const res = await list(owner, app.clientId);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const all = await data(res);
    expect(all.people.map((p: any) => p.email)).toEqual([EMAIL, 'ana@example.com', 'martin@example.com', 'lucia@example.com']);
    expect(all.people[0]).toEqual({ userId: stack.userId, name: null, email: EMAIL, access: 'active', isOwner: true, lastLoginAt: null });
    expect(all.people[1]).toMatchObject({ userId: ana, name: 'Ana', access: 'active', isOwner: false });
    expect(all.people[1].lastLoginAt).toBe((await rows('SELECT last_login_at FROM application_accesses WHERE membership_id IN (SELECT id FROM memberships WHERE user_id = $1)', [ana]))[0].last_login_at.toISOString());
    expect(all.people[2].userId).toBe(martin);
    expect(all.people[3]).toMatchObject({ userId: lucia, name: null, access: 'blocked', lastLoginAt: null });
    expect(Object.keys(all.people[3]).sort()).toEqual(['access', 'email', 'isOwner', 'lastLoginAt', 'name', 'userId']);
    expect(all.counts).toEqual({ total: 4, active: 3, blocked: 1 });
    expect(all.truncated).toBe(false);
    expect(JSON.stringify(all)).not.toContain('zoe');

    const emails = async (query: string) => {
      const r = await data(await list(owner, app.clientId, query));
      return { emails: r.people.map((p: any) => p.email), counts: r.counts };
    };
    expect(await emails('?filter=blocked')).toEqual({ emails: ['lucia@example.com'], counts: { total: 4, active: 3, blocked: 1 } });
    expect((await emails('?filter=active')).emails).toEqual([EMAIL, 'ana@example.com', 'martin@example.com']);
    expect((await emails('?filter=all')).emails).toHaveLength(4);
    expect((await emails('?q=ANA')).emails).toEqual(['ana@example.com']);
    expect((await emails('?q=martin@')).emails).toEqual(['martin@example.com']);
    // Escape real: una persona con %, _ y una barra invertida en el nombre es la única que devuelven q=%, q=_ y q=barra (sin escapar, % las traería a todas).
    const raro = await named('raro@example.com', 'Al%to_ba\\jo');
    await addPerson(app.tenantId, app.appId, raro);
    expect((await emails('?q=%25')).emails).toEqual(['raro@example.com']);
    expect((await emails('?q=_')).emails).toEqual(['raro@example.com']);
    expect((await emails('?q=%5C')).emails).toEqual(['raro@example.com']);
    // Sin escapar la barra, "%a\j%" buscaría "aj" y no la encontraría: este caso sí discrimina.
    expect((await emails('?q=a%5Cj')).emails).toEqual(['raro@example.com']);
    expect((await emails('?q=%25to_ba')).emails).toEqual(['raro@example.com']);
    expect((await emails('?q=o%25b')).emails).toEqual([]);
    expect((await emails('?q=ana&filter=blocked')).counts).toEqual({ total: 5, active: 4, blocked: 1 });

    // Otro filter, q vacío o largo, un parámetro desconocido: 400.
    for (const bad of ['?filter=todas', '?q=', `?q=${'x'.repeat(101)}`, '?foo=1']) {
      const r = await list(owner, app.clientId, bad);
      expect(r.status, bad).toBe(400);
      expect((await errorOf(r)).code).toBe('VALIDATION_FAILED');
    }
    // Cada app ve solo lo suyo.
    expect((await data(await list(owner, other.clientId))).people.map((p: any) => p.email)).toEqual([EMAIL, 'zoe-secreta@example.com']);
  });

  it('AUT-26-AC1: más de 200 que cumplen -> 200 filas y truncated true; exactamente 200 -> false', async () => {
    const owner = await session();
    const app = await createApp(owner);
    const fill = (n: number) =>
      stack.db.query(
        `WITH u AS (INSERT INTO users (status) SELECT 'active' FROM generate_series(1, $3::int) RETURNING id),
              e AS (INSERT INTO user_emails (user_id, email_normalized, is_primary) SELECT id, id::text || '@bulk.example.com', true FROM u),
              m AS (INSERT INTO memberships (tenant_id, user_id) SELECT $1, id FROM u RETURNING id)
         INSERT INTO application_accesses (tenant_id, membership_id, application_id) SELECT $1, id, $2 FROM m`,
        [app.tenantId, app.appId, n],
      );
    await fill(199); // + el dueño = 200
    let r = await data(await list(owner, app.clientId));
    expect(r.people).toHaveLength(200);
    expect(r.truncated).toBe(false);
    await fill(1);
    r = await data(await list(owner, app.clientId));
    expect(r.people).toHaveLength(200);
    expect(r.truncated).toBe(true);
    expect(r.counts.total).toBe(201);
    expect(r.people[0].isOwner).toBe(true);
  });

  // ---------------------------------------------------------------- AC2
  it('AUT-26-AC2: bloquear corta solo esa app: refresh de esta invalid_grant, el de otra app sigue, login denied blocked, la sesión central sigue', async () => {
    const owner = await session();
    const app = await createApp(owner, { acceptsNewPeople: true });
    const ana = await createUser(stack, { email: 'ana@example.com', password: PASSWORD });
    await addPerson(app.tenantId, app.appId, ana);
    await addPerson(TENANT_ID, stack.applicationId, ana);

    const browser = new Browser();
    const here = await runAuthorization(stack, browser, { clientId: app.clientId, redirectUri: REDIRECT, email: 'ana@example.com' });
    const hereTokens = await tokenRequest(stack, { grant_type: 'authorization_code', code: here.code!, redirect_uri: REDIRECT, code_verifier: here.verifier }, app.secret, app.clientId);
    expect(hereTokens.status).toBe(200);
    const seed = await runAuthorization(stack, browser, { clientId: CLIENT_ID, redirectUri: SEED_REDIRECT, email: 'ana@example.com' });
    const seedTokens = await tokenRequest(stack, { grant_type: 'authorization_code', code: seed.code!, redirect_uri: SEED_REDIRECT, code_verifier: seed.verifier, });
    expect(seedTokens.status).toBe(200);

    const res = await setAccess(owner, app.clientId, ana);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await data(res);
    expect(body.person).toMatchObject({ userId: ana, email: 'ana@example.com', access: 'blocked', isOwner: false });
    expect((await rows("SELECT status, security_version FROM application_accesses WHERE membership_id IN (SELECT id FROM memberships WHERE user_id = $1) AND application_id = $2", [ana, app.appId]))[0]).toEqual({ status: 'suspended', security_version: 1 });

    expect((await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: hereTokens.json.refresh_token }, app.secret, app.clientId)).json.error).toBe('invalid_grant');
    expect((await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: seedTokens.json.refresh_token })).status).toBe(200);
    const denied = await runAuthorization(stack, new Browser(), { clientId: app.clientId, redirectUri: REDIRECT, email: 'ana@example.com' });
    expect(denied.loginResponse?.body.data).toMatchObject({ access: 'denied', reason: 'blocked' });
    // La sesión central sigue: otra app entra por SSO sin pedir login.
    const sso = await runAuthorization(stack, browser, { clientId: CLIENT_ID, redirectUri: SEED_REDIRECT });
    expect(sso.code).toBeTruthy();
    expect(sso.loginResponse).toBeUndefined();
    // Membership y user intactos.
    expect(await rows('SELECT status FROM memberships WHERE user_id = $1', [ana])).toEqual([{ status: 'active' }, { status: 'active' }]);
    const events = await audit('app.person.blocked');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor_user_id: stack.userId, tenant_id: app.tenantId, metadata: { clientId: app.clientId, targetUserId: ana } });
    // Bloquear dos veces: 200 sin otra auditoría ni security_version.
    expect((await setAccess(owner, app.clientId, ana)).status).toBe(200);
    expect(await audit('app.person.blocked')).toHaveLength(1);
    expect((await rows('SELECT security_version FROM application_accesses WHERE application_id = $1 AND status = $2', [app.appId, 'suspended']))[0].security_version).toBe(1);
  });

  // ---------------------------------------------------------------- AC3
  it('AUT-26-AC3: reactivar no revive el refresh viejo, un login nuevo entra y repetir no audita', async () => {
    const owner = await session();
    const app = await createApp(owner, { acceptsNewPeople: true });
    const ana = await createUser(stack, { email: 'ana@example.com', password: PASSWORD });
    await addPerson(app.tenantId, app.appId, ana);
    const flow = await runAuthorization(stack, new Browser(), { clientId: app.clientId, redirectUri: REDIRECT, email: 'ana@example.com' });
    const tokens = await tokenRequest(stack, { grant_type: 'authorization_code', code: flow.code!, redirect_uri: REDIRECT, code_verifier: flow.verifier }, app.secret, app.clientId);
    expect((await setAccess(owner, app.clientId, ana)).status).toBe(200);

    const res = await setAccess(owner, app.clientId, ana, { access: 'active' });
    expect(res.status).toBe(200);
    expect((await data(res)).person.access).toBe('active');
    expect((await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: tokens.json.refresh_token }, app.secret, app.clientId)).json.error).toBe('invalid_grant');
    const again = await runAuthorization(stack, new Browser(), { clientId: app.clientId, redirectUri: REDIRECT, email: 'ana@example.com' });
    expect(again.code).toBeTruthy();
    expect((await rows('SELECT security_version FROM application_accesses WHERE application_id = $1 AND membership_id IN (SELECT id FROM memberships WHERE user_id = $2)', [app.appId, ana]))[0].security_version).toBe(1);
    expect((await setAccess(owner, app.clientId, ana, { access: 'active' })).status).toBe(200);
    expect(await audit('app.person.reactivated')).toHaveLength(1);
    expect((await audit('app.person.reactivated'))[0]).toMatchObject({ metadata: { clientId: app.clientId, targetUserId: ana } });
  });

  // ---------------------------------------------------------------- AC4
  it('AUT-26-AC4: con la app abierta, la persona bloqueada no deshace el bloqueo al entrar con contraseña', async () => {
    const owner = await session();
    const app = await createApp(owner, { acceptsNewPeople: true });
    const lucia = await createUser(stack, { email: 'lucia@example.com', password: PASSWORD });
    await addPerson(app.tenantId, app.appId, lucia);
    expect((await setAccess(owner, app.clientId, lucia)).status).toBe(200);
    const flow = await runAuthorization(stack, new Browser(), { clientId: app.clientId, redirectUri: REDIRECT, email: 'lucia@example.com' });
    expect(flow.loginResponse?.body.data).toMatchObject({ access: 'denied', reason: 'blocked' });
    expect(flow.code).toBeUndefined();
    expect((await rows('SELECT status FROM application_accesses WHERE application_id = $1 AND membership_id IN (SELECT id FROM memberships WHERE user_id = $2)', [app.appId, lucia]))[0].status).toBe('suspended');
  });

  // ---------------------------------------------------------------- AC5
  it('AUT-26-AC5: el dueño no se bloquea (409 OWNER_NOT_BLOCKABLE, sin cambios); sí puede pedir active', async () => {
    const owner = await session();
    const app = await createApp(owner);
    const res = await setAccess(owner, app.clientId, stack.userId);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ type: 'conflict', code: 'OWNER_NOT_BLOCKABLE' });
    expect((await rows('SELECT status, security_version FROM application_accesses WHERE application_id = $1', [app.appId]))[0]).toEqual({ status: 'active', security_version: 0 });
    expect(await audit('app.person.blocked')).toHaveLength(0);
    const ok = await setAccess(owner, app.clientId, stack.userId, { access: 'active' });
    expect(ok.status).toBe(200);
    expect((await data(ok)).person.isOwner).toBe(true);
  });

  it('AUT-26-AC5: el UUID del dueño en MAYÚSCULAS tampoco se bloquea (409, sin cambios, sin revocar ni auditar)', async () => {
    const owner = await session();
    const app = await createApp(owner);
    await stack.db.query(
      "INSERT INTO oidc_payloads (kind, id_hash, payload, account_id, expires_at) VALUES ('RefreshToken', decode(repeat('ab', 32), 'hex'), $1::jsonb, $2, now() + interval '1 hour')",
      [JSON.stringify({ clientId: app.clientId }), stack.userId],
    );
    const res = await setAccess(owner, app.clientId, stack.userId.toUpperCase());
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ type: 'conflict', code: 'OWNER_NOT_BLOCKABLE' });
    expect((await rows('SELECT status, security_version FROM application_accesses WHERE application_id = $1', [app.appId]))[0]).toEqual({ status: 'active', security_version: 0 });
    expect(await rows("SELECT 1 FROM oidc_payloads WHERE kind = 'RefreshToken' AND account_id = $1", [stack.userId])).toHaveLength(1);
    expect(await audit('app.person.blocked')).toHaveLength(0);
    // Reactivar con mayúsculas responde con el id canónico (minúsculas).
    const ok = await setAccess(owner, app.clientId, stack.userId.toUpperCase(), { access: 'active' });
    expect((await data(ok)).person.userId).toBe(stack.userId);
  });

  it('AUT-26-AC5: persona sin acceso a la app, app de otra persona y app inexistente -> el mismo 404, sin filtrar datos', async () => {
    const owner = await session();
    const app = await createApp(owner);
    const stranger = await named('ajena@example.com', 'Ajena');
    const member = await named('miembro@example.com', 'Miembro');
    await addPerson(app.tenantId, app.appId, member);
    // La persona ajena tiene acceso a la app de OTRO dueño.
    const intruder = await createUser(stack, { email: 'intruso@example.com', password: PASSWORD });
    await stack.db.query('UPDATE user_emails SET verified_at = now() WHERE user_id = $1', [intruder]);
    const theirs = await session('intruso@example.com');
    const theirApp = await createApp(theirs, { name: 'Ajena' });

    const sinAcceso = await setAccess(owner, app.clientId, stranger);
    const ajena = await setAccess(owner, theirApp.clientId, intruder);
    const inexistente = await setAccess(owner, 'no-existe-abc123', stranger);
    const getAjena = await list(owner, theirApp.clientId);
    const getInexistente = await list(owner, 'no-existe-abc123');
    for (const res of [sinAcceso, ajena, inexistente, getAjena, getInexistente]) expect(res.status).toBe(404);
    const bodies = await Promise.all([sinAcceso, ajena, inexistente, getAjena, getInexistente].map(async (r) => strip(await r.json())));
    for (const b of bodies) expect(b).toEqual(bodies[0]);
    expect(bodies[0].error.code).toBe('NOT_FOUND');
    expect(JSON.stringify(bodies)).not.toContain('intruso');
    expect(JSON.stringify(bodies)).not.toContain('ajena@');
    // La persona ajena no fue tocada.
    expect(await rows("SELECT 1 FROM application_accesses WHERE status = 'suspended'")).toHaveLength(0);
    expect(await audit('app.person.blocked')).toHaveLength(0);
    // Un userId con una persona de otra app de la misma persona: 404 también.
    expect((await setAccess(owner, app.clientId, intruder)).status).toBe(404);
  });

  it('AUT-26-AC5: sin Origin (o con otro) -> 403 ACCESS_DENIED y nada cambia, aun sin sesión', async () => {
    const { owner, app, ana } = await scenario();
    for (const headers of [{}, { origin: 'https://evil.example.com' }] as Record<string, string>[]) {
      for (const b of [owner, new Browser()]) {
        const res = await setAccess(b, app.clientId, ana, { access: 'blocked' }, headers);
        expect(res.status).toBe(403);
        expect((await errorOf(res)).code).toBe('ACCESS_DENIED');
      }
    }
    expect(await audit('app.person.blocked')).toHaveLength(0);
    expect(await rows("SELECT 1 FROM application_accesses WHERE status = 'suspended'")).toHaveLength(1);
  });

  it('AUT-26-AC5: app suspendida por NEXO -> 409 APP_SUSPENDED sin cambios ni auditoría', async () => {
    const { owner, app, ana } = await scenario();
    await stack.db.query("UPDATE applications SET status = 'suspended' WHERE id = $1", [app.appId]);
    for (const access of ['blocked', 'active']) {
      const res = await setAccess(owner, app.clientId, ana, { access });
      expect(res.status).toBe(409);
      expect(await errorOf(res)).toMatchObject({ type: 'conflict', code: 'APP_SUSPENDED' });
    }
    expect((await rows('SELECT status FROM application_accesses WHERE membership_id IN (SELECT id FROM memberships WHERE user_id = $1)', [ana]))[0].status).toBe('active');
    expect(await audit('app.person.blocked')).toHaveLength(0);
  });

  it('AUT-26-AC5: tipos estrictos y orden de errores (401 -> 429 -> 400 de schema -> 404 -> 409)', async () => {
    const { owner, app, ana } = await scenario();
    expect((await call(new Browser(), 'PATCH', `${APPS}/${app.clientId}/people/${ana}`, '[1]', undefined, true)).status).toBe(401);
    expect((await list(new Browser(), app.clientId)).status).toBe(401);
    const bad: unknown[] = [{}, { access: 'otro' }, { access: true }, { access: 1 }, { access: ['blocked'] }, { access: null }, { access: 'blocked', extra: 1 }, [], 'blocked'];
    for (const payload of bad) {
      const res = await setAccess(owner, app.clientId, ana, payload);
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect((await errorOf(res)).code).toBe('VALIDATION_FAILED');
    }
    expect((await call(owner, 'PATCH', `${APPS}/${app.clientId}/people/${ana}`, '{roto', undefined, true)).status).toBe(400);
    expect((await call(owner, 'PATCH', `${APPS}/${app.clientId}/people/no-es-uuid`, { access: 'blocked' })).status).toBe(400);
    // El 400 de schema gana al 404 (app inexistente con body inválido).
    expect((await setAccess(owner, 'no-existe-abc123', UUID_X, { access: 'otro' })).status).toBe(400);
    expect((await setAccess(owner, 'no-existe-abc123', UUID_X)).status).toBe(404);
    // Persona ajena en app activa -> 404. (Con la app suspendida la app se mira primero: 409 APP_SUSPENDED antes del 404; ver el test de app suspendida.)
    expect((await setAccess(owner, app.clientId, UUID_X)).status).toBe(404);
    expect(await audit('app.person.blocked')).toHaveLength(0);
    // 429: con el freno agotado, ni el schema ni el 404 se miran. El GET no tiene freno.
    const key = createHash('sha256').update(`user:${stack.userId}`).digest();
    await stack.db.query("INSERT INTO login_throttle (scope, key_hash, tat) VALUES ('account_write', $1, $2) ON CONFLICT (scope, key_hash) DO UPDATE SET tat = $2", [key, new Date(Date.now() + 900_000)]);
    for (const res of [await setAccess(owner, app.clientId, ana, { access: 'otro' }), await setAccess(owner, 'no-existe-abc123', UUID_X)]) {
      expect(res.status).toBe(429);
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect((await errorOf(res)).code).toBe('RATE_LIMITED');
    }
    expect((await list(owner, app.clientId)).status).toBe(200);
  });

  // ---------------------------------------------------------------- AC6
  it('AUT-26-AC6: un login con canje del code de Ana actualiza su lastLoginAt en la lista', async () => {
    const owner = await session();
    const app = await createApp(owner, { acceptsNewPeople: true });
    const ana = await createUser(stack, { email: 'ana@example.com', password: PASSWORD });
    await addPerson(app.tenantId, app.appId, ana);
    expect((await data(await list(owner, app.clientId))).people.find((p: any) => p.userId === ana).lastLoginAt).toBeNull();
    const flow = await runAuthorization(stack, new Browser(), { clientId: app.clientId, redirectUri: REDIRECT, email: 'ana@example.com' });
    const before = Date.now();
    expect((await tokenRequest(stack, { grant_type: 'authorization_code', code: flow.code!, redirect_uri: REDIRECT, code_verifier: flow.verifier }, app.secret, app.clientId)).status).toBe(200);
    const person = (await data(await list(owner, app.clientId))).people.find((p: any) => p.userId === ana);
    expect(Math.abs(new Date(person.lastLoginAt).getTime() - before)).toBeLessThan(3000);
  });
});
