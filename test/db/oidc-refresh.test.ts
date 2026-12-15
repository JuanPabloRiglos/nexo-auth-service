import * as jose from 'jose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  Browser,
  CLIENT_ID,
  exchangeCode,
  runAuthorization,
  startStack,
  tokenRequest,
  type Stack,
} from './oidc-harness.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;

const hooks: {
  afterFind?: (kind: string) => Promise<void> | void;
  afterConsume?: (kind: string, id: string) => Promise<void> | void;
  beforeTokenSign?: () => void;
} = {};

describe('AUT-16 refresh con rotación y detección de reuse', () => {
  let stack: Stack;
  let t0: number;

  beforeAll(async () => {
    stack = await startStack({
      hooks: {
        afterFind: (kind) => hooks.afterFind?.(kind),
        afterConsume: (kind, id) => hooks.afterConsume?.(kind, id),
        beforeTokenSign: () => hooks.beforeTokenSign?.(),
      },
    });
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await settleReuseAudits();
    hooks.afterFind = undefined;
    hooks.afterConsume = undefined;
    hooks.beforeTokenSign = undefined;
    await stack.db.query('UPDATE users SET status = $1, security_version = 0', ['active']);
    await stack.db.query("UPDATE application_accesses SET status = 'active'");
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
  });

  const freeze = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    t0 = Math.floor(Date.now() / 1000) * 1000;
    vi.setSystemTime(t0);
  };
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  const count = async (sql: string) => Number((await rows(sql))[0].n);

  // Login completo + canje: devuelve el browser (sesión viva) y la respuesta del canje.
  const loggedIn = async (browser = new Browser()) => {
    const flow = await runAuthorization(stack, browser);
    expect(flow.code).toBeTruthy();
    const res = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(res.status).toBe(200);
    return { browser, tokens: res.json as Record<string, any> };
  };
  const refresh = (rt: string, extra: Record<string, string> = {}) =>
    tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: rt, ...extra });
  const reuseRows = () => rows("SELECT * FROM audit_events WHERE action = 'auth.refresh.reuse_detected'");
  // El audit del reuse es asíncrono y nadie lo espera (src/oidc/index.ts, 'grant.error'): puede insertarse
  // DESPUÉS de que el request ya respondió. Si cae tras el TRUNCATE del afterEach, aparece en el test siguiente
  // (AUT-35: AC2 termina con un reuse y su fila llegaba en medio de AC3). Cada intento deja un log sincrónico
  // (`oidc.refresh_reuse`) y termina en una fila o en un log `refresh reuse audit failed`; se espera a que
  // todos los intentos del test hayan terminado antes de limpiar.
  let reuseAttemptsSettled = 0;
  const settleReuseAudits = async () => {
    const msgs = () => stack.logs.lines().map((l) => l.msg);
    const attempts = msgs().filter((m) => m === 'oidc.refresh_reuse').length - reuseAttemptsSettled;
    const deadline = Date.now() + 10_000;
    let done = 0;
    while (Date.now() < deadline) {
      done = (await reuseRows()).length + msgs().filter((m) => m === 'refresh reuse audit failed').length - reuseFailedSettled;
      if (done >= attempts) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(done, 'el audit del reuse no terminó antes de limpiar').toBeGreaterThanOrEqual(attempts);
    reuseAttemptsSettled += attempts;
    reuseFailedSettled = msgs().filter((m) => m === 'refresh reuse audit failed').length;
  };
  let reuseFailedSettled = 0;
  const pollReuseRows = async (expected: number) => {
    let found: any[] = [];
    for (let i = 0; i < 50; i += 1) {
      found = await reuseRows();
      if (found.length >= expected) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return found;
  };

  // ---------------------------------------------------------------- AC1
  it('AUT-16-AC1: el canje del code devuelve refresh_token; discovery con refresh_token y sin offline_access', async () => {
    const { tokens } = await loggedIn();
    expect(typeof tokens.refresh_token).toBe('string');
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.id_token).toBeTruthy();
    const doc = (await (await fetch(`${stack.issuer}/.well-known/openid-configuration`)).json()) as any;
    expect(doc.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(doc.scopes_supported).not.toContain('offline_access');
  });

  // ---------------------------------------------------------------- AC2
  it('AUT-16-AC2: refresh con R1 da 200 con R2 distinto, access e id_token nuevos; R1 de nuevo da invalid_grant', async () => {
    const { tokens } = await loggedIn();
    const r1 = tokens.refresh_token as string;
    const res = await refresh(r1);
    expect(res.status).toBe(200);
    expect(res.json.refresh_token).toBeTruthy();
    expect(res.json.refresh_token).not.toBe(r1);
    expect(res.json.access_token).toBeTruthy();
    expect(res.json.access_token).not.toBe(tokens.access_token);
    expect(res.json.id_token).toBeTruthy();
    expect(res.json.token_type).toBe('Bearer');
    const aud = jose.decodeJwt(res.json.access_token).aud;
    expect(aud).toBe(`urn:nexo:app:${stack.applicationId}`);
    const again = await refresh(r1);
    expect(again.status).toBe(400);
    expect(again.json.error).toBe('invalid_grant');
  });

  // ---------------------------------------------------------------- AC3
  it('AUT-16-AC3: reuse secuencial revoca la familia, audita sin el token y deja la sesión central viva', async () => {
    const { tokens } = await loggedIn();
    const r1 = tokens.refresh_token as string;
    const second = await refresh(r1);
    const r2 = second.json.refresh_token as string;
    // La IP del audit es la de Fastify (último salto confiable), no el primer X-Forwarded-For que pone el cliente.
    const reuse = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: r1 }, stack.clientSecret, CLIENT_ID, {
      'x-forwarded-for': '198.51.100.1, 203.0.113.7',
    });
    expect(reuse.status).toBe(400);
    expect(reuse.json.error).toBe('invalid_grant');
    const dead = await refresh(r2);
    expect(dead.status).toBe(400);
    expect(dead.json.error).toBe('invalid_grant');
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind IN ('Grant','RefreshToken','AuthorizationCode')")).toBe(0);
    const [audit, ...rest] = await pollReuseRows(1);
    expect(rest).toHaveLength(0);
    expect(audit.actor_user_id).toBe(stack.userId);
    expect(audit.metadata).toEqual({ clientId: CLIENT_ID });
    expect(audit.ip).toBe('203.0.113.7');
    expect(JSON.stringify(audit)).not.toContain(r1);
    expect(JSON.stringify(audit)).not.toContain(r2);
    expect(await count('SELECT count(*) AS n FROM sso_sessions WHERE revoked_at IS NULL')).toBe(1);
    const lines = stack.logs.lines();
    expect(lines.some((l) => l.msg === 'oidc.refresh_reuse')).toBe(true);
    expect(JSON.stringify(lines)).not.toContain(r1);
  });

  // ---------------------------------------------------------------- AC4
  it('AUT-16-AC4: carrera, dos refresh con R1 dan [200, 400]; el R2 devuelto falla y no queda Grant; hay auditoría', async () => {
    const { tokens } = await loggedIn();
    const r1 = tokens.refresh_token as string;
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    hooks.afterFind = async (kind) => {
      if (kind !== 'RefreshToken') return;
      arrived += 1;
      if (arrived >= 2) release();
      await gate;
    };
    const results = await Promise.all([refresh(r1), refresh(r1)]);
    hooks.afterFind = undefined;
    expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 400]);
    const loser = results.find((r) => r.status === 400)!;
    expect(loser.json.error).toBe('invalid_grant');
    const winner = results.find((r) => r.status === 200)!;
    const next = await refresh(winner.json.refresh_token);
    expect(next.status).toBe(400);
    expect(next.json.error).toBe('invalid_grant');
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'Grant'")).toBe(0);
    expect((await pollReuseRows(1)).length).toBeGreaterThanOrEqual(1);
  });

  // ---------------------------------------------------------------- AC5
  it('AUT-16-AC5: tras el reuse secuencial, /oidc/auth con la sesión viva da code sin login; el refresh nuevo rota', async () => {
    const { browser, tokens } = await loggedIn();
    const r1 = tokens.refresh_token as string;
    await refresh(r1);
    expect((await refresh(r1)).status).toBe(400);
    const flow = await runAuthorization(stack, browser);
    expect(flow.error).toBeUndefined();
    expect(flow.interactionUrl).toBeUndefined();
    expect(flow.code).toBeTruthy();
    const res = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(res.status).toBe(200);
    expect(res.json.refresh_token).toBeTruthy();
    expect((await refresh(res.json.refresh_token)).status).toBe(200);
  });

  it('AUT-16-AC5: tras el reuse por carrera, la sesión viva vuelve con code y el refresh nuevo rota', async () => {
    const { browser, tokens } = await loggedIn();
    const r1 = tokens.refresh_token as string;
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    hooks.afterFind = async (kind) => {
      if (kind !== 'RefreshToken') return;
      arrived += 1;
      if (arrived >= 2) release();
      await gate;
    };
    await Promise.all([refresh(r1), refresh(r1)]);
    hooks.afterFind = undefined;
    const flow = await runAuthorization(stack, browser);
    expect(flow.interactionUrl).toBeUndefined();
    expect(flow.code).toBeTruthy();
    const res = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(res.status).toBe(200);
    expect((await refresh(res.json.refresh_token)).status).toBe(200);
  });

  // ---------------------------------------------------------------- AC6
  it('AUT-16-AC6: fila ausente entre find y consume es invalid_grant, sin auditoría de reuse y con el Grant intacto', async () => {
    const { tokens } = await loggedIn();
    hooks.afterFind = async (kind) => {
      if (kind === 'RefreshToken') await stack.db.query("DELETE FROM oidc_payloads WHERE kind = 'RefreshToken'");
    };
    const res = await refresh(tokens.refresh_token);
    hooks.afterFind = undefined;
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('invalid_grant');
    await new Promise((r) => setTimeout(r, 300));
    expect(await reuseRows()).toHaveLength(0);
    expect(await count("SELECT count(*) AS n FROM oidc_payloads WHERE kind = 'Grant'")).toBe(1);
  });

  it('AUT-16-D7: afterConsume corre después de un consume exitoso del refresh', async () => {
    const { tokens } = await loggedIn();
    const seen: string[] = [];
    hooks.afterConsume = (kind) => void seen.push(kind);
    expect((await refresh(tokens.refresh_token)).status).toBe(200);
    expect(seen).toEqual(['RefreshToken']);
  });

  // ---------------------------------------------------------------- AC7
  it('AUT-16-AC7: con todo activo da 200; user suspendido, acceso suspendido o sesión revocada dan invalid_grant', async () => {
    const cases: [string, string | undefined][] = [
      ['activo', undefined],
      ['user suspendido', "UPDATE users SET status = 'suspended'"],
      ['acceso suspendido', "UPDATE application_accesses SET status = 'suspended'"],
      ['sesión revocada', "UPDATE sso_sessions SET revoked_at = now(), revoke_reason = 'logout'"],
    ];
    for (const [label, sql] of cases) {
      const { tokens } = await loggedIn();
      if (sql) await stack.db.query(sql);
      const res = await refresh(tokens.refresh_token);
      expect(res.status, label).toBe(sql ? 400 : 200);
      if (sql) expect(res.json.error, label).toBe('invalid_grant');
      await stack.db.query('UPDATE users SET status = $1', ['active']);
      await stack.db.query("UPDATE application_accesses SET status = 'active'");
      await stack.db.query('TRUNCATE oidc_payloads, sso_sessions');
    }
  });

  it('AUT-16-AC7: el refresh cuenta como actividad (29 + 29 min dan 200) y 31 min sin actividad dan invalid_grant', async () => {
    freeze();
    const { tokens } = await loggedIn();
    advance(29 * MIN);
    const a = await refresh(tokens.refresh_token);
    expect(a.status).toBe(200);
    advance(29 * MIN);
    const b = await refresh(a.json.refresh_token);
    expect(b.status).toBe(200);
    advance(31 * MIN);
    const c = await refresh(b.json.refresh_token);
    expect(c.status).toBe(400);
    expect(c.json.error).toBe('invalid_grant');
  });

  it('AUT-16-AC7: con refresh cada 20 min, a las 8 h 0 min 1 s da invalid_grant; el exp del refresh es authTime + 28800', async () => {
    freeze();
    const { tokens } = await loggedIn();
    const [stored] = await rows("SELECT payload FROM oidc_payloads WHERE kind = 'RefreshToken'");
    expect(Math.abs(stored.payload.exp - (stored.payload.authTime + 28800))).toBeLessThanOrEqual(1);
    let rt = tokens.refresh_token as string;
    for (let elapsed = 20 * MIN; elapsed + 20 * MIN <= 8 * HOUR; elapsed += 20 * MIN) {
      advance(20 * MIN);
      const res = await refresh(rt);
      expect(res.status, `a los ${elapsed / MIN} min`).toBe(200);
      rt = res.json.refresh_token;
    }
    vi.setSystemTime(t0 + 8 * HOUR + 1000);
    const late = await refresh(rt);
    expect(late.status).toBe(400);
    expect(late.json.error).toBe('invalid_grant');
  });

  // ---------------------------------------------------------------- AC8
  it('AUT-16-AC8: un refresh rechazado por inactividad no revive si la persona vuelve a entrar en la misma sesión', async () => {
    freeze();
    const { browser, tokens } = await loggedIn();
    const old = tokens.refresh_token as string;
    advance(31 * MIN);
    expect((await refresh(old)).status).toBe(400);
    const again = await runAuthorization(stack, browser);
    expect(again.loginResponse?.status).toBe(200);
    expect(again.code).toBeTruthy();
    const fresh = await exchangeCode(stack, again.code!, again.verifier);
    expect(fresh.status).toBe(200);
    const stillDead = await refresh(old);
    expect(stillDead.status).toBe(400);
    expect(stillDead.json.error).toBe('invalid_grant');
    expect((await refresh(fresh.json.refresh_token)).status).toBe(200);
  });

  // ---------------------------------------------------------------- AC9
  it('AUT-16-AC9: el exp del access token del refresh queda atado a la decisión aunque la firma se demore 20 s', async () => {
    freeze();
    const { tokens } = await loggedIn();
    hooks.beforeTokenSign = () => advance(20_000);
    const res = await refresh(tokens.refresh_token);
    expect(res.status).toBe(200);
    const payload = jose.decodeJwt(res.json.access_token);
    expect(payload.exp! - t0 / 1000).toBe(300);
    expect(res.json.expires_in).toBeLessThanOrEqual(300);
    expect(res.json.expires_in).toBe(280);
  });
});
