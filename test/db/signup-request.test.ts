import { describe, expect, it, vi } from 'vitest';
import { EMAIL } from './oidc-harness.ts';
import { signupSuite, startSignup } from './signup-harness.ts';

describe('Pedir código de registro', () => {
  const stack = signupSuite();

  it('AUT-15-AC2: la respuesta es idéntica y el correo usa el template correspondiente', async () => {
    const app = stack();
    const fresh = await (await startSignup(app)).post('', { email: ' Fresh@EXAMPLE.com ' });
    const existing = await (await startSignup(app)).post('', { email: EMAIL });
    const publicHeaders = (headers: Headers) =>
      Object.fromEntries(Array.from(headers).filter(([key]) => key !== 'x-request-id' && key !== 'date'));
    expect(fresh.status).toBe(202);
    expect(existing.status).toBe(202);
    expect(publicHeaders(fresh.headers)).toEqual(publicHeaders(existing.headers));
    expect(fresh.body).toEqual({ data: { expiresInS: 600, resendAfterS: 60 } });
    expect(existing.body).toEqual(fresh.body);
    expect(app.mailer.sent.map(({ to, subject }) => [to, subject])).toEqual([
      ['fresh@example.com', 'Tu código para crear tu cuenta Nexo'],
      [EMAIL, 'Tu código para entrar a Brújula con Nexo'],
    ]);
  });

  it('AUT-15-AC2: el reenvío al mismo email espera 60 s; corregir el email supersede inmediatamente', async () => {
    const app = stack();
    const flow = await startSignup(app);
    const base = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: base });
    expect((await flow.post('', { email: 'typo@example.com' })).status).toBe(202);
    const throttled = await flow.post('', { email: ' TYPO@EXAMPLE.COM ' });
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get('retry-after')).toBe('60');
    const corrected = 'corrected@example.com';
    expect((await flow.post('', { email: corrected })).status).toBe(202);
    vi.setSystemTime(base + 60_000);
    expect((await flow.post('', { email: corrected })).status).toBe(202);
    const { rows } = await app.db.query(
      'SELECT email_normalized, superseded_at IS NOT NULL AS superseded FROM signup_challenges ORDER BY created_at, id',
    );
    expect(rows).toEqual([
      { email_normalized: 'typo@example.com', superseded: true },
      { email_normalized: corrected, superseded: true },
      { email_normalized: corrected, superseded: false },
    ]);
  });

  it('AUT-15-AC2: 4.º pedido por email da 429 sin desafío nuevo, correo ni auditoría', async () => {
    const app = stack();
    for (let i = 0; i < 4; i++) {
      const result = await (await startSignup(app)).post('', { email: 'rate@example.com' });
      expect(result.status).toBe(i < 3 ? 202 : 429);
    }
    expect(app.mailer.sent).toHaveLength(3);
    expect((await app.db.query('SELECT id FROM signup_challenges')).rowCount).toBe(3);
    expect((await app.db.query('SELECT id FROM audit_events')).rowCount).toBe(3);
  });

  it('AUT-15-AC2: dos solicitudes simultáneas al mismo email emiten un solo desafío', async () => {
    const app = stack();
    const flow = await startSignup(app);
    const email = 'concurrent-request@example.com';
    const results = await Promise.all([flow.post('', { email }), flow.post('', { email })]);
    expect(results.map((result) => result.status).sort((a, b) => a - b)).toEqual([202, 429]);
    expect(app.mailer.sent).toHaveLength(1);
    expect((await app.db.query('SELECT id FROM signup_challenges')).rowCount).toBe(1);
  });

  it('AUT-15-AC2: app cerrada, origen inválido, interacción ajena y email inválido no generan desafío', async () => {
    const app = stack();
    const flow = await startSignup(app);
    const email = 'closed@example.com';
    expect((await flow.post('', { email }, null)).status).toBe(403);
    expect((await flow.post('', { email, interactionId: 'other' })).status).toBe(404);
    expect((await flow.post('', { email: 'bad address' })).body.error?.details).toEqual([{ field: 'email', code: 'EMAIL_INVALID' }]);
    await app.db.query('UPDATE applications SET self_signup = false');
    try {
      const closed = await flow.post('', { email });
      expect(closed.status).toBe(403);
      expect(closed.body.error?.code).toBe('SIGNUP_CLOSED');
      expect(app.mailer.sent).toHaveLength(0);
      expect((await app.db.query('SELECT id FROM signup_challenges')).rowCount).toBe(0);
    } finally {
      await app.db.query('UPDATE applications SET self_signup = true');
    }
  });

  it('AUT-15-AC2: espera al mailer y responde 202 si el transporte falla', async () => {
    const app = stack();
    const email = 'smtp-failure@example.com';
    const flow = await startSignup(app);
    const send = vi.spyOn(app.mailer, 'send').mockImplementationOnce(async () => {
      expect((await app.db.query('SELECT id FROM signup_challenges')).rowCount).toBe(1);
      throw new Error('smtp-failure-secret');
    });
    try {
      expect((await flow.post('', { email })).status).toBe(202);
      expect(send).toHaveBeenCalledTimes(1);
      expect(app.logs.raw().join(' ')).toContain('signup.mail_failed');
      expect(app.logs.raw().join(' ')).not.toContain(email);
      expect(app.logs.raw().join(' ')).not.toContain('smtp-failure-secret');
    } finally {
      send.mockRestore();
    }
  });
});
