import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TOKEN_TTL_S } from '../../src/recovery/tokens.ts';
import { createUser, startStack, type Stack } from './oidc-harness.ts';
import {
  checkToken, clearThrottle, createGatedMailer, ORIGIN_OF, post, recoverySuite, requestLink, requestToken, sha256,
  tokenFromMail,
} from './recovery-harness.ts';

// Un email nuevo por test: los usuarios de prueba no se borran entre tests.
let ANA = '';
beforeEach(() => { ANA = `ana.${randomBytes(4).toString('hex')}@example.com`; });
const PASSWORD = 'una-clave-de-prueba-larga';
const SUSP = 'suspendida@example.com';
const NOKEY = 'sinclave@example.com';
const HIGH = { RECOVERY_IP_LIMIT: '1000', RECOVERY_EMAIL_LIMIT: '1000' };

const rows = async (stack: Stack, sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];

// AUT-29-AC10: ni el token, ni el email, ni la contraseña aparecen en los logs capturados.
export const expectNoSecrets = (stack: Stack, secrets: string[]) => {
  const logs = stack.logs.raw().join('\n');
  for (const secret of secrets) expect(logs).not.toContain(secret);
};

describe('Pedir el link de recuperación (AUT-29 D2 a D5)', () => {
  const { stack, mailer } = recoverySuite({ env: HIGH });

  it('AUT-32-AC1: los frenos recovery_ip, recovery_email y recovery_verify_ip llevan el HMAC (no sha256) de la IP y el email', async () => {
    const app = stack();
    await createUser(app, { email: ANA, password: PASSWORD });
    await clearThrottle(app);
    expect((await requestLink(app, ANA)).status).toBe(202);
    expect((await checkToken(app, randomBytes(32).toString('base64url'))).status).toBe(400);
    const key = async (scope: string) =>
      (await rows(app, 'SELECT key_hash FROM login_throttle WHERE scope = $1', [scope])).map((r) => r.key_hash as Buffer);
    expect((await key('recovery_ip'))[0]!.equals(app.pii.ip('127.0.0.1'))).toBe(true);
    expect((await key('recovery_verify_ip'))[0]!.equals(app.pii.ip('127.0.0.1'))).toBe(true);
    expect((await key('recovery_email'))[0]!.equals(app.pii.email(ANA))).toBe(true);
    expect((await key('recovery_ip'))[0]!.equals(sha256('127.0.0.1'))).toBe(false);
    expect((await key('recovery_email'))[0]!.equals(sha256(ANA))).toBe(false);
  });

  it('AUT-29-AC2: cuenta activa -> 202, un token vivo con el SHA-256 del token del mail, link al origen del issuer y auditoría sent', async () => {
    const app = stack();
    const userId = await createUser(app, { email: ANA, password: PASSWORD });
    const res = await requestLink(app, ` ${ANA.toUpperCase()} `);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ data: { expiresInS: TOKEN_TTL_S } });
    expect(res.headers.get('cache-control')).toBe('no-store');

    await vi.waitFor(() => expect(mailer.sent).toHaveLength(1));
    const mail = mailer.sent[0]!;
    expect(mail.to).toBe(ANA);
    expect(mail.subject).toBe('Recuperá tu contraseña de NEXO');
    const link = mail.text.match(/https?:\/\/\S+#t=[A-Za-z0-9_-]{43}/)?.[0] ?? '';
    const origin = ORIGIN_OF(app).replace(/[.]/g, '\\.');
    expect(link).toMatch(new RegExp(`^${origin}/recuperar/nueva#t=[A-Za-z0-9_-]{43}$`));
    const token = link.split('#t=')[1]!;

    const tokens = await rows(app, 'SELECT user_id, token_hash, expires_at - created_at AS ttl FROM password_recovery_tokens');
    expect(tokens).toHaveLength(1);
    expect(tokens[0].user_id).toBe(userId);
    expect(Buffer.compare(tokens[0].token_hash, sha256(token))).toBe(0);
    expect(tokens[0].ttl).toEqual({ minutes: 30 });

    // El token en claro no está en ninguna tabla (ni en la auditoría).
    for (const { tablename } of await rows(app, "SELECT tablename FROM pg_tables WHERE schemaname = 'public'")) {
      const hit = await rows(app, `SELECT count(*)::int AS n FROM "${tablename}" t WHERE t::text LIKE '%' || $1 || '%'`, [token]);
      expect(hit[0].n, tablename).toBe(0);
    }
    const audit = await rows(app, "SELECT actor_user_id, metadata FROM audit_events WHERE action = 'auth.recovery.requested'");
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_user_id).toBe(userId);
    expect(audit[0].metadata).toEqual({ emailHash: app.pii.auditEmail(ANA), reason: 'sent' });
    expectNoSecrets(app, [token, ANA, PASSWORD]);
  });

  it('AUT-29-AC2: un segundo pedido invalida el primero (también si ya había vencido sin invalidar)', async () => {
    const app = stack();
    await createUser(app, { email: ANA, password: PASSWORD });
    const first = await requestToken(app, mailer, ANA);
    await clearThrottle(app);
    const second = await requestToken(app, mailer, ANA);
    expect(second).not.toBe(first);
    expect((await checkToken(app, first)).status).toBe(400);
    expect((await checkToken(app, second)).status).toBe(200);
    const live = await rows(app, 'SELECT count(*)::int AS n FROM password_recovery_tokens WHERE invalidated_at IS NULL AND consumed_at IS NULL');
    expect(live[0].n).toBe(1);

    // Vencido pero sin invalidar: el índice único parcial no mira expires_at, así que el pedido nuevo tiene que invalidarlo.
    await app.db.query(
      "UPDATE password_recovery_tokens SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE invalidated_at IS NULL",
    );
    await clearThrottle(app);
    const third = await requestToken(app, mailer, ANA);
    expect(third).not.toBe(second);
    const old = await rows(app, 'SELECT invalidated_at FROM password_recovery_tokens WHERE token_hash = $1', [sha256(second)]);
    expect(old[0].invalidated_at).not.toBeNull();
    expect((await checkToken(app, third)).status).toBe(200);
  });

  it('AUT-29-AC3: email inexistente, suspendido, sin credencial y frenado dan el mismo 202, sin token ni mail, con su reason', async () => {
    const app = stack();
    await createUser(app, { email: ANA, password: PASSWORD });
    await createUser(app, { email: SUSP, password: PASSWORD, status: 'suspended' });
    await createUser(app, { email: NOKEY });
    const baseline = await requestLink(app, `x${ANA}`);
    expect(baseline.status).toBe(202);

    const kept = await requestToken(app, mailer, ANA); // gasta el freno de ANA y deja un token válido
    mailer.clear();
    const cases: [string, string][] = [
      [`y${ANA}`, 'unknown_email'],
      [SUSP, 'suspended'],
      [NOKEY, 'no_credential'],
      [ANA, 'throttled'],
    ];
    // Con el límite alto el freno de ANA no corta solo: se lo agota a mano para que el pedido quede frenado.
    await app.db.query("DELETE FROM login_throttle WHERE scope = 'recovery_email'");
    await app.db.query(
      "INSERT INTO login_throttle (scope, key_hash, tat) VALUES ('recovery_email', $1, now() + interval '1 hour')",
      [app.pii.email(ANA)],
    );
    for (const [email, reason] of cases) {
      const res = await requestLink(app, email);
      expect(res.status, email).toBe(202);
      expect(res.body, email).toEqual(baseline.body);
      const audit = await rows(app, "SELECT metadata FROM audit_events WHERE action = 'auth.recovery.requested' AND metadata->>'emailHash' = $1 ORDER BY id DESC LIMIT 1", [app.pii.auditEmail(email)]);
      expect(audit[0].metadata.reason, email).toBe(reason);
    }
    expect(mailer.started()).toBe(0);
    expect(mailer.sent).toHaveLength(0);
    expect((await rows(app, 'SELECT count(*)::int AS n FROM password_recovery_tokens'))[0].n).toBe(1);
    // El token válido anterior sigue valiendo: el pedido frenado no lo invalidó.
    expect((await checkToken(app, kept)).status).toBe(200);
    expectNoSecrets(app, [kept, ANA, SUSP]);
  });

  it('AUT-29-AC9: con Host y X-Forwarded-Host ajenos el link sale con el origen de OIDC_ISSUER', async () => {
    const app = stack();
    await createUser(app, { email: ANA, password: PASSWORD });
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        `${app.baseUrl}/v1/portal/password-recovery-requests`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json', origin: ORIGIN_OF(app), host: 'evil.example',
            'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https',
          },
        },
        (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ email: ANA }));
    });
    expect(status).toBe(202);
    await vi.waitFor(() => expect(mailer.sent).toHaveLength(1));
    expect(mailer.sent[0]!.text).toContain(`${ORIGIN_OF(app)}/recuperar/nueva#t=`);
    expect(mailer.sent[0]!.text).not.toContain('evil.example');
  });

  it('AUT-29-D3: Origin distinto 403; email con mala forma 400 EMAIL_INVALID; body con campo extra 400', async () => {
    const app = stack();
    expect((await post(app, '/password-recovery-requests', { email: ANA }, { origin: 'https://evil.example' })).status).toBe(403);
    const bad = await requestLink(app, 'no-es-un-email');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'email', code: 'EMAIL_INVALID' }] });
    expect((await post(app, '/password-recovery-requests', { email: ANA, extra: 1 })).status).toBe(400);
  });

  it('AUT-29-AC11: con el envío fallando, el pedido da 202, queda recovery.mail_failed, se borra el freno y el re-pedido sí manda', async () => {
    const app = stack();
    await createUser(app, { email: ANA, password: PASSWORD });
    await app.db.query('TRUNCATE login_throttle');
    mailer.failNext(1);
    expect((await requestLink(app, ANA)).status).toBe(202);
    await vi.waitFor(() => {
      expect(app.logs.lines().some((line) => line.msg === 'recovery.mail_failed')).toBe(true);
    });
    await vi.waitFor(async () => {
      expect((await rows(app, "SELECT 1 FROM login_throttle WHERE scope = 'recovery_email' AND key_hash = $1", [app.pii.email(ANA)]))).toHaveLength(0);
    });
    expect(mailer.sent).toHaveLength(0);
    const firstHash = (await rows(app, 'SELECT token_hash FROM password_recovery_tokens'))[0].token_hash;

    expect((await requestLink(app, ANA)).status).toBe(202);
    await vi.waitFor(() => expect(mailer.sent).toHaveLength(1));
    const invalidated = await rows(app, 'SELECT invalidated_at FROM password_recovery_tokens WHERE token_hash = $1', [firstHash]);
    expect(invalidated[0].invalidated_at).not.toBeNull();
    expect((await checkToken(app, tokenFromMail(mailer, ANA))).status).toBe(200);
    const failedLog = app.logs.lines().find((line) => line.msg === 'recovery.mail_failed');
    expect(JSON.stringify(failedLog)).not.toContain(ANA);
    expect(failedLog?.mailError).toEqual({});
    expectNoSecrets(app, [ANA, tokenFromMail(mailer, ANA)]);
  });
});

