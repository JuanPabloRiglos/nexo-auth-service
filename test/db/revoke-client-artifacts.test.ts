import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { revokeClientArtifacts } from '../../src/oidc/revocation.ts';
import { Browser, createUser, exchangeCode, PASSWORD, runAuthorization, startStack, tokenRequest, type Stack } from './oidc-harness.ts';

const OTHER_EMAIL = 'otra-persona@example.com';
const KINDS = ['Grant', 'AuthorizationCode', 'AccessToken', 'RefreshToken'] as const;

// AUT-22 D8: revoca lo renovable de UN client (y opcionalmente de UNA persona en ese client). Nadie la llama todavía.
describe('AUT-22 revokeClientArtifacts', () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
    await stack.db.query('DELETE FROM application_accesses WHERE membership_id IN (SELECT id FROM memberships WHERE user_id <> $1)', [stack.userId]);
    await stack.db.query('DELETE FROM memberships WHERE user_id <> $1', [stack.userId]);
    await stack.db.query('DELETE FROM credentials WHERE user_id <> $1', [stack.userId]);
    await stack.db.query('DELETE FROM user_emails WHERE user_id <> $1', [stack.userId]);
    await stack.db.query('DELETE FROM users WHERE id <> $1', [stack.userId]);
  });

  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  const insertPayload = (kind: string, name: string, clientId: string, accountId: string | null) =>
    stack.db.query(
      `INSERT INTO oidc_payloads (kind, id_hash, payload, account_id, expires_at)
       VALUES ($1, $2, $3::jsonb, $4, now() + interval '1 hour')`,
      [kind, randomBytes(32), JSON.stringify({ name, clientId }), accountId],
    );
  const clientRows = (clientId: string, accountId?: string) =>
    rows(
      `SELECT kind FROM oidc_payloads WHERE kind = ANY($1::text[]) AND payload->>'clientId' = $2
         ${accountId ? 'AND account_id = $3' : ''}`,
      accountId ? [KINDS, clientId, accountId] : [KINDS, clientId],
    );

  // Dos personas con login + canje reales en el client A; el client B es sintético (un user).
  const setup = async () => {
    const otherId = await createUser(stack, { email: OTHER_EMAIL, password: PASSWORD });
    const tokens: Record<string, any> = {};
    for (const [key, email] of [['one', undefined], ['two', OTHER_EMAIL]] as const) {
      const flow = await runAuthorization(stack, new Browser(), email ? { email } : {});
      const res = await exchangeCode(stack, flow.code!, flow.verifier);
      expect(res.status).toBe(200);
      tokens[key] = res.json;
    }
    // Client B y una Interaction de otro client: no deben tocarse.
    await insertPayload('Grant', 'b-grant', 'cliente-B', stack.userId);
    await insertPayload('RefreshToken', 'b-refresh', 'cliente-B', stack.userId);
    await insertPayload('Interaction', 'a-interaction', 'cliente-A-no', stack.userId);
    return { otherId, tokens };
  };

  const reuseAudits = async () => (await rows("SELECT 1 FROM audit_events WHERE action = 'auth.refresh.reuse_detected'")).length;

  it('AUT-22-AC7: sin accountId borra todo lo del client A y nada del B ni ninguna Session/Interaction', async () => {
    const { tokens } = await setup();
    const sessionsBefore = await rows("SELECT 1 FROM oidc_payloads WHERE kind IN ('Session', 'Interaction')");
    expect(sessionsBefore.length).toBeGreaterThan(0);
    expect((await clientRows('brujula-test')).length).toBeGreaterThan(0);

    const deleted = await revokeClientArtifacts(stack.db, { clientId: 'brujula-test' });
    expect(deleted).toBeGreaterThan(0);
    expect(await clientRows('brujula-test')).toHaveLength(0);
    expect(await clientRows('cliente-B')).toHaveLength(2);
    expect(await rows("SELECT 1 FROM oidc_payloads WHERE kind IN ('Session', 'Interaction')")).toHaveLength(sessionsBefore.length);

    for (const key of ['one', 'two']) {
      const res = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: tokens[key].refresh_token });
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('invalid_grant');
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(await reuseAudits(), 'borrar no es reuse').toBe(0);
  });

  it('AUT-22-AC7: con accountId borra solo lo de esa persona en A; la otra sigue refrescando', async () => {
    const { otherId, tokens } = await setup();
    const deleted = await revokeClientArtifacts(stack.db, { clientId: 'brujula-test', accountId: stack.userId });
    expect(deleted).toBeGreaterThan(0);
    expect(await clientRows('brujula-test', stack.userId)).toHaveLength(0);
    expect((await clientRows('brujula-test', otherId)).length).toBeGreaterThan(0);
    // Lo de la misma persona en otro client no se toca (se cae la sesión de otras apps si no se filtra el client).
    expect(await clientRows('cliente-B', stack.userId)).toHaveLength(2);

    const dead = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: tokens.one.refresh_token });
    expect(dead.status).toBe(400);
    expect(dead.json.error).toBe('invalid_grant');
    const alive = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: tokens.two.refresh_token });
    expect(alive.status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(await reuseAudits()).toBe(0);
  });

  it('AUT-22-D8: devuelve 0 si no hay nada que borrar', async () => {
    expect(await revokeClientArtifacts(stack.db, { clientId: 'nadie' })).toBe(0);
  });
});
