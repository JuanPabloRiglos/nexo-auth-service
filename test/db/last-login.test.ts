import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { touchLastLogin } from '../../src/access/last-login.ts';
import { Browser, CLIENT_ID, exchangeCode, runAuthorization, startStack, tokenRequest, TENANT_ID, type Stack } from './oidc-harness.ts';

// AUT-22 D7: el canje del code deja el último ingreso por app; el refresh no.
describe('AUT-22 último ingreso por app', () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    await stack.db.query("UPDATE application_accesses SET status = 'active', last_login_at = NULL");
    await stack.db.query("DELETE FROM application_accesses WHERE application_id <> $1", [stack.applicationId]);
    await stack.db.query("DELETE FROM oauth_clients WHERE client_id <> $1", [CLIENT_ID]);
    await stack.db.query("DELETE FROM applications WHERE id <> $1", [stack.applicationId]);
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
  });

  const lastLogin = async (applicationId: string): Promise<Date | null> =>
    (await stack.db.query('SELECT last_login_at FROM application_accesses WHERE application_id = $1', [applicationId])).rows[0]
      ?.last_login_at ?? null;

  it('AUT-22-AC6: login + canje deja last_login_at ~ ahora en esa app y no toca otra app del mismo user; el refresh no lo cambia', async () => {
    const other = (
      await stack.db.query("INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'otra', 'Otra') RETURNING id", [TENANT_ID])
    ).rows[0].id as string;
    await stack.db.query(
      'INSERT INTO application_accesses (tenant_id, membership_id, application_id) SELECT tenant_id, id, $1 FROM memberships WHERE user_id = $2',
      [other, stack.userId],
    );
    const flow = await runAuthorization(stack, new Browser());
    expect(await lastLogin(stack.applicationId), 'el login solo no cuenta: falta el canje').toBeNull();
    const before = Date.now();
    const tokens = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(tokens.status).toBe(200);
    const stamped = await lastLogin(stack.applicationId);
    expect(stamped).not.toBeNull();
    expect(Math.abs(stamped!.getTime() - before)).toBeLessThan(2000);
    expect(await lastLogin(other)).toBeNull();

    await new Promise((r) => setTimeout(r, 50));
    const refreshed = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: tokens.json.refresh_token });
    expect(refreshed.status).toBe(200);
    expect((await lastLogin(stack.applicationId))?.getTime()).toBe(stamped!.getTime());
  });

  it('AUT-22-AC6: si el canje falla por acceso suspendido, last_login_at no cambia', async () => {
    const flow = await runAuthorization(stack, new Browser());
    await stack.db.query("UPDATE application_accesses SET status = 'suspended'");
    const res = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('invalid_grant');
    expect(await lastLogin(stack.applicationId)).toBeNull();
  });

  it('AUT-22-D7: touchLastLogin actualiza solo el acceso del user en ese client y no toca el de otro user', async () => {
    const at = new Date('2026-01-02T03:04:05.000Z');
    await touchLastLogin(stack.db, stack.userId, CLIENT_ID, at);
    expect((await lastLogin(stack.applicationId))?.toISOString()).toBe(at.toISOString());
    await stack.db.query('UPDATE application_accesses SET last_login_at = NULL');
    await touchLastLogin(stack.db, stack.userId, 'otro-client', at);
    expect(await lastLogin(stack.applicationId)).toBeNull();
  });
});