describe('Clasificación del fallo de envío (AUT-29 ajuste post-revisión)', () => {
  const { stack, mailer } = recoverySuite({ env: HIGH });

  it('AUT-29-D4: recovery.mail_failed loguea solo errCode (error.code) y responseCode, nunca el mensaje', async () => {
    const app = stack();
    await createUser(app, { email: ANA, password: PASSWORD });
    mailer.failNext(1, Object.assign(new Error(`rechazó ${ANA} en smtp://usuario:clave@host`), { code: 'EENVELOPE', responseCode: 550 }));
    expect((await requestLink(app, ANA)).status).toBe(202);
    await vi.waitFor(() => expect(app.logs.lines().some((line) => line.msg === 'recovery.mail_failed')).toBe(true));
    const line = app.logs.lines().find((l) => l.msg === 'recovery.mail_failed');
    expect(line?.mailError).toEqual({ errCode: 'EENVELOPE', responseCode: 550 });
    const logs = app.logs.raw().join(' ');
    expect(logs).not.toContain(ANA);
    expect(logs).not.toContain('usuario:clave');
  });
});

describe('Frenos del pedido (AUT-29 D3 y D6)', () => {
  const { stack } = recoverySuite();

  it('AUT-29-AC5: el 4.º pedido de la misma IP en la hora da 429 con Retry-After 1..1200, aunque no haya cuenta; otra IP pasa', async () => {
    const app = stack();
    for (let i = 0; i < 3; i++) {
      expect((await requestLink(app, `fantasma${i}@example.com`)).status).toBe(202);
    }
    const blocked = await requestLink(app, 'fantasma9@example.com');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    const retry = Number(blocked.headers.get('retry-after'));
    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(1200);
    expect((await requestLink(app, 'fantasma8@example.com', { 'x-forwarded-for': '203.0.113.9' })).status).toBe(202);
  });

  it('AUT-29-AC5: 31 check desde una IP en 15 min -> el 31.º da 429; otra IP pasa', async () => {
    const app = stack();
    const token = 'A'.repeat(43);
    for (let i = 0; i < 30; i++) {
      expect((await checkToken(app, token)).status, `check ${i + 1}`).toBe(400);
    }
    const blocked = await checkToken(app, token);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const other = await post(app, '/password-recoveries/check', { token }, { 'x-forwarded-for': '203.0.113.10' });
    expect(other.status).toBe(400);
  });
});

