import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { accessDenialReason } from '../../src/access/denial-reason.ts';
import { findApplicationSignupInfo } from '../../src/access/authorize-client.ts';
import {
  authorizeUrl,
  Browser,
  CLIENT_ID,
  EMAIL,
  exchangeCode,
  PASSWORD,
  pkcePair,
  postLogin,
  REDIRECT_URI,
  runAuthorization,
  startInteraction,
  startStack,
  tokenRequest,
  type Stack,
} from './oidc-harness.ts';

// AUT-22 D3-D6: la app en pausa llega al Portal (L2), el motivo del bloqueo solo sale tras autenticar (L1).
describe('AUT-22 motivo de la denegación y app en pausa', () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    await stack.db.query("UPDATE users SET status = 'active'");
    await stack.db.query("UPDATE memberships SET status = 'active'");
    await stack.db.query(
      `INSERT INTO application_accesses (tenant_id, membership_id, application_id)
       SELECT m.tenant_id, m.id, $1 FROM memberships m WHERE m.user_id = $2 ON CONFLICT DO NOTHING`,
      [stack.applicationId, stack.userId],
    );
    await stack.db.query("UPDATE application_accesses SET status = 'active'");
    await stack.db.query("UPDATE applications SET status = 'active', self_signup = true");
    await stack.db.query("UPDATE tenants SET status = 'active'");
    await stack.db.query("UPDATE oauth_clients SET status = 'active'");
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
  });

  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  const getInteraction = async (browser: Browser, uid: string) => {
    const res = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`);
    return { status: res.status, body: (await res.json()) as any };
  };
  const setPaused = () => stack.db.query("UPDATE applications SET status = 'paused'");
  const block = () => stack.db.query("UPDATE application_accesses SET status = 'suspended'");

  describe('D4 accessDenialReason', () => {
    it('AUT-22-AC4: null con acceso activo, con client desconocido y con id malformado', async () => {
      expect(await accessDenialReason(stack.db, stack.userId, CLIENT_ID)).toBeNull();
      expect(await accessDenialReason(stack.db, stack.userId, 'no-existe')).toBeNull();
      expect(await accessDenialReason(stack.db, 'no-es-uuid', CLIENT_ID)).toBeNull();
    });

    it("AUT-22-AC4: 'blocked' con el acceso suspendido y la Membership activa; null con la Membership suspendida", async () => {
      await block();
      expect(await accessDenialReason(stack.db, stack.userId, CLIENT_ID)).toBe('blocked');
      await stack.db.query("UPDATE memberships SET status = 'suspended'");
      expect(await accessDenialReason(stack.db, stack.userId, CLIENT_ID)).toBeNull();
    });

    it("AUT-22-AC4: 'paused' gana sobre 'blocked'; con tenant o client no activos no hay motivo", async () => {
      await block();
      await setPaused();
      expect(await accessDenialReason(stack.db, stack.userId, CLIENT_ID)).toBe('paused');
      await stack.db.query("UPDATE tenants SET status = 'suspended'");
      expect(await accessDenialReason(stack.db, stack.userId, CLIENT_ID)).toBeNull();
      await stack.db.query("UPDATE tenants SET status = 'active'");
      await stack.db.query("UPDATE oauth_clients SET status = 'suspended'");
      expect(await accessDenialReason(stack.db, stack.userId, CLIENT_ID)).toBeNull();
    });

    it('AUT-22-AC4: una app suspendida (no en pausa) con acceso bloqueado no da motivo de pausa', async () => {
      await stack.db.query("UPDATE applications SET status = 'suspended'");
      expect(await accessDenialReason(stack.db, stack.userId, CLIENT_ID)).not.toBe('paused');
    });
  });

  describe('AC2 login con la app en pausa', () => {
    it('AUT-22-AC2: /oidc/auth redirige a /login/<uid>, el GET da appPaused y signupAllowed false, el POST da reason paused', async () => {
      await setPaused();
      const browser = new Browser();
      const uid = await startInteraction(stack, browser); // lanza si no hubo redirect a /login
      const got = await getInteraction(browser, uid);
      expect(got.status).toBe(200);
      expect(got.body.data).toMatchObject({ interactionId: uid, appPaused: true, signupAllowed: false });

      const res = await postLogin(stack, browser, uid, EMAIL, PASSWORD);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: { access: 'denied', reason: 'paused' } });
      expect(JSON.stringify(res.body)).not.toContain('continuation');
      expect(res.headers.get('set-cookie')).toBeNull();
    });

    it('AUT-22-AC2: con credenciales malas, el 401 de siempre sin reason', async () => {
      await setPaused();
      const browser = new Browser();
      const uid = await startInteraction(stack, browser);
      const res = await postLogin(stack, browser, uid, EMAIL, 'password-incorrecto-largo');
      expect(res.status).toBe(401);
      expect(res.body.error).toMatchObject({ code: 'INVALID_CREDENTIALS' });
      expect(JSON.stringify(res.body)).not.toContain('reason');
      expect(JSON.stringify(res.body)).not.toContain('paused');
    });

    it('AUT-22-AC2: con la app active, appPaused es false', async () => {
      const browser = new Browser();
      const uid = await startInteraction(stack, browser);
      expect((await getInteraction(browser, uid)).body.data.appPaused).toBe(false);
    });

    it('AUT-22-D6: appPaused solo es true con client y tenant activos', async () => {
      await setPaused();
      expect((await findApplicationSignupInfo(stack.db, CLIENT_ID))?.appPaused).toBe(true);
      await stack.db.query("UPDATE tenants SET status = 'suspended'");
      expect((await findApplicationSignupInfo(stack.db, CLIENT_ID))?.appPaused).toBe(false);
      await stack.db.query("UPDATE tenants SET status = 'active'");
      await stack.db.query("UPDATE oauth_clients SET status = 'suspended'");
      expect((await findApplicationSignupInfo(stack.db, CLIENT_ID))?.appPaused).toBe(false);
    });
  });

  describe('AC3 la pausa corta canje y refresh', () => {
    it('AUT-22-AC3: con la app en pausa el canje del code y el refresh dan invalid_grant', async () => {
      const first = await runAuthorization(stack, new Browser());
      const tokens = await exchangeCode(stack, first.code!, first.verifier);
      expect(tokens.status).toBe(200);
      const second = await runAuthorization(stack, new Browser());
      expect(second.code).toBeTruthy();

      await setPaused();
      const exchange = await exchangeCode(stack, second.code!, second.verifier);
      expect(exchange.status).toBe(400);
      expect(exchange.json.error).toBe('invalid_grant');
      const refresh = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: tokens.json.refresh_token });
      expect(refresh.status).toBe(400);
      expect(refresh.json.error).toBe('invalid_grant');
    });

    it('AUT-22-AC3: con la app suspended el ClientStore no la devuelve: /oidc/auth da el error de la librería', async () => {
      await stack.db.query("UPDATE applications SET status = 'suspended'");
      const url = authorizeUrl(stack.issuer, { redirectUri: REDIRECT_URI, challenge: pkcePair().challenge, resource: null });
      const res = await new Browser().request(url);
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    });
  });

  describe('AC4 bloqueada en la app', () => {
    it('AUT-22-AC4: acceso suspendido -> reason blocked, sin filas nuevas ni self_granted; el acceso sigue suspended', async () => {
      await block();
      const browser = new Browser();
      const uid = await startInteraction(stack, browser);
      const before = await rows('SELECT (SELECT count(*) FROM memberships) AS m, (SELECT count(*) FROM application_accesses) AS a');
      const res = await postLogin(stack, browser, uid, EMAIL, PASSWORD);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: { access: 'denied', reason: 'blocked' } });
      expect(await rows('SELECT (SELECT count(*) FROM memberships) AS m, (SELECT count(*) FROM application_accesses) AS a')).toEqual(before);
      expect(await rows("SELECT 1 FROM audit_events WHERE action = 'auth.access.self_granted'")).toHaveLength(0);
      expect(await rows('SELECT status FROM application_accesses')).toEqual([{ status: 'suspended' }]);
    });

    it('AUT-22-AC4: Membership suspendida en vez del acceso -> denied sin reason', async () => {
      const browser = new Browser();
      const uid = await startInteraction(stack, browser);
      await stack.db.query("UPDATE memberships SET status = 'suspended'");
      const res = await postLogin(stack, browser, uid, EMAIL, PASSWORD);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: { access: 'denied' } });
    });

    it('AUT-22-AC4: app en pausa y acceso bloqueado -> reason paused', async () => {
      await setPaused();
      await block();
      const browser = new Browser();
      const uid = await startInteraction(stack, browser);
      const res = await postLogin(stack, browser, uid, EMAIL, PASSWORD);
      expect(res.body).toEqual({ data: { access: 'denied', reason: 'paused' } });
    });

    it('AUT-22-AC4: el motivo no sale antes de autenticar (password mala con acceso bloqueado -> 401 sin reason)', async () => {
      await block();
      const browser = new Browser();
      const uid = await startInteraction(stack, browser);
      const res = await postLogin(stack, browser, uid, EMAIL, 'password-incorrecto-largo');
      expect(res.status).toBe(401);
      expect(JSON.stringify(res.body)).not.toContain('blocked');
    });
  });
});
