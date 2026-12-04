import * as jose from 'jose';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { reactivateUser, suspendUser } from '../../src/identity/user-status.ts';
import {
  authorizeUrl,
  Browser,
  CLIENT_ID,
  createUser,
  EMAIL,
  exchangeCode,
  pkcePair,
  PASSWORD,
  postLogin,
  REDIRECT_URI,
  runAuthorization,
  startInteraction,
  startStack,
  tokenRequest,
  type Stack,
} from './oidc-harness.ts';

const hooks: { beforeTokenSign?: () => Promise<void> | void; afterConsume?: (kind: string) => Promise<void> | void } = {};
const epoch = () => Math.floor(Date.now() / 1000);

describe('AUT-18 suspender / reactivar usuario', () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack({
      hooks: { beforeTokenSign: () => hooks.beforeTokenSign?.(), afterConsume: (kind) => hooks.afterConsume?.(kind) },
    });
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    hooks.beforeTokenSign = undefined;
    hooks.afterConsume = undefined;
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
    await stack.db.query("UPDATE users SET status = 'active', disabled_at = NULL WHERE id = $1", [stack.userId]);
  });

  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  const count = async (sql: string, params: unknown[] = []) => Number((await rows(sql, params))[0].n);
  const suspend = (userId = stack.userId) => suspendUser(stack.db, { userId, now: new Date(), requestId: 'req_test' });
  const reactivate = (userId = stack.userId) => reactivateUser(stack.db, { userId, now: new Date(), requestId: 'req_test' });
  const refresh = (rt: string) => tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: rt });

  const loggedIn = async (opts: { email?: string; password?: string; browser?: Browser } = {}) => {
    const browser = opts.browser ?? new Browser();
    const flow = await runAuthorization(stack, browser, { email: opts.email ?? EMAIL, password: opts.password ?? PASSWORD });
    const res = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(res.status).toBe(200);
    return { browser, tokens: res.json as Record<string, any> };
  };
  // authorize con la cookie vieja: devuelve a dónde manda (sin loguear).
  const authorizeLocation = async (browser: Browser) => {
    const url = authorizeUrl(stack.issuer, { redirectUri: REDIRECT_URI, challenge: pkcePair().challenge, resource: null });
    const out = await browser.follow(url);
    return { callback: out.callback, location: out.res?.headers.get('location') };
  };

  it('AUT-18-AC1: suspender corta sesión, payloads, refresh y code; el login da 401; queda auditoría', async () => {
    const { browser, tokens } = await loggedIn();
    const pending = await runAuthorization(stack, new Browser()); // code sin canjear
    expect(pending.code).toBeTruthy();
    for (const kind of ['Grant', 'AuthorizationCode', 'RefreshToken']) {
      expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = $1 AND account_id = $2", [kind, stack.userId]), kind).toBeGreaterThan(0);
    }
    const before = (await rows('SELECT security_version FROM users WHERE id = $1', [stack.userId]))[0].security_version;

    expect((await suspend()).outcome).toBe('suspended');

    const user = (await rows('SELECT status, security_version, disabled_at FROM users WHERE id = $1', [stack.userId]))[0];
    expect(user.status).toBe('suspended');
    expect(user.security_version).toBe(before + 1);
    expect(user.disabled_at).not.toBeNull();
    expect(await rows('SELECT revoke_reason, revoked_at FROM sso_sessions WHERE user_id = $1', [stack.userId])).toSatisfy(
      (r: any[]) => r.length > 0 && r.every((x) => x.revoke_reason === 'security_version' && x.revoked_at !== null),
    );
    expect(await count('SELECT count(*) AS n FROM oidc_payloads WHERE account_id = $1', [stack.userId])).toBe(0);

    const r = await refresh(tokens.refresh_token);
    expect([r.status, r.json.error]).toEqual([400, 'invalid_grant']);
    const c = await exchangeCode(stack, pending.code!, pending.verifier);
    expect([c.status, c.json.error]).toEqual([400, 'invalid_grant']);
    const old = await authorizeLocation(browser);
    expect(old.location).toMatch(/\/login\//);
    const flow = await runAuthorization(stack, browser);
    expect(flow.loginResponse?.status).toBe(401);

    const audit = await rows("SELECT actor_user_id, ip, request_id, tenant_id, metadata FROM audit_events WHERE action = 'auth.user.suspended'");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: null, ip: null, tenant_id: null, metadata: { targetUserId: stack.userId, via: 'cli' } });
    expect(audit[0].request_id).toBe('req_test');
  });

  it('AUT-18-AC2: reactivar no revive nada viejo; con la contraseña entra y obtiene tokens nuevos', async () => {
    const { browser, tokens } = await loggedIn();
    await suspend();
    expect((await reactivate()).outcome).toBe('reactivated');
    expect((await rows('SELECT status, disabled_at FROM users WHERE id = $1', [stack.userId]))[0]).toEqual({ status: 'active', disabled_at: null });

    const r = await refresh(tokens.refresh_token);
    expect([r.status, r.json.error]).toEqual([400, 'invalid_grant']);
    const old = await authorizeLocation(browser);
    expect(old.callback).toBeUndefined();
    expect(old.location).toMatch(/\/login\//);

    const flow = await runAuthorization(stack, browser);
    expect(flow.code).toBeTruthy();
    const fresh = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(fresh.status).toBe(200);
    expect((await refresh(fresh.json.refresh_token)).status).toBe(200);
    expect(await count("SELECT count(*) AS n FROM audit_events WHERE action = 'auth.user.reactivated'")).toBe(1);
  });

  it('AUT-18-AC2: una Interaction con el login resuelto (sin resume) se borra y no entrega code después de reactivar', async () => {
    const browser = new Browser();
    const uid = await startInteraction(stack, browser);
    const login = await postLogin(stack, browser, uid, EMAIL, PASSWORD);
    expect(login.status).toBe(200);
    const continuation = login.body.data.continuation as string;
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'Interaction' AND account_id = $1", [stack.userId])).toBe(1);

    await suspend();
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'Interaction'")).toBe(0);
    await reactivate();

    const done = await browser.follow(`${stack.baseUrl}${continuation}`);
    expect(done.callback?.searchParams.get('code') ?? null).toBeNull();
  });

  it('AUT-18-AC3a: la suspensión antes del consume -> 400 invalid_grant, sin hijo y sin reuse_detected', async () => {
    const { tokens } = await loggedIn();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const waiting = new Promise<void>((r) => (reached = r));
    let armed = true;
    hooks.beforeTokenSign = async () => {
      if (!armed) return;
      armed = false;
      reached();
      await gate;
    };
    const pending = refresh(tokens.refresh_token);
    await waiting;
    await suspend();
    release();
    const res = await pending;
    expect([res.status, res.json.error]).toEqual([400, 'invalid_grant']);
    await new Promise((r) => setTimeout(r, 300));
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'RefreshToken'")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM audit_events WHERE action = 'auth.refresh.reuse_detected'")).toBe(0);
  });

  it('AUT-18-AC3b: la suspensión después del consume -> 200, pero tras reactivar el hijo da invalid_grant y el access vence ≤ t + 300', async () => {
    const { tokens } = await loggedIn();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const waiting = new Promise<void>((r) => (reached = r));
    let armed = true;
    let reachedAt = 0;
    hooks.afterConsume = async (kind) => {
      if (!armed || kind !== 'RefreshToken') return;
      armed = false;
      reachedAt = epoch();
      reached();
      await gate;
    };
    const pending = refresh(tokens.refresh_token);
    await waiting;
    await suspend();
    release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(jose.decodeJwt(res.json.access_token).exp!).toBeLessThanOrEqual(reachedAt + 300);
    await reactivate();
    const child = await refresh(res.json.refresh_token);
    expect([child.status, child.json.error]).toEqual([400, 'invalid_grant']);
  });

  it('AUT-18-AC4: suspender dos veces es unchanged (sin sumar versión ni auditoría); no toca a otra persona', async () => {
    const other = await createUser(stack, { email: 'otra@example.com', password: PASSWORD });
    const a = await loggedIn();
    const b = await loggedIn({ email: 'otra@example.com' });
    await suspend();
    const v1 = (await rows('SELECT security_version FROM users WHERE id = $1', [stack.userId]))[0].security_version;
    expect(await suspend()).toEqual({ outcome: 'unchanged', status: 'suspended' });
    expect((await rows('SELECT security_version FROM users WHERE id = $1', [stack.userId]))[0].security_version).toBe(v1);
    expect(await count("SELECT count(*) AS n FROM audit_events WHERE action = 'auth.user.suspended'")).toBe(1);
    expect(await reactivate()).toMatchObject({ outcome: 'reactivated' });
    expect(await reactivate()).toEqual({ outcome: 'unchanged', status: 'active' });
    expect(await count("SELECT count(*) AS n FROM audit_events WHERE action = 'auth.user.reactivated'")).toBe(1);

    expect((await refresh(a.tokens.refresh_token)).status).toBe(400);
    expect((await refresh(b.tokens.refresh_token)).status).toBe(200);
    expect(await count('SELECT count(*) AS n FROM sso_sessions WHERE user_id = $1 AND revoked_at IS NULL', [other])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'Session' AND account_id = $1", [other])).toBe(1);
    expect(CLIENT_ID).toBeTruthy();
  });

  it('AUT-18: usuario inexistente -> not_found', async () => {
    expect(await suspend('0198a0b2-0000-7000-8000-00000000dead')).toEqual({ outcome: 'not_found' });
  });
});
