import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { runUserStatus } from '../../src/cli/user-status.ts';
import { createPool } from '../../src/shared/db.ts';
import {
  Browser, createUser, EMAIL, exchangeCode, PASSWORD, postLogin, runAuthorization, startInteraction, startStack,
  tokenRequest, type Stack,
} from './oidc-harness.ts';
import { checkToken, completeRecovery, requestToken } from './recovery-harness.ts';

describe('AUT-31 D7c: user:lock-password', () => {
  let stack: Stack;
  beforeAll(async () => { stack = await startStack({ env: { RECOVERY_EMAIL_LIMIT: '50', RECOVERY_IP_LIMIT: '50' } }); });
  afterAll(async () => { await stack?.app.drainRecoveryMail(); await stack?.close(); });
  afterEach(async () => {
    await stack.app.drainRecoveryMail();
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events, password_recovery_tokens');
    stack.mailer.clear();
  });

  const run = async (argv: string[]) => {
    let out = '';
    let err = '';
    const code = await runUserStatus({
      env: { ...stack.env, DATABASE_URL: stack.env.DATABASE_URL! },
      argv, createPool,
      stdout: { write: (c: string) => void (out += c) },
      stderr: { write: (c: string) => void (err += c) },
    });
    return { code, out, err };
  };
  const scalar = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows[0];

  it('AUT-31-AC7: lock-password cierra todo, deja la credencial activa y la recuperación sigue andando', async () => {
    const browser = new Browser();
    const flow = await runAuthorization(stack, browser);
    expect(flow.code).toBeTruthy();
    const tokens = await exchangeCode(stack, flow.code!, flow.verifier);
    expect(tokens.status).toBe(200);
    const refresh = tokens.json.refresh_token as string;
    const before = (await scalar('SELECT security_version FROM users WHERE id = $1', [stack.userId])).security_version as number;

    const result = await run(['lock-password', EMAIL]);
    expect(result.code).toBe(0);
    expect(result.out + result.err).not.toContain('example.com');

    // La contraseña vieja da 401, la sesión y el refresh murieron.
    const fresh = new Browser();
    const interaction = await startInteraction(stack, fresh);
    const login = await postLogin(stack, fresh, interaction, EMAIL, PASSWORD);
    expect(login.status).toBe(401);
    expect((await scalar('SELECT security_version FROM users WHERE id = $1', [stack.userId])).security_version).toBe(before + 1);
    expect((await scalar('SELECT count(*)::int AS n FROM sso_sessions WHERE revoked_at IS NULL')).n).toBe(0);
    const refreshed = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: refresh });
    expect(refreshed.status).toBe(400);
    expect(refreshed.json.error).toBe('invalid_grant');
    expect((await scalar("SELECT disabled_at FROM credentials WHERE user_id = $1 AND kind = 'password'", [stack.userId])).disabled_at).toBeNull();
    const audit = (await stack.db.query("SELECT actor_user_id, metadata FROM audit_events WHERE action = 'auth.credential.locked'")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_user_id).toBeNull();
    expect(audit[0].metadata).toEqual({ targetUserId: stack.userId, via: 'cli' });

    // La recuperación manda el mail y completarla deja entrar con la nueva.
    const token = await requestToken(stack, stack.mailer, EMAIL);
    expect((await checkToken(stack, token)).status).toBe(200);
    expect((await completeRecovery(stack, token, 'otra-clave-larga-y-nueva-9')).status).toBe(204);
    await stack.db.query('TRUNCATE login_throttle');
    const again = await runAuthorization(stack, new Browser(), { password: 'otra-clave-larga-y-nueva-9' });
    expect(again.code).toBeTruthy();
  });

  it('AUT-31-AC7: acepta userId (UUID) y los comandos suspend/reactivate también aceptan userId', async () => {
    expect((await run(['lock-password', stack.userId])).code).toBe(0);
    const s = await run(['suspend', stack.userId]);
    expect(s).toEqual({ code: 0, out: `suspended user ${stack.userId}\n`, err: '' });
    const r = await run(['reactivate', stack.userId]);
    expect(r).toEqual({ code: 0, out: `reactivated user ${stack.userId}\n`, err: '' });
  });

  it('AUT-31-AC7: persona inexistente -> exit 1 sin el email; sin credencial activa -> exit 1', async () => {
    const missing = await run(['lock-password', 'nadie@example.com']);
    expect(missing).toEqual({ code: 1, out: '', err: 'user not found\n' });
    expect((await run(['lock-password', '0198a0b2-0000-7000-8000-00000000ffff'])).err).toBe('user not found\n');
    await createUser(stack, { email: 'sin-clave@example.com' });
    const none = await run(['lock-password', 'sin-clave@example.com']);
    expect(none).toEqual({ code: 1, out: '', err: 'no password credential\n' });
    expect(none.out + none.err).not.toContain('sin-clave');
    expect((await run(['lock-password'])).code).toBe(2);
  });

  it('AUT-31-AC7: usar disabled_at rompería la recuperación (la mutación): la credencial queda activa tras el lock', async () => {
    await run(['lock-password', EMAIL]);
    const cred = await scalar("SELECT disabled_at, changed_at FROM credentials WHERE user_id = $1 AND kind = 'password'", [stack.userId]);
    expect(cred.disabled_at).toBeNull();
    expect(cred.changed_at).not.toBeNull();
  });
});