describe('Cierre del servidor con envíos en curso (AUT-29 D4)', () => {
  it('AUT-29-D4: app.close() espera el envío pendiente y el handler diferido no deja rechazos ni queries tardías', async () => {
    const mailer = createGatedMailer();
    const app = await startStack({ env: HIGH, mailer });
    try {
      await createUser(app, { email: ANA, password: PASSWORD });
      mailer.closeGate();
      expect((await requestLink(app, ANA)).status).toBe(202);
      expect(mailer.started()).toBe(1);

      let closed = false;
      const closing = app.app.close().then(() => { closed = true; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(closed).toBe(false); // el envío sigue pendiente: close espera

      mailer.failNext(1); // al abrir la compuerta el envío falla: log + borrado del freno, todo antes de cerrar la base
      mailer.openGate();
      await closing;
      expect(closed).toBe(true);
      expect(app.logs.lines().some((line) => line.msg === 'recovery.mail_failed')).toBe(true);
      expect(app.logs.lines().some((line) => line.msg === 'recovery.mail_cleanup_failed')).toBe(false);
      expect(await rows(app, "SELECT 1 FROM login_throttle WHERE scope = 'recovery_email'")).toHaveLength(0);
    } finally {
      mailer.openGate();
      await app.close();
    }
  });
});
