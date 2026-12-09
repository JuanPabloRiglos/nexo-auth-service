import { describe, expect, it, vi } from 'vitest';
import { Browser, EMAIL, runAuthorization, TENANT_ID } from './oidc-harness.ts';
import { codeFromMail, raceVerifications, signupSuite, startSignup, wrongCode } from './signup-harness.ts';

describe('Verificar código de registro', () => {
  const stack = signupSuite();

  const issue = async (email: string, browser?: Browser) => {
    const app = stack();
    const flow = await startSignup(app, browser);
    expect((await flow.post('', { email })).status).toBe(202);
    return { ...flow, code: codeFromMail(app.mailer, email) };
  };

  const attempts = async (uid: string) =>
    (await stack().db.query<{ attempts: number }>(
      'SELECT attempts FROM signup_challenges WHERE interaction_uid = $1', [uid],
    )).rows[0]?.attempts;

  it('AUT-15-AC3: formato inválido no reserva intento ni cupo; 5 fallos agotan el desafío', async () => {
    const flow = await issue('attempts@example.com');
    const invalid = await flow.post('/verify', { code: '123 456' });
    expect(invalid.body.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'code' }] });
    expect(await attempts(flow.interactionId)).toBe(0);
    expect((await stack().db.query("SELECT scope FROM login_throttle WHERE scope = 'signup_verify_email'")).rowCount).toBe(0);
    for (const attemptsLeft of [4, 3, 2, 1]) {
      const result = await flow.post('/verify', { code: wrongCode(flow.code) });
      expect(result.status).toBe(400);
      expect(result.body.error).toMatchObject({
        code: 'CODE_INVALID', details: [{ field: 'code', code: 'CODE_INVALID', attemptsLeft }],
      });
    }
    expect((await flow.post('/verify', { code: wrongCode(flow.code) })).body.error?.code).toBe('CODE_EXPIRED');
    expect((await flow.post('/verify', { code: flow.code })).body.error?.code).toBe('CODE_EXPIRED');
    expect(await attempts(flow.interactionId)).toBe(5);
  });

  it('AUT-15-AC3: a los 601 s vence el desafío; a los 1801 s la interacción da 404', async () => {
    const base = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: base });
    const flow = await issue('expires@example.com');
    vi.setSystemTime(base + 601_000);
    const expired = await flow.post('/verify', { code: flow.code });
    expect(expired.status).toBe(400);
    expect(expired.body.error?.code).toBe('CODE_EXPIRED');
    expect(await attempts(flow.interactionId)).toBe(0);
    vi.setSystemTime(base + 1_801_000);
    expect((await flow.post('/verify', { code: flow.code })).status).toBe(404);
  });

  it('AUT-15-AC2: el código reemplazado por reenvío da CODE_EXPIRED y el vigente verifica', async () => {
    const base = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: base });
    const email = 'resend@example.com';
    const flow = await issue(email);
    vi.setSystemTime(base + 60_000);
    expect((await flow.post('', { email })).status).toBe(202);
    const current = codeFromMail(stack().mailer, email);
    expect(current).not.toBe(flow.code);
    expect((await flow.post('/verify', { code: flow.code })).body.error?.code).toBe('CODE_EXPIRED');
    expect((await flow.post('/verify', { code: current })).body.data).toEqual({ next: 'profile' });
  });

  it('AUT-15-AC3: diez pedidos simultáneos reservan como máximo cinco intentos', async () => {
    const flow = await issue('concurrent-wrong@example.com');
    const results = await Promise.all(Array.from({ length: 10 }, () => flow.post('/verify', { code: wrongCode(flow.code) })));
    expect(results.map((r) => r.body.error?.code ?? '').sort((a, b) => a.localeCompare(b))).toEqual([
      ...Array<string>(6).fill('CODE_EXPIRED'), ...Array<string>(4).fill('CODE_INVALID'),
    ]);
    const remaining = results.flatMap((r) => r.body.error?.details?.map((d) => d.attemptsLeft ?? 0) ?? []);
    expect(remaining.sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect(await attempts(flow.interactionId)).toBe(5);
  });

  it('AUT-15-AC3: un solo verify correcto avanza en carrera y en el reintento', async () => {
    const flow = await issue(EMAIL);
    const results = await Promise.all([flow.post('/verify', { code: flow.code }), flow.post('/verify', { code: flow.code })]);
    expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 400]);
    expect(results.find((r) => r.status === 400)?.body.error?.code).toBe('CODE_EXPIRED');
    expect(results.find((r) => r.status === 200)?.body.data?.next).toBe('continue');
    expect((await flow.post('/verify', { code: flow.code })).body.error?.code).toBe('CODE_EXPIRED');
    expect((await stack().db.query("SELECT id FROM audit_events WHERE action = 'auth.signup.app_linked'")).rowCount).toBe(1);
  });

  it('AUT-15-AC3: dos códigos correctos concurrentes para un email nuevo abren un solo perfil', async () => {
    const flow = await issue('concurrent-new-profile@example.com');
    const results = await raceVerifications(flow, flow.code, 'after-reserve');

    expect(results.map((result) => result.status).sort((a, b) => a - b)).toEqual([200, 400]);
    expect(results.find((result) => result.status === 200)?.body.data).toEqual({ next: 'profile' });
    expect(results.find((result) => result.status === 400)?.body.error?.code).toBe('CODE_EXPIRED');
    expect(await attempts(flow.interactionId)).toBe(2);
  });

  it('AUT-15-AC3: el límite diario sigue al email entre interacciones y el 429 no reserva', async () => {
    const email = 'verify-limit@example.com';
    const flows = [await issue(email), await issue(email), await issue(email)];
    for (const [index, flow] of flows.entries()) {
      const n = index < 2 ? 5 : 1;
      for (let i = 0; i < n; i++) {
        const result = await flow.post('/verify', { code: wrongCode(flow.code) });
        expect(result.status).toBe(index < 2 ? 400 : 429);
        if (index === 2) expect(Number(result.headers.get('retry-after'))).toBeGreaterThan(900);
      }
    }
    expect(await attempts(flows[2]!.interactionId)).toBe(0);
  });

  it('AUT-15-AC5: vincula Brújula a una cuenta de Forja y conserva su contraseña', async () => {
    const app = stack();
    const before = await app.db.query('SELECT secret_hash FROM credentials WHERE user_id = $1', [app.userId]);
    await app.db.query('DELETE FROM application_accesses WHERE application_id = $1', [app.applicationId]);
    const forja = (await app.db.query<{ id: string }>(
      "INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'forja', 'Forja') RETURNING id", [TENANT_ID],
    )).rows[0]!.id;
    try {
      await app.db.query(
        "INSERT INTO oauth_clients (application_id, client_id, client_type) VALUES ($1, 'forja-test', 'public')",
        [forja],
      );
      await app.db.query(
        'INSERT INTO application_accesses (tenant_id, membership_id, application_id) SELECT tenant_id, id, $1 FROM memberships WHERE user_id = $2',
        [forja, app.userId],
      );
      const flow = await issue(EMAIL);
      const result = await flow.post('/verify', { code: flow.code });
      expect(result.status).toBe(200);
      expect(result.body.data).toMatchObject({
        next: 'continue', account: { access: 'granted', addedApp: 'Brújula', otherApps: ['Forja'] },
      });
      const end = await flow.browser.follow(app.baseUrl + result.body.data!.continuation);
      expect(end.callback?.searchParams.get('code')).toBeTruthy();
      expect((await app.db.query('SELECT secret_hash FROM credentials WHERE user_id = $1', [app.userId])).rows).toEqual(before.rows);
      const second = await issue(EMAIL);
      expect((await second.post('/verify', { code: second.code })).body.data?.account).toEqual({
        access: 'granted', addedApp: null, otherApps: ['Forja'],
      });
    } finally {
      await app.db.query('DELETE FROM application_accesses WHERE application_id = $1', [forja]);
      await app.db.query('DELETE FROM oauth_clients WHERE application_id = $1', [forja]);
      await app.db.query('DELETE FROM applications WHERE id = $1', [forja]);
      await app.db.query(
        'INSERT INTO application_accesses (tenant_id, membership_id, application_id) SELECT tenant_id, id, $1 FROM memberships WHERE user_id = $2 ON CONFLICT DO NOTHING',
        [app.applicationId, app.userId],
      );
    }
  });

  it.each(['access', 'membership'])('AUT-15-AC5: respeta %s suspendido sin reactivarlo', async (kind) => {
    const app = stack();
    const flow = await issue(EMAIL);
    if (kind === 'access') await app.db.query("UPDATE application_accesses SET status = 'suspended'");
    else {
      await app.db.query('DELETE FROM application_accesses');
      await app.db.query("UPDATE memberships SET status = 'suspended'");
    }
    try {
      const result = await flow.post('/verify', { code: flow.code });
      expect(result.status).toBe(200);
      // AUT-22 D5: el motivo (`blocked`) lo prueba el caso AUT-22-AC5 de abajo; acá solo la forma de AUT-15.
      expect(result.body.data?.account).toMatchObject({ access: 'denied', addedApp: null, otherApps: [] });
      const end = await flow.browser.follow(app.baseUrl + result.body.data!.continuation);
      expect(end.callback?.searchParams.get('error')).toBe('access_denied');
      const { rows } = await app.db.query('SELECT status FROM application_accesses');
      expect(rows).toEqual(kind === 'access' ? [{ status: 'suspended' }] : []);
    } finally {
      await app.db.query("UPDATE memberships SET status = 'active'");
      await app.db.query("UPDATE application_accesses SET status = 'active'");
      await app.db.query(
        'INSERT INTO application_accesses (tenant_id, membership_id, application_id) SELECT tenant_id, id, $1 FROM memberships WHERE user_id = $2 ON CONFLICT DO NOTHING',
        [app.applicationId, app.userId],
      );
    }
  });

  it('AUT-22-AC5: cuenta existente con acceso suspendido -> reason blocked, addedApp null y otherApps vacío', async () => {
    const app = stack();
    const flow = await issue(EMAIL);
    await app.db.query("UPDATE application_accesses SET status = 'suspended'");
    try {
      const result = await flow.post('/verify', { code: flow.code });
      expect(result.status).toBe(200);
      expect(result.body.data?.next).toBe('continue');
      expect(result.body.data?.account).toEqual({ access: 'denied', reason: 'blocked', addedApp: null, otherApps: [] });
    } finally {
      await app.db.query("UPDATE application_accesses SET status = 'active'");
    }
  });

  it('AUT-22-AC5: con la Membership suspendida (sin acceso) no hay reason', async () => {
    const app = stack();
    const flow = await issue(EMAIL);
    await app.db.query('DELETE FROM application_accesses');
    await app.db.query("UPDATE memberships SET status = 'suspended'");
    try {
      const result = await flow.post('/verify', { code: flow.code });
      expect(result.body.data?.account).toEqual({ access: 'denied', addedApp: null, otherApps: [] });
    } finally {
      await app.db.query("UPDATE memberships SET status = 'active'");
      await app.db.query(
        'INSERT INTO application_accesses (tenant_id, membership_id, application_id) SELECT tenant_id, id, $1 FROM memberships WHERE user_id = $2 ON CONFLICT DO NOTHING',
        [app.applicationId, app.userId],
      );
    }
  });

  it('AUT-22-AC5: con el código incorrecto y el acceso suspendido, el error de siempre sin reason', async () => {
    const app = stack();
    const flow = await issue(EMAIL);
    await app.db.query("UPDATE application_accesses SET status = 'suspended'");
    try {
      const result = await flow.post('/verify', { code: wrongCode(flow.code) });
      expect(result.status).toBe(400);
      expect(result.body.error?.code).toBe('CODE_INVALID');
      expect(JSON.stringify(result.body)).not.toContain('reason');
      expect(JSON.stringify(result.body)).not.toContain('blocked');
    } finally {
      await app.db.query("UPDATE application_accesses SET status = 'active'");
    }
  });

  it('AUT-15-AC5: un usuario suspendido consume el código sin obtener acceso', async () => {
    const app = stack();
    await app.db.query("UPDATE users SET status = 'suspended' WHERE id = $1", [app.userId]);
    try {
      const flow = await issue(EMAIL);
      expect(app.mailer.sent.at(-1)?.text).toContain('Ya tenés una cuenta Nexo');
      const result = await flow.post('/verify', { code: flow.code });
      expect(result.status).toBe(403);
      expect(result.body.error?.code).toBe('ACCOUNT_UNAVAILABLE');
      expect((await flow.post('/verify', { code: flow.code })).body.error?.code).toBe('CODE_EXPIRED');
      expect((await app.db.query("SELECT id FROM audit_events WHERE action = 'auth.signup.app_linked'")).rowCount).toBe(0);
    } finally {
      await app.db.query("UPDATE users SET status = 'active' WHERE id = $1", [app.userId]);
    }
  });

  it('AUT-15-AC5: si la app se cierra antes de verificar, no se verifica ni se vincula', async () => {
    const app = stack();
    const flow = await issue(EMAIL);
    await app.db.query('UPDATE applications SET self_signup = false');
    try {
      const result = await flow.post('/verify', { code: flow.code });
      expect(result.status).toBe(403);
      expect(result.body.error?.code).toBe('SIGNUP_CLOSED');
      expect((await app.db.query('SELECT verified_at FROM signup_challenges')).rows).toEqual([{ verified_at: null }]);
      expect((await app.db.query("SELECT id FROM audit_events WHERE action = 'auth.signup.app_linked'")).rowCount).toBe(0);
    } finally {
      await app.db.query('UPDATE applications SET self_signup = true');
    }
  });

  it('AUT-15-AC5: vuelve a consultar la política dentro de la transacción de vínculo', async () => {
    const app = stack();
    const flow = await issue(EMAIL);
    await app.db.query(`
      CREATE FUNCTION test_close_signup() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE applications SET self_signup = false WHERE id = NEW.application_id;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_close_signup BEFORE UPDATE OF verified_at ON signup_challenges
      FOR EACH ROW EXECUTE FUNCTION test_close_signup()
    `);
    try {
      const result = await flow.post('/verify', { code: flow.code });
      expect(result.status).toBe(403);
      expect(result.body.error?.code).toBe('SIGNUP_CLOSED');
      expect((await app.db.query('SELECT verified_at, consumed_at FROM signup_challenges')).rows)
        .toEqual([{ verified_at: null, consumed_at: null }]);
      expect((await app.db.query("SELECT id FROM audit_events WHERE action = 'auth.signup.app_linked'")).rowCount).toBe(0);
    } finally {
      await app.db.query('DROP TRIGGER test_close_signup ON signup_challenges; DROP FUNCTION test_close_signup()');
    }
  });

  it('AUT-15-AC5: el provider pide cerrar la sesión anterior cuando el código corresponde a otra persona', async () => {
    const app = stack();
    const browser = new Browser();
    expect((await runAuthorization(app, browser)).code).toBeTruthy();
    const user = (await app.db.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0]!.id;
    const email = 'other-session@example.com';
    try {
      await app.db.query('INSERT INTO user_emails (user_id, email_normalized, is_primary) VALUES ($1, $2, true)', [user, email]);
      const flow = await issue(email, browser);
      const result = await flow.post('/verify', { code: flow.code });
      expect(result.status).toBe(200);
      const next = await browser.follow(app.baseUrl + result.body.data!.continuation);
      expect(next.callback).toBeUndefined();
      expect(next.res?.status).toBe(200);
      expect(next.res?.headers.get('content-type')).toContain('text/html');
      expect(await next.res?.text()).toMatch(/<form[^>]+(?:logout|session\/end)/i);
    } finally {
      await app.db.query('DELETE FROM audit_events WHERE actor_user_id = $1', [user]);
      await app.db.query('DELETE FROM application_accesses WHERE membership_id IN (SELECT id FROM memberships WHERE user_id = $1)', [user]);
      await app.db.query('DELETE FROM memberships WHERE user_id = $1', [user]);
      await app.db.query('DELETE FROM user_emails WHERE user_id = $1', [user]);
      await app.db.query('DELETE FROM users WHERE id = $1', [user]);
    }
  });
});
