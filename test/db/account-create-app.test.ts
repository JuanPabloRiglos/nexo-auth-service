import { createHash } from 'node:crypto';

import * as jose from 'jose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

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
  startStack,
  tokenRequest,
  type Stack,
} from './oidc-harness.ts';

// D2: permite forzar los próximos `client_id` para probar la colisión; sin cola, el generador real.
const forced: string[] = [];
vi.mock('../../src/account/client-id.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/account/client-id.ts')>();
  return { ...actual, generateClientId: (name: string) => forced.shift() ?? actual.generateClientId(name) };
});

const ACCOUNT_CLIENT = 'nexo-cuenta';
const APPS = '/v1/portal/account/apps';
const REDIRECT = 'http://localhost:5173/api/cb';
const body = (patch: Record<string, unknown> = {}) => ({
  name: 'Brújula', homeUrl: 'https://brujula.example.com', redirectUri: REDIRECT, postLogoutRedirectUri: null, acceptsNewPeople: false,
  ...patch,
});

// Arnés común: una base, la consola lista y helpers de sesión.
const useConsole = (env: Record<string, string> = {}) => {
  const ctx = {} as { stack: Stack; origin: string };
  beforeAll(async () => {
    ctx.stack = await startStack({ env });
    ctx.origin = new URL(ctx.stack.issuer).origin;
    await ensureAccountClient(ctx.stack.db, { clientId: ACCOUNT_CLIENT, issuerOrigin: ctx.origin });
  });
  afterAll(async () => {
    await ctx.stack?.close();
  });
  afterEach(async () => {
    forced.length = 0;
    const { db } = ctx.stack;
    await db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
    // Las apps de la consola (con dueño) y todo lo suyo; y el acceso de la consola, para que cada test entre limpio.
    await db.query('DELETE FROM application_accesses WHERE application_id IN (SELECT id FROM applications WHERE owner_user_id IS NOT NULL)');
    await db.query('DELETE FROM oauth_clients WHERE application_id IN (SELECT id FROM applications WHERE owner_user_id IS NOT NULL)');
    await db.query(`DELETE FROM memberships WHERE tenant_id IN (SELECT tenant_id FROM applications WHERE owner_user_id IS NOT NULL)`);
    const tenants = (await db.query('SELECT tenant_id FROM applications WHERE owner_user_id IS NOT NULL')).rows.map((r) => r.tenant_id);
    await db.query('DELETE FROM applications WHERE owner_user_id IS NOT NULL');
    await db.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenants]);
    await db.query('UPDATE user_emails SET verified_at = now() WHERE verified_at IS NULL');
    const nexo = '(SELECT a.tenant_id FROM oauth_clients c JOIN applications a ON a.id = c.application_id WHERE c.client_id = $1)';
    await db.query(`DELETE FROM application_accesses WHERE tenant_id = ${nexo}`, [ACCOUNT_CLIENT]);
    await db.query(`DELETE FROM memberships WHERE tenant_id = ${nexo}`, [ACCOUNT_CLIENT]);
  });

  const rows = async (sql: string, params: unknown[] = []) => (await ctx.stack.db.query(sql, params)).rows as any[];
  const enter = async (browser: Browser, email = EMAIL) => {
    const first = await browser.follow(`${ctx.stack.baseUrl}/v1/portal/account/login`);
    const last = new URL(first.hops.at(-1)!);
    const login = await postLogin(ctx.stack, browser, last.pathname.split('/').pop()!, email, PASSWORD);
    await browser.follow(`${ctx.stack.baseUrl}${login.body.data.continuation}`);
  };
  const session = async (email = EMAIL) => {
    const browser = new Browser();
    await enter(browser, email);
    return browser;
  };
  const post = (browser: Browser, payload: unknown, headers: Record<string, string> | null = null, raw = false) =>
    browser.request(`${ctx.stack.baseUrl}${APPS}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(headers ?? { origin: ctx.origin }) },
      body: raw ? (payload as string) : JSON.stringify(payload),
    });
  const get = (browser: Browser, path: string) => browser.request(`${ctx.stack.baseUrl}${path}`);
  const counts = async () =>
    (await rows(`SELECT (SELECT count(*) FROM tenants) AS t, (SELECT count(*) FROM applications) AS a, (SELECT count(*) FROM oauth_clients) AS c,
                        (SELECT count(*) FROM memberships) AS m, (SELECT count(*) FROM audit_events WHERE action = 'app.created') AS e`))[0];
  let seq = 0;
  // App propia insertada a mano (para armar el tope y los casos de otra persona).
  const ownedApp = async (userId: string, status = 'active') => {
    const n = ++seq;
    const t = (await rows('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [`Propia ${n}`]))[0].id;
    const a = (await rows(
      'INSERT INTO applications (tenant_id, slug, name, status, owner_user_id) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [t, `propia-${n}`, `Propia ${n}`, status, userId],
    ))[0].id;
    const c = (await rows(
      "INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash) VALUES ($1, $2, 'confidential', $3) RETURNING id",
      [a, `propia-${n}-x`, createHash('sha256').update('x').digest()],
    ))[0].id;
    await ctx.stack.db.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [c, REDIRECT]);
    const m = (await rows('INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id', [t, userId]))[0].id;
    await ctx.stack.db.query('INSERT INTO application_accesses (tenant_id, membership_id, application_id) VALUES ($1, $2, $3)', [t, m, a]);
    return { clientId: `propia-${n}-x`, tenantId: t, appId: a };
  };
  return { ctx, rows, enter, session, post, get, counts, ownedApp };
};

describe('AUT-24 alta de apps de la consola', () => {
  const { ctx, rows, session, post, get, counts, ownedApp } = useConsole();

  // ---------------------------------------------------------------- AC2
  it('AUT-24-AC2: alta feliz -> 201 con secreto de 43, base completa, auditoría sin el secreto y listada en ownedApps', async () => {
    const { stack } = ctx;
    const browser = await session();
    const res = await post(browser, body({ postLogoutRedirectUri: '' }));
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const json = (await res.json()) as any;
    const secret: string = json.data.clientSecret;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const app = json.data.app;
    expect(app.clientId).toMatch(/^brujula-[a-z0-9]{6}$/);
    expect(app).toEqual({
      clientId: app.clientId, name: 'Brújula', status: 'active', acceptsNewPeople: false, homeUrl: 'https://brujula.example.com/',
      redirectUri: REDIRECT, postLogoutRedirectUri: 'https://brujula.example.com/', issuer: stack.config.oidc.issuer,
      people: { total: 1, blocked: 0 },
    });

    const [row] = await rows(
      `SELECT t.name AS tenant_name, a.slug, a.name, a.home_url, a.self_signup, a.owner_user_id, a.first_party, a.status, c.client_type,
              c.secret_hash, c.id AS client_pk, a.tenant_id, a.id AS app_id
         FROM oauth_clients c JOIN applications a ON a.id = c.application_id JOIN tenants t ON t.id = a.tenant_id WHERE c.client_id = $1`,
      [app.clientId],
    );
    expect(row).toMatchObject({
      tenant_name: 'Brújula', slug: app.clientId, name: 'Brújula', home_url: 'https://brujula.example.com/', self_signup: false,
      owner_user_id: stack.userId, first_party: false, status: 'active', client_type: 'confidential',
    });
    expect(Buffer.compare(row.secret_hash, createHash('sha256').update(secret).digest())).toBe(0);
    expect((await rows('SELECT redirect_uri FROM oauth_redirect_uris WHERE oauth_client_id = $1', [row.client_pk]))).toEqual([{ redirect_uri: REDIRECT }]);
    expect((await rows('SELECT post_logout_redirect_uri AS u FROM oauth_post_logout_redirect_uris WHERE oauth_client_id = $1', [row.client_pk])))
      .toEqual([{ u: 'https://brujula.example.com/' }]);
    expect(await rows(
      `SELECT m.status AS m, aa.status AS a FROM memberships m JOIN application_accesses aa ON aa.membership_id = m.id
        WHERE m.tenant_id = $1 AND m.user_id = $2 AND aa.application_id = $3`, [row.tenant_id, stack.userId, row.app_id],
    )).toEqual([{ m: 'active', a: 'active' }]);

    const audit = await rows("SELECT actor_user_id, tenant_id, metadata FROM audit_events WHERE action = 'app.created'");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: stack.userId, tenant_id: row.tenant_id, metadata: { clientId: app.clientId, via: 'console' } });
    expect(JSON.stringify(await rows('SELECT * FROM audit_events'))).not.toContain(secret);
    // D4: el secreto no está en ningún log del servicio.
    expect(stack.logs.raw().join('\n')).not.toContain(secret);

    const account = (await (await get(browser, '/v1/portal/account')).json()) as any;
    expect(account.data.ownedApps).toEqual([
      { clientId: app.clientId, name: 'Brújula', status: 'active', acceptsNewPeople: false, homeUrl: 'https://brujula.example.com/' },
    ]);
  });

  it('AUT-24-AC2: acceptsNewPeople true se guarda como self_signup y una vuelta de salir propia se respeta', async () => {
    const browser = await session();
    const res = await post(browser, body({ acceptsNewPeople: true, postLogoutRedirectUri: 'https://brujula.example.com/chau' }));
    expect(res.status).toBe(201);
    const app = ((await res.json()) as any).data.app;
    expect(app).toMatchObject({ acceptsNewPeople: true, postLogoutRedirectUri: 'https://brujula.example.com/chau' });
    expect((await rows('SELECT self_signup FROM applications WHERE owner_user_id IS NOT NULL'))).toEqual([{ self_signup: true }]);
  });

  // ---------------------------------------------------------------- AC3
  it('AUT-24-AC3: con 3 apps (una paused, una suspended) -> 409 APP_LIMIT_REACHED y ninguna fila nueva', async () => {
    const { stack } = ctx;
    await ownedApp(stack.userId);
    await ownedApp(stack.userId, 'paused');
    await ownedApp(stack.userId, 'suspended');
    const browser = await session();
    const before = await counts();
    const res = await post(browser, body());
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toMatchObject({ type: 'conflict', code: 'APP_LIMIT_REACHED' });
    expect(await counts()).toEqual(before);
  });

  it('AUT-24-AC3: carrera con 2 apps y dos POST simultáneos -> uno 201, otro 409 y quedan 3', async () => {
    const { stack } = ctx;
    await ownedApp(stack.userId);
    await ownedApp(stack.userId);
    const browser = await session();
    const results = await Promise.all([post(browser, body({ name: 'Uno' })), post(browser, body({ name: 'Dos' }))]);
    expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 409]);
    expect(await rows('SELECT count(*)::int AS n FROM applications WHERE owner_user_id = $1', [stack.userId])).toEqual([{ n: 3 }]);
    expect(await rows("SELECT count(*)::int AS n FROM audit_events WHERE action = 'app.created'")).toEqual([{ n: 1 }]);
  });

  // ---------------------------------------------------------------- AC4
  it('AUT-24-AC4: el client nuevo sirve: code, canje con el secreto del 201 (id_token, access token con su audiencia, refresh) y rechazos', async () => {
    const { stack } = ctx;
    const created = (await (await post(await session(), body())).json()) as any;
    const { clientId } = created.data.app;
    const secret: string = created.data.clientSecret;
    const [{ id: applicationId }] = await rows('SELECT application_id AS id FROM oauth_clients WHERE client_id = $1', [clientId]);

    const flow = await runAuthorization(stack, new Browser(), { clientId, redirectUri: REDIRECT });
    expect(flow.code).toBeTruthy();
    const tokens = await tokenRequest(
      stack,
      { grant_type: 'authorization_code', code: flow.code!, redirect_uri: REDIRECT, code_verifier: flow.verifier },
      secret,
      clientId,
    );
    expect(tokens.status).toBe(200);
    expect(tokens.json.id_token).toBeTruthy();
    expect(tokens.json.refresh_token).toBeTruthy();
    const keys = jose.createLocalJWKSet({ keys: stack.jwks.keys.map(({ d: _d, ...pub }) => pub) as jose.JWK[] });
    const { payload } = await jose.jwtVerify(tokens.json.access_token, keys, { issuer: stack.issuer, audience: `urn:nexo:app:${applicationId}` });
    expect(payload.sub).toBe(stack.userId);

    // Otro secreto: invalid_client.
    const flow2 = await runAuthorization(stack, new Browser(), { clientId, redirectUri: REDIRECT });
    const bad = await tokenRequest(
      stack,
      { grant_type: 'authorization_code', code: flow2.code!, redirect_uri: REDIRECT, code_verifier: flow2.verifier },
      'otro-secreto',
      clientId,
    );
    expect(bad.status).toBe(401);
    expect(bad.json.error).toBe('invalid_client');

    // Una redirect_uri no registrada: error de la librería, sin redirigir.
    const other = await new Browser().request(authorizeUrl(stack.issuer, { clientId, redirectUri: 'http://localhost:5173/otra', challenge: pkcePair().challenge }));
    expect(other.status).toBe(400);
    expect(other.headers.get('location')).toBeNull();
  });

  // ---------------------------------------------------------------- AC5
  it('AUT-24-AC5: email primario sin verificar -> 403 EMAIL_NOT_VERIFIED y sin filas', async () => {
    const { stack } = ctx;
    const browser = await session();
    await stack.db.query('UPDATE user_emails SET verified_at = NULL WHERE user_id = $1', [stack.userId]);
    const before = await counts();
    const res = await post(browser, body());
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error).toMatchObject({ type: 'authorization_error', code: 'EMAIL_NOT_VERIFIED' });
    expect(await counts()).toEqual(before);
  });

  it('AUT-24-AC5: nombre vacío + vuelta http -> 400 VALIDATION_FAILED con los detalles en orden, sin filas; campo extra -> 400', async () => {
    const browser = await session();
    const before = await counts();
    const res = await post(browser, body({ name: '', redirectUri: 'http://x.example.com/cb' }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toMatchObject({
      type: 'validation_error', code: 'VALIDATION_FAILED',
      details: [{ field: 'name', code: 'REQUIRED' }, { field: 'redirectUri', code: 'HTTPS_REQUIRED' }],
    });
    const extra = await post(browser, body({ owner: 'otro' }));
    expect(extra.status).toBe(400);
    expect(((await extra.json()) as any).error.code).toBe('VALIDATION_FAILED');
    expect((await post(browser, body({ acceptsNewPeople: [] }))).status).toBe(400);
    expect(await counts()).toEqual(before);
  });

  // El ajv por defecto de Fastify coerciona (`"true"`, `1` -> true; `5` -> "5"; null -> ""): el compilador estricto no.
  it('AUT-24-AC5: tipos incorrectos (acceptsNewPeople "true"/1/["true"], name 5/null) -> 400 y sin filas', async () => {
    const browser = await session();
    const before = await counts();
    for (const patch of [{ acceptsNewPeople: 'true' }, { acceptsNewPeople: 1 }, { acceptsNewPeople: ['true'] }, { name: 5 }, { name: null }, { homeUrl: 5 }]) {
      const res = await post(browser, body(patch));
      expect(res.status, JSON.stringify(patch)).toBe(400);
      expect(((await res.json()) as any).error).toMatchObject({ type: 'validation_error', code: 'VALIDATION_FAILED' });
    }
    expect(await counts()).toEqual(before);
  });

  it('AUT-24-AC5: sin Origin -> 403 antes de todo, sin consumir frenos', async () => {
    const browser = await session();
    for (const headers of [{}, { origin: 'https://evil.example.com' }] as Record<string, string>[]) {
      const res = await post(browser, body(), headers);
      expect(res.status).toBe(403);
      expect(((await res.json()) as any).error.code).toBe('ACCESS_DENIED');
    }
    expect(await rows("SELECT 1 FROM login_throttle WHERE scope IN ('account_write', 'app_create')")).toHaveLength(0);
  });

  // Obligación de AUT-23: el orden completo de una mutación con `requireAccount`, en la ruta real.
  it('AUT-24-AC5: orden de errores: 403 Origin -> 401 sin sesión -> 403 acceso suspendido -> 429 account_write -> 400 body inválido', async () => {
    const { stack } = ctx;
    const browser = await session();
    const invalid = ['[1]', '"texto"', '{rota'];
    const scopes = () => rows("SELECT scope FROM login_throttle WHERE scope IN ('account_write', 'app_create') ORDER BY scope");

    // 1. Origin: gana aun sin sesión y con body inválido.
    for (const raw of invalid) expect((await post(new Browser(), raw, {}, true)).status).toBe(403);
    // 2. Sin sesión (con Origin): 401 y no 400.
    for (const raw of invalid) expect((await post(new Browser(), raw, undefined, true)).status).toBe(401);
    // 3. Acceso a la consola suspendido: 403 ACCESS_DENIED y no 400.
    const accessSql = `(SELECT application_id FROM oauth_clients WHERE client_id = $1)`;
    await stack.db.query(`UPDATE application_accesses SET status = 'suspended' WHERE application_id = ${accessSql}`, [ACCOUNT_CLIENT]);
    for (const raw of invalid) {
      const res = await post(browser, raw, undefined, true);
      expect(res.status).toBe(403);
      expect(((await res.json()) as any).error.code).toBe('ACCESS_DENIED');
    }
    await stack.db.query(`UPDATE application_accesses SET status = 'active' WHERE application_id = ${accessSql}`, [ACCOUNT_CLIENT]);
    expect(await scopes()).toEqual([]);

    // 4. Freno account_write agotado: 429 y no 400 (el body inválido ni se mira).
    const key = createHash('sha256').update(`user:${stack.userId}`).digest();
    await stack.db.query("INSERT INTO login_throttle (scope, key_hash, tat) VALUES ('account_write', $1, $2)", [key, new Date(Date.now() + 900_000)]);
    for (const raw of invalid) {
      const res = await post(browser, raw, undefined, true);
      expect(res.status).toBe(429);
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(((await res.json()) as any).error.code).toBe('RATE_LIMITED');
    }
    expect(await scopes()).toEqual([{ scope: 'account_write' }]);

    // 5. Con el freno libre, el body inválido es 400, y los dos frenos ya se gastaron.
    await stack.db.query("DELETE FROM login_throttle WHERE scope = 'account_write'");
    for (const raw of invalid) {
      const res = await post(browser, raw, undefined, true);
      expect(res.status).toBe(400);
      // JSON roto: lo corta el parser de Fastify (BAD_REQUEST); los otros, el schema (VALIDATION_FAILED).
      expect(((await res.json()) as any).error.code).toBe(raw === '{rota' ? 'BAD_REQUEST' : 'VALIDATION_FAILED');
    }
    expect(await scopes()).toEqual([{ scope: 'account_write' }, { scope: 'app_create' }]);
  });

  // ---------------------------------------------------------------- D2
  it('AUT-24-D2: un client_id repetido se reintenta con otro sufijo (SAVEPOINT) y a la 3.ª colisión da 500 sin filas', async () => {
    const { stack } = ctx;
    const browser = await session();
    // `brujula-test` ya existe (seed): colisiona en `oauth_clients_client_id_key`.
    forced.push('brujula-test', 'brujula-test', 'brujula-libre');
    const ok = await post(browser, body());
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as any).data.app.clientId).toBe('brujula-libre');
    expect(await rows('SELECT count(*)::int AS n FROM applications WHERE owner_user_id = $1', [stack.userId])).toEqual([{ n: 1 }]);
    expect(await rows('SELECT count(*)::int AS n FROM tenants WHERE name = $1', ['Brújula'])).toEqual([{ n: 1 }]);

    const before = await counts();
    forced.push('brujula-test', 'brujula-test', 'brujula-test');
    const fail = await post(browser, body({ name: 'Otra' }));
    expect(fail.status).toBe(500);
    expect(await counts()).toEqual(before);
  });

  // ---------------------------------------------------------------- AC7
  it('AUT-24-AC7: GET del detalle: AppDetail con issuer y people, sin ningún campo de secreto', async () => {
    const { stack } = ctx;
    const browser = await session();
    const created = (await (await post(browser, body())).json()) as any;
    const { clientId } = created.data.app;
    // Otra persona con el acceso suspendido: cuenta en el total y en los bloqueados.
    const other = await createUser(stack, { email: 'otra@example.com', password: PASSWORD });
    const [{ tenant_id: tenantId, id: appId }] = await rows('SELECT tenant_id, id FROM applications WHERE slug = $1', [clientId]);
    const m = (await rows('INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id', [tenantId, other]))[0].id;
    await stack.db.query("INSERT INTO application_accesses (tenant_id, membership_id, application_id, status) VALUES ($1, $2, $3, 'suspended')", [tenantId, m, appId]);

    const res = await get(browser, `${APPS}/${clientId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    const json = JSON.parse(text);
    expect(json.data.app).toEqual({
      clientId, name: 'Brújula', status: 'active', acceptsNewPeople: false, homeUrl: 'https://brujula.example.com/', redirectUri: REDIRECT,
      postLogoutRedirectUri: 'https://brujula.example.com/', issuer: stack.config.oidc.issuer, people: { total: 2, blocked: 1 },
    });
    expect(Object.keys(json.data)).toEqual(['app']);
    expect(text).not.toMatch(/secret|hash/i);
  });

  it('AUT-24-AC7: la app de otra persona y una inexistente dan el mismo 404; sin sesión 401; ../x y mayúsculas 400', async () => {
    const { stack } = ctx;
    const other = await createUser(stack, { email: 'ajena@example.com', password: PASSWORD });
    const ajena = await ownedApp(other);
    const browser = await session();
    const a = await get(browser, `${APPS}/${ajena.clientId}`);
    const b = await get(browser, `${APPS}/no-existe-abc123`);
    expect(a.status).toBe(404);
    expect(b.status).toBe(404);
    const strip = (j: any) => ({ ...j, error: { ...j.error, requestId: undefined } });
    expect(strip(await a.json())).toEqual(strip(await b.json()));
    expect(((await (await get(browser, `${APPS}/${ajena.clientId}`)).json()) as any).error).toMatchObject({ type: 'not_found', code: 'NOT_FOUND' });
    expect((await get(new Browser(), `${APPS}/${ajena.clientId}`)).status).toBe(401);
    for (const bad of ['..%2Fx', 'AB', 'a', 'x'.repeat(65), 'con_guion']) expect((await get(browser, `${APPS}/${bad}`)).status).toBe(400);
  });
});

describe('AUT-24 frenos del alta', () => {
  const { rows, session, post, counts } = useConsole({ APP_CREATE_LIMIT: '2' });

  // ---------------------------------------------------------------- AC6
  it('AUT-24-AC6: con APP_CREATE_LIMIT=2 el 3.º POST (aunque los anteriores fallaran por validación) da 429 con Retry-After', async () => {
    const browser = await session();
    const before = await counts();
    expect((await post(browser, body({ name: '' }))).status).toBe(400);
    expect((await post(browser, body({ name: '' }))).status).toBe(400);
    const third = await post(browser, body());
    expect(third.status).toBe(429);
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(((await third.json()) as any).error).toMatchObject({ type: 'rate_limit', code: 'RATE_LIMITED' });
    expect(await counts()).toEqual(before);
    expect(await rows("SELECT scope FROM login_throttle WHERE scope IN ('account_write', 'app_create') ORDER BY scope")).toEqual([
      { scope: 'account_write' }, { scope: 'app_create' },
    ]);
  });
});
