import http from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createOidc } from '../../src/oidc/index.ts';
import {
  authorizeUrl,
  Browser,
  EMAIL,
  PASSWORD,
  pkcePair,
  postLogin,
  REDIRECT_URI,
  startStack,
  type Stack,
} from './oidc-harness.ts';

describe('OIDC prompt=create, ttl.Interaction 1800 y GET mode (AUT-14)', () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
    await stack.db.query("UPDATE applications SET self_signup = true, status = 'active'");
    await stack.db.query("UPDATE tenants SET status = 'active'");
    stack.mailer.clear();
  });

  afterAll(async () => {
    await stack?.close();
  });

  it('AUT-14-AC4: prompt=create redirige a /registro/<uid> y GET da mode:"signup"; sin prompt da /login/<uid> y mode:"login"', async () => {
    const browserSignup = new Browser();
    const urlCreate = authorizeUrl(stack.issuer, {
      redirectUri: REDIRECT_URI,
      challenge: pkcePair().challenge,
      resource: null,
      prompt: 'create',
    });
    const resCreate = await browserSignup.follow(urlCreate);
    expect(resCreate.res?.status).toBe(303);
    const targetCreate = new URL(resCreate.res!.headers.get('location')!, urlCreate);
    expect(targetCreate.pathname).toMatch(/^\/registro\/[\w-]+$/);
    const createUid = targetCreate.pathname.split('/').pop()!;

    const getCreate = await browserSignup.request(`${stack.baseUrl}/v1/portal/interactions/${createUid}`);
    expect(getCreate.status).toBe(200);
    expect(await getCreate.json()).toEqual({
      data: { interactionId: createUid, clientName: 'Brújula', mode: 'signup', signupAllowed: true, homeUrl: 'http://localhost:5173/', sessionExpired: false, appPaused: false },
    });

    const browserLogin = new Browser();
    const urlLogin = authorizeUrl(stack.issuer, {
      redirectUri: REDIRECT_URI,
      challenge: pkcePair().challenge,
      resource: null,
    });
    const resLogin = await browserLogin.follow(urlLogin);
    expect(resLogin.res?.status).toBe(303);
    const targetLogin = new URL(resLogin.res!.headers.get('location')!, urlLogin);
    expect(targetLogin.pathname).toMatch(/^\/login\/[\w-]+$/);
    const loginUid = targetLogin.pathname.split('/').pop()!;

    const getLogin = await browserLogin.request(`${stack.baseUrl}/v1/portal/interactions/${loginUid}`);
    expect(getLogin.status).toBe(200);
    expect(await getLogin.json()).toEqual({
      data: { interactionId: loginUid, clientName: 'Brújula', mode: 'login', signupAllowed: true, homeUrl: 'http://localhost:5173/', sessionExpired: false, appPaused: false },
    });
  });

  it('AUT-14-AC4: prompt=create none da error=invalid_request sin interacción y discovery publica prompt_values_supported', async () => {
    const browser = new Browser();
    const url = authorizeUrl(stack.issuer, {
      redirectUri: REDIRECT_URI,
      challenge: pkcePair().challenge,
      resource: null,
      prompt: 'create none',
    });
    const out = await browser.follow(url);
    expect(out.callback).toBeDefined();
    expect(`${out.callback!.origin}${out.callback!.pathname}`).toBe(REDIRECT_URI);
    expect(out.callback!.searchParams.get('error')).toBe('invalid_request');

    const { rows } = await stack.db.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM oidc_payloads WHERE kind = 'Interaction'",
    );
    expect(Number(rows[0]?.count)).toBe(0);

    const discRes = await fetch(`${stack.issuer}/.well-known/openid-configuration`);
    expect(discRes.status).toBe(200);
    const disc = (await discRes.json()) as { prompt_values_supported?: string[] };
    expect(disc.prompt_values_supported).toEqual(['none', 'login', 'create']);
  });

  it('AUT-14-AC5: interacción create resuelta con POST /v1/portal/sessions llega al redirect_uri con code sin volver a /registro', async () => {
    const browser = new Browser();
    const state = 'state-create-session';
    const url = authorizeUrl(stack.issuer, {
      redirectUri: REDIRECT_URI,
      challenge: pkcePair().challenge,
      resource: null,
      state,
      prompt: 'create',
    });
    const first = await browser.follow(url);
    expect(first.res?.status).toBe(303);
    const target = new URL(first.res!.headers.get('location')!, url);
    expect(target.pathname).toMatch(/^\/registro\/[\w-]+$/);
    const interactionId = target.pathname.split('/').pop()!;

    const login = await postLogin(stack, browser, interactionId, EMAIL, PASSWORD);
    expect(login.status).toBe(200);
    const continuation = login.body?.data?.continuation as string;
    expect(continuation).toMatch(/^\/oidc\/auth\/[\w-]+$/);

    const done = await browser.follow(`${stack.baseUrl}${continuation}`);
    expect(done.callback).toBeDefined();
    expect(`${done.callback!.origin}${done.callback!.pathname}`).toBe(REDIRECT_URI);
    expect(done.callback!.searchParams.get('state')).toBe(state);
    expect(done.callback!.searchParams.get('code')).toBeTruthy();
  });

  it('AUT-14-AC5: interacción create resuelta llamando finishLogin directo llega al redirect_uri con code sin loop', async () => {
    let oidc!: ReturnType<typeof createOidc>;
    const server = http.createServer(async (req, res) => {
      try {
        if (req.url === '/v1/portal/test-finish' && req.method === 'POST') {
          const continuation = await oidc.finishLogin(req, res, stack.userId);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ continuation }));
          return;
        }
        if (req.url?.startsWith('/oidc')) {
          (req as { originalUrl?: string }).originalUrl = req.url;
          req.url = req.url.slice('/oidc'.length) || '/';
          oidc.callback()(req, res);
          return;
        }
        res.writeHead(404);
        res.end();
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const issuer = `${baseUrl}/oidc`;
    oidc = createOidc({
      config: { ...stack.config, oidc: { ...stack.config.oidc, issuer } },
      db: stack.db,
      log: { warn: () => undefined, error: () => undefined },
    });

    try {
      const browser = new Browser();
      const state = 'state-create-direct';
      const url = authorizeUrl(issuer, {
        redirectUri: REDIRECT_URI,
        challenge: pkcePair().challenge,
        resource: null,
        state,
        prompt: 'create',
      });
      const first = await browser.follow(url);
      expect(first.res?.status).toBe(303);
      const target = new URL(first.res!.headers.get('location')!, url);
      expect(target.pathname).toMatch(/^\/registro\/[\w-]+$/);

      const finishRes = await browser.request(`${baseUrl}/v1/portal/test-finish`, { method: 'POST' });
      expect(finishRes.status).toBe(200);
      const { continuation } = (await finishRes.json()) as { continuation: string };
      expect(continuation).toMatch(/^\/oidc\/auth\/[\w-]+$/);

      const done = await browser.follow(`${baseUrl}${continuation}`);
      expect(done.callback).toBeDefined();
      expect(`${done.callback!.origin}${done.callback!.pathname}`).toBe(REDIRECT_URI);
      expect(done.callback!.searchParams.get('state')).toBe(state);
      expect(done.callback!.searchParams.get('code')).toBeTruthy();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('AUT-14-AC5: signupAllowed refleja self_signup y estado active de application y tenant', async () => {
    const browser = new Browser();
    const url = authorizeUrl(stack.issuer, {
      redirectUri: REDIRECT_URI,
      challenge: pkcePair().challenge,
      resource: null,
      prompt: 'create',
    });
    const first = await browser.follow(url);
    const uid = new URL(first.res!.headers.get('location')!, url).pathname.split('/').pop()!;

    const ok = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`);
    expect(await ok.json()).toMatchObject({ data: { signupAllowed: true } });

    await stack.db.query('UPDATE applications SET self_signup = false WHERE id = $1', [stack.applicationId]);
    const closed = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`);
    expect(await closed.json()).toMatchObject({ data: { signupAllowed: false } });

    await stack.db.query("UPDATE applications SET self_signup = true, status = 'suspended' WHERE id = $1", [
      stack.applicationId,
    ]);
    const appSuspended = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`);
    expect(await appSuspended.json()).toMatchObject({ data: { signupAllowed: false } });

    await stack.db.query("UPDATE applications SET status = 'active' WHERE id = $1", [stack.applicationId]);
    await stack.db.query("UPDATE tenants SET status = 'suspended'");
    const tenantSuspended = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`);
    expect(await tenantSuspended.json()).toMatchObject({ data: { signupAllowed: false } });
  });

  it('AUT-14-AC5: una interacción creada hace 1700 s sigue viva (ttl.Interaction 1800)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    vi.setSystemTime(t0);

    const browser = new Browser();
    const url = authorizeUrl(stack.issuer, {
      redirectUri: REDIRECT_URI,
      challenge: pkcePair().challenge,
      resource: null,
      prompt: 'create',
    });
    const first = await browser.follow(url);
    const uid = new URL(first.res!.headers.get('location')!, url).pathname.split('/').pop()!;

    vi.setSystemTime(t0 + 1700 * 1000);
    const stillAlive = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`);
    expect(stillAlive.status).toBe(200);
    expect(await stillAlive.json()).toMatchObject({ data: { interactionId: uid } });

    vi.setSystemTime(t0 + 1801 * 1000);
    const expired = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`);
    expect(expired.status).toBe(404);
  });
});
