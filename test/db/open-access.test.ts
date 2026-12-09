import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  Browser,
  authorizeUrl,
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
  TENANT_ID,
  type Stack,
} from './oidc-harness.ts';

// AUT-21: en una app abierta (`self_signup = true`) toda cuenta Nexo activa entra sin aprobación.
describe('AUT-21 acceso abierto: login con contraseña y SSO', () => {
  let stack: Stack;
  const OTRA = 'otra-test';
  let seq = 0;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    await stack.db.query("UPDATE applications SET self_signup = true, status = 'active'");
    await stack.db.query("UPDATE tenants SET status = 'active'");
    await stack.db.query("UPDATE oauth_clients SET status = 'active'");
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
  });

  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  const newUser = async (options: { status?: 'active' | 'suspended' } = {}) => {
    const email = `u${++seq}@example.com`;
    return { email, id: await createUser(stack, { email, password: PASSWORD, ...options }) };
  };
  const links = async (userId: string, applicationId = stack.applicationId) => ({
    memberships: (await rows('SELECT status FROM memberships WHERE user_id = $1', [userId])).map((r) => r.status),
    accesses: (await rows(
      `SELECT aa.status FROM application_accesses aa JOIN memberships m ON m.id = aa.membership_id
        WHERE m.user_id = $1 AND aa.application_id = $2`, [userId, applicationId])).map((r) => r.status),
  });
  const events = (action: string) => rows(
    'SELECT * FROM audit_events WHERE action = $1 ORDER BY occurred_at, id', [action]);
  const login = async (email: string, password = PASSWORD, headers: Record<string, string> = {}) => {
    const browser = new Browser();
    const uid = await startInteraction(stack, browser);
    return { browser, uid, res: await postLogin(stack, browser, uid, email, password, headers) };
  };
  // Segunda app del mismo tenant con su client (misma redirect URI que Brújula).
  const addOtherApp = async (selfSignup: boolean, firstParty: boolean): Promise<string> => {
    const app = (await rows(
      `INSERT INTO applications (tenant_id, slug, name, self_signup, first_party) VALUES ($1, 'otra', 'Otra', $2, $3) RETURNING id`,
      [TENANT_ID, selfSignup, firstParty]))[0].id as string;
    const client = (await rows(
      "INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash) VALUES ($1, $2, 'confidential', $3) RETURNING id",
      [app, OTRA, Buffer.alloc(32)]))[0].id as string;
    await stack.db.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [client, REDIRECT_URI]);
    return app;
  };
  const dropOtherApp = async () => {
    await stack.db.query("DELETE FROM application_accesses WHERE application_id IN (SELECT id FROM applications WHERE slug = 'otra')");
    await stack.db.query("DELETE FROM oauth_clients WHERE client_id = $1", [OTRA]);
    await stack.db.query("DELETE FROM applications WHERE slug = 'otra'");
  };
  const closeBrujula = () => stack.db.query('UPDATE applications SET self_signup = false WHERE id = $1', [stack.applicationId]);

  describe('login con contraseña', () => {
    it('AUT-21-AC1/AC11: usuario de otro tenant entra a Brújula abierta; audita self_granted ANTES de login.succeeded', async () => {
      const { id, email } = await newUser();
      const other = (await rows("INSERT INTO tenants (name) VALUES ('Otro') RETURNING id"))[0].id;
      await stack.db.query('INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2)', [other, id]);

      const { res } = await login(email, PASSWORD, { 'x-forwarded-for': '203.0.113.9' });
      expect(res.status).toBe(200);
      expect(res.body.data.access).toBe('granted');
      expect(res.body.data.continuation).toMatch(/^\/oidc\/auth\/[\w-]+$/);
      // Una Membership del otro tenant (intacta) y la nueva de Brújula.
      expect(await links(id)).toEqual({ memberships: ['active', 'active'], accesses: ['active'] });

      const granted = await events('auth.access.self_granted');
      expect(granted).toHaveLength(1);
      expect(granted[0]).toMatchObject({ actor_user_id: id, tenant_id: TENANT_ID });
      expect(granted[0].request_id).toBeTruthy();
      expect(granted[0].ip).toBe('203.0.113.9');
      expect(granted[0].metadata).toEqual({ emailHash: null, clientId: CLIENT_ID, via: 'password' });
      const ordered = await rows(
        `SELECT action, metadata->>'access' AS access FROM audit_events
          WHERE actor_user_id = $1 ORDER BY xmin::text::bigint`, [id]);
      expect(ordered.map((r) => r.action)).toEqual(['auth.access.self_granted', 'auth.login.succeeded']);
      expect(ordered[1].access).toBe('granted');
    });

    it('AUT-21-AC2: con Membership y sin ApplicationAccess suma solo el acceso, sin duplicar la Membership', async () => {
      const { id, email } = await newUser();
      await stack.db.query('INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2)', [TENANT_ID, id]);
      const { res, browser } = await login(email);
      expect(res.body.data.access).toBe('granted');
      const end = await browser.follow(stack.baseUrl + res.body.data.continuation);
      expect(end.callback?.searchParams.get('code'), 'la continuación termina en code').toBeTruthy();
      expect(await links(id)).toEqual({ memberships: ['active'], accesses: ['active'] });
      expect(await events('auth.access.self_granted')).toHaveLength(1);
    });

    it('AUT-21-AC3: app cerrada -> denied, sin filas ni evento', async () => {
      await closeBrujula();
      const { id, email } = await newUser();
      const { res } = await login(email);
      expect(res.body).toEqual({ data: { access: 'denied' } });
      expect(await links(id)).toEqual({ memberships: [], accesses: [] });
      expect(await events('auth.access.self_granted')).toHaveLength(0);
    });

    it('AUT-21-AC4: Membership o ApplicationAccess suspendidos no se reactivan; denied y sin evento', async () => {
      for (const table of ['memberships', 'application_accesses']) {
        const { id, email } = await newUser();
        await stack.db.query('INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2)', [TENANT_ID, id]);
        if (table === 'application_accesses') {
          await stack.db.query(
            `INSERT INTO application_accesses (tenant_id, membership_id, application_id, status)
             SELECT tenant_id, id, $1, 'suspended' FROM memberships WHERE user_id = $2`, [stack.applicationId, id]);
        } else {
          await stack.db.query("UPDATE memberships SET status = 'suspended' WHERE user_id = $1", [id]);
        }
        const { res } = await login(email);
        // AUT-22 D5: solo el acceso suspendido (con la Membership activa) suma el motivo `blocked`.
        expect(res.body, table).toEqual({ data: { access: 'denied', ...(table === 'application_accesses' ? { reason: 'blocked' } : {}) } });
        const state = await links(id);
        expect(table === 'memberships' ? state.memberships : state.accesses, table).toEqual(['suspended']);
        if (table === 'memberships') expect(state.accesses).toEqual([]);
        expect(await events('auth.access.self_granted')).toHaveLength(0);
      }
    });

    it.each([
      ['tenant', "UPDATE tenants SET status = 'suspended'"],
      ['application', "UPDATE applications SET status = 'suspended'"],
      ['client', "UPDATE oauth_clients SET status = 'suspended'"],
    ])('AUT-21-AC5: %s no activo -> sin filas ni evento (la app apagada no suma acceso)', async (_n, sql) => {
      const { id, email } = await newUser();
      const browser = new Browser();
      const uid = await startInteraction(stack, browser);
      await stack.db.query(sql);
      // Con tenant/app/client apagados la interacción puede no resolverse: lo que importa es que no hay altas.
      await postLogin(stack, browser, uid, email, PASSWORD).catch(() => undefined);
      expect(await links(id)).toEqual({ memberships: [], accesses: [] });
      expect(await events('auth.access.self_granted')).toHaveLength(0);
    });

    it('AUT-21-AC7: con acceso previo, el login no audita self_granted', async () => {
      const flow = await runAuthorization(stack, new Browser());
      expect(flow.code).toBeTruthy();
      expect(await events('auth.access.self_granted')).toHaveLength(0);
    });

    it('AUT-21-AC8: dos logins simultáneos del mismo usuario -> los dos granted, una Membership, un acceso, un evento', async () => {
      const { id, email } = await newUser();
      const results = await Promise.all([login(email), login(email)]);
      expect(results.map((r) => r.res.body.data?.access)).toEqual(['granted', 'granted']);
      expect(await links(id)).toEqual({ memberships: ['active'], accesses: ['active'] });
      expect(await events('auth.access.self_granted')).toHaveLength(1);
    });

    it('AUT-21-AC9: contraseña incorrecta en app abierta sin acceso -> 401 y cero filas / eventos self_granted', async () => {
      const { id, email } = await newUser();
      const { res } = await login(email, 'password-incorrecto-largo');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(await links(id)).toEqual({ memberships: [], accesses: [] });
      expect(await events('auth.access.self_granted')).toHaveLength(0);
    });

    it('AUT-21-AC9: usuario suspendido no entra ni se le suma nada', async () => {
      const { id, email } = await newUser({ status: 'suspended' });
      const { res } = await login(email);
      expect(res.status).toBe(401);
      expect(await links(id)).toEqual({ memberships: [], accesses: [] });
    });
  });

  describe('SSO', () => {
    // Sesión central creada por un login en Brújula (app A); el usuario del seed no tiene acceso a "otra".
    const centralSession = async () => {
      const browser = new Browser();
      expect((await runAuthorization(stack, browser)).code).toBeTruthy();
      expect(await rows('SELECT 1 FROM sso_sessions WHERE revoked_at IS NULL')).toHaveLength(1);
      return browser;
    };
    // /oidc/auth a "otra" SIN completar el login: devuelve el callback (code o error) o el 303 a /login/<uid>.
    const sso = async (browser: Browser, p: { prompt?: string } = {}) => {
      const url = authorizeUrl(stack.issuer, {
        clientId: OTRA, redirectUri: REDIRECT_URI, challenge: pkcePair().challenge, resource: null, ...p });
      const first = await browser.follow(url);
      const login = first.res?.headers.get('location');
      return {
        code: first.callback?.searchParams.get('code') ?? undefined,
        error: first.callback?.searchParams.get('error') ?? undefined,
        interactionUrl: !first.callback && login && /\/login\//.test(login) ? login : undefined,
        status: first.res?.status,
        hops: first.hops,
      };
    };
    afterEach(dropOtherApp);

    it('AUT-21-AC6/AC11: sesión central válida + app abierta -> code sin pasar por el login; via sso, request_id, ip=último XFF, emailHash null', async () => {
      const otra = await addOtherApp(true, true);
      const browser = await centralSession();
      browser.defaultHeaders = { 'x-forwarded-for': '198.51.100.1, 203.0.113.7' };
      const flow = await sso(browser);
      expect(flow.code).toBeTruthy();
      expect((await links(stack.userId, otra)).accesses).toEqual(['active']);
      const granted = await events('auth.access.self_granted');
      expect(granted).toHaveLength(1);
      expect(granted[0].request_id).toBeTruthy();
      expect(granted[0].ip).toBe('203.0.113.7');
      expect(granted[0].metadata).toEqual({ emailHash: null, clientId: OTRA, via: 'sso' });
      expect(granted[0].actor_user_id).toBe(stack.userId);
    });

    it.each([
      ['revocada', "UPDATE sso_sessions SET revoked_at = now(), revoke_reason = 'logout'"],
      ['vencida por inactividad', "UPDATE sso_sessions SET last_seen_at = now() - interval '1 day'"],
    ])('AUT-21-AC6: sesión central %s -> pide login y no crea filas', async (_n, sql) => {
      const otra = await addOtherApp(true, true);
      const browser = await centralSession();
      await stack.db.query(sql);
      const flow = await sso(browser);
      expect(flow.code).toBeUndefined();
      expect(flow.interactionUrl).toMatch(/\/login\/[\w-]+$/);
      expect(await links(stack.userId, otra)).toEqual({ memberships: ['active'], accesses: [] });
      expect(await events('auth.access.self_granted')).toHaveLength(0);
    });

    it('AUT-21-AC6: prompt=login con sesión válida a app abierta -> pide login sin alta silenciosa; el alta llega con via password', async () => {
      const otra = await addOtherApp(true, true);
      const browser = await centralSession();
      const flow = await sso(browser, { prompt: 'login' });
      expect(flow.code).toBeUndefined();
      expect(flow.interactionUrl).toMatch(/\/login\/[\w-]+$/);
      expect(await links(stack.userId, otra)).toEqual({ memberships: ['active'], accesses: [] });
      expect(await events('auth.access.self_granted')).toHaveLength(0);

      const uid = flow.interactionUrl!.split('/').pop()!;
      const res = await postLogin(stack, browser, uid, EMAIL, PASSWORD);
      expect(res.body.data.access).toBe('granted');
      expect((await events('auth.access.self_granted')).map((e) => e.metadata.via)).toEqual(['password']);
    });

    it('AUT-21-AC6b: prompt=none con sesión válida y app abierta -> code y via sso', async () => {
      await addOtherApp(true, true);
      const browser = await centralSession();
      const flow = await sso(browser, { prompt: 'none' });
      expect(flow.code).toBeTruthy();
      expect((await events('auth.access.self_granted')).map((e) => e.metadata.via)).toEqual(['sso']);
    });

    it('AUT-21-AC6b: prompt=none a app cerrada o con sesión vencida -> login_required, sin filas ni evento', async () => {
      const otra = await addOtherApp(false, true);
      const browser = await centralSession();
      const closed = await sso(browser, { prompt: 'none' });
      expect(closed.error).toBe('login_required');
      await stack.db.query('UPDATE applications SET self_signup = true WHERE id = $1', [otra]);
      await stack.db.query("UPDATE sso_sessions SET revoked_at = now(), revoke_reason = 'logout'");
      const expired = await sso(browser, { prompt: 'none' });
      expect(expired.error).toBe('login_required');
      expect((await links(stack.userId, otra)).accesses).toEqual([]);
      expect(await events('auth.access.self_granted')).toHaveLength(0);
    });

    it('AUT-28-AC1: app de terceros (first_party=false), primera vez, SSO -> pide login; con prompt=none, login_required; sin filas ni self_granted', async () => {
      const otra = await addOtherApp(true, false);
      const browser = await centralSession();
      const flow = await sso(browser);
      expect(flow.code).toBeUndefined();
      expect(flow.interactionUrl).toMatch(/\/login\/[\w-]+$/);
      const none = await sso(browser, { prompt: 'none' });
      expect(none.error).toBe('login_required');
      expect(none.code).toBeUndefined();
      expect(await links(stack.userId, otra)).toEqual({ memberships: ['active'], accesses: [] });
      expect(await events('auth.access.self_granted')).toHaveLength(0);
    });

    it('AUT-28-AC2: la primera vez se entra con la contraseña (via password) y la segunda el SSO es directo', async () => {
      const otra = await addOtherApp(true, false);
      const browser = await centralSession();
      const flow = await sso(browser);
      expect(flow.interactionUrl).toMatch(/\/login\/[\w-]+$/);
      const res = await postLogin(stack, browser, flow.interactionUrl!.split('/').pop()!, EMAIL, PASSWORD);
      expect(res.body.data.access).toBe('granted');
      expect((await links(stack.userId, otra)).accesses).toEqual(['active']);
      expect((await events('auth.access.self_granted')).map((e) => e.metadata.via)).toEqual(['password']);
      const second = await sso(browser);
      expect(second.code).toBeTruthy();
      expect(second.interactionUrl).toBeUndefined();
      expect((await events('auth.access.self_granted'))).toHaveLength(1);
    });

    it('AUT-28-AC3: las apps de NEXO (first_party=true: Brújula del seed y otra marcada) siguen con alta silenciosa por SSO', async () => {
      expect(await rows('SELECT first_party FROM applications WHERE id = $1', [stack.applicationId])).toEqual([{ first_party: true }]);
      const otra = await addOtherApp(true, true);
      expect(await rows('SELECT first_party FROM applications WHERE id = $1', [otra])).toEqual([{ first_party: true }]);
      const browser = await centralSession();
      const flow = await sso(browser);
      expect(flow.code).toBeTruthy();
      expect((await links(stack.userId, otra)).accesses).toEqual(['active']);
      expect((await events('auth.access.self_granted')).map((e) => e.metadata.via)).toEqual(['sso']);
    });

    it('AUT-21-AC10: SSO a app cerrada con sesión válida -> pide login; sin filas ni evento', async () => {
      const otra = await addOtherApp(false, true);
      const browser = await centralSession();
      const flow = await sso(browser);
      expect(flow.code).toBeUndefined();
      expect(flow.interactionUrl).toMatch(/\/login\/[\w-]+$/);
      expect(await links(stack.userId, otra)).toEqual({ memberships: ['active'], accesses: [] });
      expect(await events('auth.access.self_granted')).toHaveLength(0);
    });

    it('AUT-21-AC4: SSO con acceso suspendido en app abierta no lo reactiva', async () => {
      const otra = await addOtherApp(true, true);
      await stack.db.query(
        `INSERT INTO application_accesses (tenant_id, membership_id, application_id, status)
         SELECT tenant_id, id, $1, 'suspended' FROM memberships WHERE user_id = $2`, [otra, stack.userId]);
      const browser = await centralSession();
      const flow = await sso(browser);
      expect(flow.code).toBeUndefined();
      expect((await links(stack.userId, otra)).accesses).toEqual(['suspended']);
      expect(await events('auth.access.self_granted')).toHaveLength(0);
    });

    it('AUT-21-AC6: el usuario suspendido con sesión central no se da de alta por SSO', async () => {
      const otra = await addOtherApp(true, true);
      const browser = await centralSession();
      await stack.db.query("UPDATE users SET status = 'suspended' WHERE id = $1", [stack.userId]);
      try {
        const flow = await sso(browser);
        expect(flow.code).toBeUndefined();
      } finally {
        await stack.db.query("UPDATE users SET status = 'active' WHERE id = $1", [stack.userId]);
      }
      expect((await links(stack.userId, otra)).accesses).toEqual([]);
    });
  });

  it('AUT-21-AC12: ya tiene acceso (seed) y EMAIL entra normal', async () => {
    const { res } = await login(EMAIL);
    expect(res.body.data.access).toBe('granted');
    expect(await events('auth.access.self_granted')).toHaveLength(0);
  });
});
