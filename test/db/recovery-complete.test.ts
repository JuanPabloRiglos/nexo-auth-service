import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureAccountClient } from '../../src/account/account-client.ts';
import { HashCapacityError } from '../../src/identity/hash-limiter.ts';
import * as passwordModule from '../../src/identity/password.ts';
import { verifyPassword } from '../../src/identity/password.ts';
import { reactivateUser, suspendUser } from '../../src/identity/user-status.ts';
import {
  authorizeUrl, Browser, createUser, exchangeCode, pkcePair, postLogin, REDIRECT_URI, runAuthorization,
  startInteraction, tokenRequest, type Stack,
} from './oidc-harness.ts';
import { checkToken, completeRecovery, ORIGIN_OF, post, recoverySuite, requestToken } from './recovery-harness.ts';

const PASSWORD = 'una-clave-de-prueba-larga';
const NEW_PASSWORD = 'otra-clave-completamente-nueva';
const ACCOUNT_CLIENT = 'nexo-cuenta';

// Un email nuevo por test: los usuarios de prueba no se borran entre tests.
let EMAIL = '';
beforeEach(() => { EMAIL = `persona.${randomBytes(4).toString('hex')}@example.com`; });

const rows = async (stack: Stack, sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
const secretHash = async (stack: Stack, userId: string) =>
  (await rows(stack, "SELECT secret_hash FROM credentials WHERE user_id = $1 AND kind = 'password'", [userId]))[0].secret_hash as string;
const expectNoSecrets = (stack: Stack, secrets: string[]) => {
  const logs = stack.logs.raw().join('\n');
  for (const secret of secrets) expect(logs).not.toContain(secret);
};

describe('Check y cambio de la contraseña por recuperación (AUT-29 D6 a D8)', () => {
  const { stack, mailer } = recoverySuite({ env: { RECOVERY_IP_LIMIT: '1000', RECOVERY_EMAIL_LIMIT: '1000' } });
  beforeAll(async () => {
    await ensureAccountClient(stack().db, { clientId: ACCOUNT_CLIENT, issuerOrigin: ORIGIN_OF(stack()) });
  });

  const clearThrottles = () => stack().db.query('TRUNCATE login_throttle');

  it('AUT-29-AC6: completar cambia la contraseña y cierra todo (sesión, code, refresh, consola, desafío de registro)', async () => {
    const app = stack();
    const userId = await createUser(app, { email: EMAIL, password: PASSWORD });
    await app.db.query(
      "INSERT INTO user_emails (user_id, email_normalized, verified_at) VALUES ($1, $2, NULL)", [userId, `otro.${EMAIL}`],
    );
    await app.db.query("UPDATE user_emails SET verified_at = '2026-01-02T03:04:05Z' WHERE email_normalized = $1", [EMAIL]);
    const verifiedBefore = await rows(app, 'SELECT email_normalized, verified_at FROM user_emails WHERE user_id = $1 ORDER BY email_normalized', [userId]);

    // Consola abierta (cookie central), un refresh de Brújula y un code sin canjear.
    const browser = new Browser();
    const first = await browser.follow(`${app.baseUrl}/v1/portal/account/login`);
    const interaction = new URL(first.hops.at(-1)!);
    const login = await postLogin(app, browser, interaction.pathname.split('/').pop()!, EMAIL, PASSWORD);
    await browser.follow(`${app.baseUrl}${login.body.data.continuation}`);
    expect((await browser.request(`${app.baseUrl}/v1/portal/account`)).status).toBe(200);
    const flow = await runAuthorization(app, browser, { email: EMAIL, password: PASSWORD });
    const exchanged = await exchangeCode(app, flow.code!, flow.verifier);
    expect(exchanged.status).toBe(200);
    const refreshToken = exchanged.json.refresh_token as string;
    const pending = await runAuthorization(app, browser, { email: EMAIL, password: PASSWORD });
    expect(pending.code).toBeTruthy();
    // Un desafío de registro vivo para su email.
    const applicationId = (await rows(app, 'SELECT id FROM applications LIMIT 1'))[0].id;
    await app.db.query(
      `INSERT INTO signup_challenges (interaction_uid, client_id, application_id, email_normalized, code_hmac, created_at, expires_at)
       VALUES ('uid-pendiente', 'brujula-test', $1, $2, $3, now(), now() + interval '10 minutes')`,
      [applicationId, EMAIL, randomBytes(32)],
    );
    const versionBefore = (await rows(app, 'SELECT security_version FROM users WHERE id = $1', [userId]))[0].security_version;
    expect((await rows(app, 'SELECT count(*)::int AS n FROM oidc_payloads WHERE account_id = $1', [userId]))[0].n).toBeGreaterThan(0);

    const token = await requestToken(app, mailer, EMAIL);
    mailer.clear();
    const done = await completeRecovery(app, token, NEW_PASSWORD);
    expect(done.status).toBe(204);
    expect(done.text).toBe('');
    expect(done.headers.get('cache-control')).toBe('no-store');

    // Contraseña: la vieja da 401, la nueva entra.
    const b1 = new Browser();
    expect((await postLogin(app, b1, await startInteraction(app, b1), EMAIL, PASSWORD)).status).toBe(401);
    const b2 = new Browser();
    const fresh = await postLogin(app, b2, await startInteraction(app, b2), EMAIL, NEW_PASSWORD);
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.access).toBe('granted');

    // Todo lo abierto quedó cerrado.
    const location = (await browser.follow(authorizeUrl(app.issuer, { redirectUri: REDIRECT_URI, challenge: pkcePair().challenge, resource: null }))).res?.headers.get('location');
    expect(location).toMatch(/\/login\//);
    const codeExchange = await exchangeCode(app, pending.code!, pending.verifier);
    expect([codeExchange.status, codeExchange.json.error]).toEqual([400, 'invalid_grant']);
    const refreshed = await tokenRequest(app, { grant_type: 'refresh_token', refresh_token: refreshToken });
    expect([refreshed.status, refreshed.json.error]).toEqual([400, 'invalid_grant']);
    expect((await rows(app, "SELECT count(*)::int AS n FROM audit_events WHERE action = 'auth.refresh.reuse_detected'"))[0].n).toBe(0);
    expect((await browser.request(`${app.baseUrl}/v1/portal/account`)).status).toBe(401);
    expect((await rows(app, 'SELECT security_version FROM users WHERE id = $1', [userId]))[0].security_version).toBe(versionBefore + 1);
    const sessions = await rows(app, 'SELECT revoke_reason, revoked_at FROM sso_sessions WHERE user_id = $1 AND created_at < now() - interval \'0 seconds\' ORDER BY created_at', [userId]);
    const closed = sessions.filter((s) => s.revoke_reason === 'security_version' && s.revoked_at !== null);
    expect(closed.length).toBeGreaterThan(0);
    expect(sessions.filter((s) => s.revoked_at === null)).toHaveLength(0);
    expect((await rows(app, 'SELECT count(*)::int AS n FROM oidc_payloads WHERE account_id = $1 AND kind = $2', [userId, 'RefreshToken']))[0].n).toBe(0);
    expect((await rows(app, "SELECT superseded_at IS NOT NULL AS superseded FROM signup_challenges WHERE interaction_uid = 'uid-pendiente'"))[0].superseded).toBe(true);
    expect(await rows(app, 'SELECT email_normalized, verified_at FROM user_emails WHERE user_id = $1 ORDER BY email_normalized', [userId])).toEqual(verifiedBefore);
    const audit = await rows(app, "SELECT actor_user_id, metadata FROM audit_events WHERE action = 'auth.recovery.completed'");
    expect(audit).toEqual([{ actor_user_id: userId, metadata: { targetUserId: userId } }]);
    expect((await rows(app, 'SELECT consumed_at FROM password_recovery_tokens'))[0].consumed_at).not.toBeNull();

    await vi.waitFor(() => expect(mailer.sent.map((m) => [m.to, m.subject])).toEqual([[EMAIL, 'Tu contraseña de NEXO cambió']]));
    expectNoSecrets(app, [token, NEW_PASSWORD, PASSWORD, EMAIL]);
  });

  it('AUT-29-D6: check responde valid sin consumir; token inexistente, formato malo o campo extra dan 400', async () => {
    const app = stack();
    await createUser(app, { email: EMAIL, password: PASSWORD });
    const token = await requestToken(app, mailer, EMAIL);
    for (let i = 0; i < 2; i++) {
      const ok = await checkToken(app, token);
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ data: { valid: true } });
      expect(ok.headers.get('cache-control')).toBe('no-store');
    }
    const unknown = await checkToken(app, 'B'.repeat(43));
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toMatchObject({ type: 'validation_error', code: 'RECOVERY_TOKEN_INVALID' });
    expect((await checkToken(app, 'corto')).body.error.code).toBe('VALIDATION_FAILED');
    expect((await post(app, '/password-recoveries/check', { token, extra: 1 })).status).toBe(400);
    expect((await post(app, '/password-recoveries/check', { token }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await rows(app, 'SELECT consumed_at FROM password_recovery_tokens'))[0].consumed_at).toBeNull();
    expect((await completeRecovery(app, token, NEW_PASSWORD)).status).toBe(204);
    expect((await checkToken(app, token)).status).toBe(400);
  });

  it('AUT-29-AC7: reusar el token da 400 sin tocar el hash; vencido, suspendida y mal formado dan 400', async () => {
    const app = stack();
    const userId = await createUser(app, { email: EMAIL, password: PASSWORD });
    const token = await requestToken(app, mailer, EMAIL);
    expect((await completeRecovery(app, token, NEW_PASSWORD)).status).toBe(204);
    const afterFirst = await secretHash(app, userId);
    const reuse = await completeRecovery(app, token, 'una-tercera-clave-distinta');
    expect(reuse.status).toBe(400);
    expect(reuse.body.error).toMatchObject({ code: 'RECOVERY_TOKEN_INVALID' });
    expect(await secretHash(app, userId)).toBe(afterFirst);
    expect(await verifyPassword(afterFirst, NEW_PASSWORD)).toBe(true);
    expect((await rows(app, "SELECT metadata FROM audit_events WHERE action = 'auth.recovery.failed'"))[0].metadata).toEqual({ reason: 'consumed' });

    // Vencido: el reloj en expires_at + 1 s.
    await clearThrottles();
    const second = await requestToken(app, mailer, EMAIL);
    const before = await secretHash(app, userId);
    const expiresAt = (await rows(app, 'SELECT expires_at FROM password_recovery_tokens WHERE consumed_at IS NULL'))[0].expires_at as Date;
    vi.useFakeTimers({ toFake: ['Date'], now: expiresAt.getTime() + 1000 });
    const late = await completeRecovery(app, second, 'una-cuarta-clave-distinta');
    vi.useRealTimers();
    expect(late.status).toBe(400);
    expect(await secretHash(app, userId)).toBe(before);
    expect((await rows(app, "SELECT metadata FROM audit_events WHERE action = 'auth.recovery.failed' ORDER BY id DESC LIMIT 1"))[0].metadata).toEqual({ reason: 'expired' });

    // Suspendida después del pedido.
    await clearThrottles();
    const third = await requestToken(app, mailer, EMAIL);
    await suspendUser(app.db, { userId, now: new Date(), requestId: 'req_test' });
    expect((await completeRecovery(app, third, 'una-quinta-clave-distinta')).status).toBe(400);
    expect(await secretHash(app, userId)).toBe(before);
    expect((await rows(app, "SELECT metadata FROM audit_events WHERE action = 'auth.recovery.failed' ORDER BY id DESC LIMIT 1"))[0].metadata).toEqual({ reason: 'invalidated' }); // la suspensión invalida el link vivo (ajuste post-revisión)

    // Mal formado: 400 VALIDATION_FAILED sin tocar la base (ni freno ni auditoría).
    await app.db.query('TRUNCATE login_throttle, audit_events');
    const malformed = await completeRecovery(app, 'no-es-un-token', NEW_PASSWORD);
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('VALIDATION_FAILED');
    expect((await rows(app, 'SELECT count(*)::int AS n FROM login_throttle'))[0].n).toBe(0);
    expect((await rows(app, 'SELECT count(*)::int AS n FROM audit_events'))[0].n).toBe(0);
    // Un token inexistente (con buen formato) no se audita y deja el log sin el token.
    const ghost = 'C'.repeat(43);
    expect((await completeRecovery(app, ghost, NEW_PASSWORD)).status).toBe(400);
    expect((await rows(app, 'SELECT count(*)::int AS n FROM audit_events'))[0].n).toBe(0);
    expect(app.logs.lines().some((line) => line.msg === 'recovery.token_unknown')).toBe(true);
    expectNoSecrets(app, [ghost, second, third, NEW_PASSWORD]);
  });

  it('AUT-29-AC7: dos complete concurrentes con el mismo token -> un 204, un 400, y el hash verifica la contraseña del 204', async () => {
    const app = stack();
    const userId = await createUser(app, { email: EMAIL, password: PASSWORD });
    const token = await requestToken(app, mailer, EMAIL);
    const passwords = ['clave-concurrente-numero-uno', 'clave-concurrente-numero-dos'];
    const results = await Promise.all(passwords.map((password) => completeRecovery(app, token, password)));
    expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([204, 400]);
    const winner = passwords[results.findIndex((r) => r.status === 204)]!;
    expect(await verifyPassword(await secretHash(app, userId), winner)).toBe(true);
  });

  it('AUT-29-AC7: complete concurrente con una suspensión: el token se revalida con el lock del user tomado', async () => {
    const app = stack();
    const userId = await createUser(app, { email: EMAIL, password: PASSWORD });
    const token = await requestToken(app, mailer, EMAIL);
    const before = await secretHash(app, userId);
    const holder = new pg.Client({ connectionString: app.env.DATABASE_URL });
    await holder.connect();
    try {
      // Otra "suspensión" tiene el lock de la fila del user: el complete pasa la validación previa y queda esperando.
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
      const pending = completeRecovery(app, token, NEW_PASSWORD);
      await vi.waitFor(async () => {
        expect((await rows(app, "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()"))[0].n).toBeGreaterThan(0);
      }, { timeout: 10_000 });
      await holder.query("UPDATE users SET status = 'suspended', security_version = security_version + 1 WHERE id = $1", [userId]);
      await holder.query('COMMIT');
      const result = await pending;
      expect(result.status).toBe(400);
    } finally {
      await holder.end();
    }
    expect(await secretHash(app, userId)).toBe(before);
    expect((await rows(app, 'SELECT consumed_at FROM password_recovery_tokens'))[0].consumed_at).toBeNull();
  });

  it('AUT-29-AC7: suspender con un link vivo y reactivar no lo revive (RECOVERY_TOKEN_INVALID)', async () => {
    const app = stack();
    const userId = await createUser(app, { email: EMAIL, password: PASSWORD });
    const token = await requestToken(app, mailer, EMAIL);
    expect((await checkToken(app, token)).status).toBe(200);
    await suspendUser(app.db, { userId, now: new Date(), requestId: 'req_test' });
    await reactivateUser(app.db, { userId, now: new Date(), requestId: 'req_test' });
    const check = await checkToken(app, token);
    expect(check.status).toBe(400);
    expect(check.body.error.code).toBe('RECOVERY_TOKEN_INVALID');
    expect((await completeRecovery(app, token, NEW_PASSWORD)).status).toBe(400);
    expect((await rows(app, 'SELECT invalidated_at FROM password_recovery_tokens'))[0].invalidated_at).not.toBeNull();
  });

  it('AUT-29-AC8: la política y la cola de hashes llena no consumen el token y un complete válido posterior da 204', async () => {
    const app = stack();
    const email = `larga.${randomBytes(4).toString('hex')}.persona@example.com`;
    const userId = await createUser(app, { email, password: PASSWORD });
    const token = await requestToken(app, mailer, email);
    const before = await secretHash(app, userId);
    const live = async () => (await rows(app, 'SELECT consumed_at FROM password_recovery_tokens'))[0].consumed_at === null;

    const short = await completeRecovery(app, token, 'a'.repeat(14));
    expect(short.status).toBe(400);
    expect(short.body.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'newPassword', code: 'PASSWORD_TOO_SHORT' }] });
    const same = await completeRecovery(app, token, email);
    expect(same.body.error.details).toEqual([{ field: 'newPassword', code: 'PASSWORD_EQUALS_EMAIL' }]);
    const long = await completeRecovery(app, token, 'a'.repeat(129));
    expect(long.body.error.details).toEqual([{ field: 'newPassword', code: 'PASSWORD_TOO_LONG' }]);
    expect(await live()).toBe(true);

    const spy = vi.spyOn(passwordModule, 'hashPassword').mockRejectedValueOnce(new HashCapacityError());
    const full = await completeRecovery(app, token, NEW_PASSWORD);
    spy.mockRestore();
    expect(full.status).toBe(429);
    expect(Number(full.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await live()).toBe(true);
    expect(await secretHash(app, userId)).toBe(before);

    expect((await completeRecovery(app, token, NEW_PASSWORD)).status).toBe(204);
    expect(await verifyPassword(await secretHash(app, userId), NEW_PASSWORD)).toBe(true);
    expectNoSecrets(app, [token, NEW_PASSWORD, 'a'.repeat(14), email]);
  });
});
