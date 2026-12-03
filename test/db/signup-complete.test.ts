import { decodeJwt } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { verifyPassword } from '../../src/identity/password.ts';
import { exchangeCode, runAuthorization } from './oidc-harness.ts';
import { codeFromMail, signupSuite, startSignup } from './signup-harness.ts';

describe('Completar perfil de registro', () => {
  const stack = signupSuite();
  const password = '  una contraseña larga de prueba 😀  ';

  const verifyNew = async (email: string, scope?: string) => {
    const app = stack();
    const flow = await startSignup(app, undefined, scope);
    expect((await flow.post('', { email })).status).toBe(202);
    const verified = await flow.post('/verify', { code: codeFromMail(app.mailer, email) });
    expect(verified.body.data).toEqual({ next: 'profile' });
    return flow;
  };

  it('AUT-15-AC4: valida todo junto y crea cuenta, acceso y credencial en una transacción', async () => {
    const app = stack();
    const email = 'profile@example.com';
    const flow = await verifyNew(email);
    const invalid = await flow.post('/complete', { name: '   ', password: 'short' });
    expect(invalid).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_FAILED', details: [
      { field: 'name', code: 'NAME_REQUIRED' }, { field: 'password', code: 'PASSWORD_TOO_SHORT' },
    ] } } });

    const ok = await flow.post('/complete', { name: ' Ana Pérez ', password });
    expect(ok.status).toBe(200);
    const end = await flow.browser.follow(app.baseUrl + ok.body.data!.continuation);
    const code = end.callback?.searchParams.get('code');
    expect(code).toBeTruthy();
    const exchanged = await exchangeCode(app, code!, flow.verifier);
    expect(exchanged.status).toBe(200);

    const { rows } = await app.db.query<{
      id: string; display_name: string; status: string; verified_at: Date; is_primary: boolean;
      kind: string; secret_hash: string; member_status: string; access_status: string;
    }>(`SELECT u.id, u.display_name, u.status, e.verified_at, e.is_primary, c.kind, c.secret_hash,
                m.status AS member_status, aa.status AS access_status
           FROM user_emails e JOIN users u ON u.id = e.user_id
           JOIN credentials c ON c.user_id = u.id
           JOIN memberships m ON m.user_id = u.id
           JOIN application_accesses aa ON aa.membership_id = m.id
          WHERE e.email_normalized = $1 AND aa.application_id = $2`, [email, app.applicationId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      display_name: 'Ana Pérez', status: 'active', verified_at: expect.any(Date), is_primary: true,
      kind: 'password', secret_hash: expect.stringMatching(/^\$argon2id\$/),
      member_status: 'active', access_status: 'active',
    });
    expect(await verifyPassword(rows[0]!.secret_hash, password)).toBe(true);
    expect(await verifyPassword(rows[0]!.secret_hash, password.trim())).toBe(false);
    expect(decodeJwt(exchanged.json.id_token).sub).toBe(rows[0]!.id);
  });

  it('AUT-15-AC4: un error insertando el acceso revierte el alta y permite reintentar', async () => {
    const app = stack();
    const email = 'rollback@example.com';
    const flow = await verifyNew(email);
    await app.db.query('ALTER TABLE application_accesses ADD CONSTRAINT aut15_reject_access CHECK (false) NOT VALID');
    try {
      expect((await flow.post('/complete', { name: 'Test rollback', password })).status).toBe(500);
      expect((await app.db.query('SELECT id FROM users WHERE display_name = $1', ['Test rollback'])).rowCount).toBe(0);
      expect((await app.db.query('SELECT id FROM user_emails WHERE email_normalized = $1', [email])).rowCount).toBe(0);
      expect((await app.db.query('SELECT consumed_at FROM signup_challenges')).rows).toEqual([{ consumed_at: null }]);
    } finally {
      await app.db.query('ALTER TABLE application_accesses DROP CONSTRAINT aut15_reject_access');
    }
    expect((await flow.post('/complete', { name: 'Test rollback', password })).status).toBe(200);
  });

  it('AUT-15-AC4: doble complete simultáneo deja un usuario y responde CODE_EXPIRED al segundo', async () => {
    const app = stack();
    const email = 'double@example.com';
    const flow = await verifyNew(email);
    const results = await Promise.all([
      flow.post('/complete', { name: 'Test double', password }),
      flow.post('/complete', { name: 'Test double', password }),
    ]);
    expect(results.map((result) => result.status).sort((a, b) => a - b)).toEqual([200, 400]);
    expect(results.find((result) => result.status === 400)?.body.error?.code).toBe('CODE_EXPIRED');
    expect((await app.db.query('SELECT id FROM users WHERE display_name = $1', ['Test double'])).rowCount).toBe(1);
  });

  it('AUT-15-AC4: el perfil vence 901 s después de verificar, no desde la emisión', async () => {
    const base = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: base });
    const pending = await verifyNew('profile-pending@example.com');
    const late = await verifyNew('profile-late@example.com');
    vi.setSystemTime(base + 601_000);
    expect((await pending.post('/complete', { name: 'Still valid', password })).status).toBe(200);
    vi.setSystemTime(base + 901_000);
    const expired = await late.post('/complete', { name: 'Too late', password });
    expect(expired.status).toBe(400);
    expect(expired.body.error?.code).toBe('CODE_EXPIRED');
  });

  it('AUT-15-AC4: si aparece una cuenta después del verify, devuelve 409 y revierte el alta', async () => {
    const app = stack();
    const email = 'already-created@example.com';
    const flow = await verifyNew(email);
    const user = (await app.db.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0]!.id;
    await app.db.query('INSERT INTO user_emails (user_id, email_normalized) VALUES ($1, $2)', [user, email]);
    const conflict = await flow.post('/complete', { name: 'Should roll back', password });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error?.code).toBe('ACCOUNT_EXISTS');
    expect((await app.db.query('SELECT id FROM users WHERE display_name = $1', ['Should roll back'])).rowCount).toBe(0);
    expect((await app.db.query('SELECT consumed_at FROM signup_challenges')).rows).toEqual([{ consumed_at: null }]);
  });

  it('AUT-15-AC4: si se suspende el tenant tras verificar, el alta se rechaza', async () => {
    const app = stack();
    const email = 'tenant-closed@example.com';
    const flow = await verifyNew(email);
    await app.db.query("UPDATE tenants SET status = 'suspended'");
    try {
      const closed = await flow.post('/complete', { name: 'Tenant closed', password });
      expect(closed.status).toBe(403);
      expect(closed.body.error?.code).toBe('SIGNUP_CLOSED');
      expect((await app.db.query('SELECT id FROM user_emails WHERE email_normalized = $1', [email])).rowCount).toBe(0);
    } finally {
      await app.db.query("UPDATE tenants SET status = 'active'");
    }
  });

  it.each(['openid email profile api', 'openid email api'])(
    'AUT-15-AC7: el ID token entrega name únicamente con profile (%s)', async (scope) => {
      const app = stack();
      const profile = scope.split(' ').includes('profile');
      const flow = await verifyNew(`claim-${profile}@example.com`, scope);
      const name = 'Nombre de registro';
      const done = await flow.post('/complete', { name, password });
      expect(done.status).toBe(200);
      const end = await flow.browser.follow(app.baseUrl + done.body.data!.continuation);
      const authorizationCode = end.callback?.searchParams.get('code');
      expect(authorizationCode).toBeTruthy();
      const tokens = await exchangeCode(app, authorizationCode!, flow.verifier);
      expect(tokens.status).toBe(200);
      expect(decodeJwt(tokens.json.id_token).name).toBe(profile ? name : undefined);

      if (!profile) {
        const upgraded = await runAuthorization(app, flow.browser, { scope: 'openid email profile api' });
        expect(upgraded.code).toBeTruthy();
        const next = await exchangeCode(app, upgraded.code!, upgraded.verifier);
        expect(next.status).toBe(200);
        expect(decodeJwt(next.json.id_token).name).toBe(name);
      }
    },
  );
});
