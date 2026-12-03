import { describe, expect, it, vi } from 'vitest';
import { emailDigest } from '../../src/identity/email.ts';
import { CLIENT_ID, EMAIL } from './oidc-harness.ts';
import { codeFromMail, raceVerifications, signupSuite, startSignup, wrongCode } from './signup-harness.ts';

describe('Auditoría del registro', () => {
  const stack = signupSuite();

  it('AUT-15-AC6: audita solicitud, fallo, alta y vínculo sin datos sensibles; el 429 no audita', async () => {
    const app = stack();
    const fresh = 'audit-fresh@example.com';
    const name = 'Nombre privado de prueba';
    const password = 'contraseña privada de prueba';
    const flow = await startSignup(app);
    expect((await flow.post('', { email: fresh })).status).toBe(202);
    expect((await flow.post('', { email: fresh })).status).toBe(429);
    const newCode = codeFromMail(app.mailer, fresh);
    const wrong = wrongCode(newCode);
    expect((await flow.post('/verify', { code: wrong })).body.error?.code).toBe('CODE_INVALID');
    expect((await flow.post('/verify', { code: newCode })).body.data?.next).toBe('profile');
    expect((await flow.post('/complete', { name, password })).status).toBe(200);

    const existing = await startSignup(app);
    expect((await existing.post('', { email: EMAIL })).status).toBe(202);
    const existingCode = codeFromMail(app.mailer, EMAIL);
    expect((await existing.post('/verify', { code: existingCode })).body.data?.next).toBe('continue');

    const { rows } = await app.db.query<{ action: string; metadata: Record<string, unknown> }>(
      'SELECT * FROM audit_events ORDER BY occurred_at, id',
    );
    const meta = (email: string, extra = {}) => ({
      emailHash: emailDigest(email).toString('hex'), clientId: CLIENT_ID, ...extra,
    });
    expect(rows.map(({ action, metadata }) => [action, metadata])).toEqual([
      ['auth.signup.code_requested', meta(fresh, { accountExists: false })],
      ['auth.signup.code_failed', meta(fresh, { reason: 'mismatch' })],
      ['auth.signup.account_created', meta(fresh)],
      ['auth.signup.code_requested', meta(EMAIL, { accountExists: true })],
      ['auth.signup.app_linked', meta(EMAIL, { addedAccess: false })],
    ]);
    const captured = JSON.stringify(rows) + app.logs.raw().join('\n');
    for (const secret of [fresh, EMAIL, name, password, newCode, existingCode, flow.interactionId, existing.interactionId]) {
      expect(captured).not.toContain(secret);
    }
  });

  const expectFailureAudit = async (requestId: string | null, email: string, reason: string, actor: string | null = null) => {
    expect(requestId).toBeTruthy();
    const { rows } = await stack().db.query(
      'SELECT actor_user_id, metadata FROM audit_events WHERE action = $1 AND request_id = $2',
      ['auth.signup.code_failed', requestId],
    );
    expect(rows).toEqual([{
      actor_user_id: actor,
      metadata: { clientId: CLIENT_ID, emailHash: emailDigest(email).toString('hex'), reason },
    }]);
  };

  it('AUT-15-AC6: audita expired al verificar un desafío vencido', async () => {
    const base = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: base });
    const app = stack();
    const email = 'audit-expired@example.com';
    const flow = await startSignup(app);
    expect((await flow.post('', { email })).status).toBe(202);

    vi.setSystemTime(base + 601_000);
    const expired = await flow.post('/verify', { code: codeFromMail(app.mailer, email) });
    expect(expired).toMatchObject({ status: 400, body: { error: { code: 'CODE_EXPIRED' } } });
    await expectFailureAudit(expired.headers.get('x-request-id'), email, 'expired');
  });

  it('AUT-15-AC6: audita exhausted para el quinto fallo y la reserva concurrente que perdió', async () => {
    const app = stack();
    const email = 'audit-exhausted-race@example.com';
    const flow = await startSignup(app);
    expect((await flow.post('', { email })).status).toBe(202);
    const code = wrongCode(codeFromMail(app.mailer, email));
    for (const attemptsLeft of [4, 3, 2, 1]) {
      const result = await flow.post('/verify', { code });
      expect(result.body.error?.details).toEqual([{ field: 'code', code: 'CODE_INVALID', attemptsLeft }]);
    }

    const results = await raceVerifications(flow, code, 'before-reserve');
    for (const result of results) {
      expect(result).toMatchObject({ status: 400, body: { error: { code: 'CODE_EXPIRED' } } });
      await expectFailureAudit(result.headers.get('x-request-id'), email, 'exhausted');
    }
  });

  it('AUT-15-AC6: audita suspended con el actor cuando el código correcto corresponde a un usuario suspendido', async () => {
    const app = stack();
    await app.db.query("UPDATE users SET status = 'suspended' WHERE id = $1", [app.userId]);
    try {
      const flow = await startSignup(app);
      expect((await flow.post('', { email: EMAIL })).status).toBe(202);
      const denied = await flow.post('/verify', { code: codeFromMail(app.mailer, EMAIL) });
      expect(denied).toMatchObject({ status: 403, body: { error: { code: 'ACCOUNT_UNAVAILABLE' } } });
      await expectFailureAudit(denied.headers.get('x-request-id'), EMAIL, 'suspended', app.userId);
    } finally {
      await app.db.query("UPDATE users SET status = 'active' WHERE id = $1", [app.userId]);
    }
  });

  it('AUT-15-AC6: el fallo de SMTP audita la solicitud y omite destinatario, código y causa del log', async () => {
    const app = stack();
    const email = 'audit-smtp@example.com';
    const cause = 'detalle privado del transporte SMTP';
    const send = vi.spyOn(app.mailer, 'send').mockRejectedValueOnce(new Error(cause));
    try {
      const flow = await startSignup(app);
      expect((await flow.post('', { email })).status).toBe(202);
      const [{ text }] = send.mock.calls[0]!;
      const code = text.match(/ es: ([0-9]{3}) ([0-9]{3})\./)?.[0];
      expect(code).toBeDefined();
      const warning = app.logs.lines().find((line) => line.msg === 'signup.mail_failed');
      expect(warning).toBeDefined();
      const serialized = JSON.stringify(warning);
      for (const sensitive of [email, text, code!, cause]) expect(serialized).not.toContain(sensitive);
      expect((await app.db.query("SELECT id FROM audit_events WHERE action = 'auth.signup.code_requested'")).rowCount).toBe(1);
    } finally {
      send.mockRestore();
    }
  });
});
