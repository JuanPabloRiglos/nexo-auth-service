import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  authorizeUrl,
  Browser,
  createUser,
  EMAIL,
  PASSWORD,
  pkcePair,
  postLogin,
  REDIRECT_URI,
  runAuthorization,
  startInteraction,
  startStack,
  type Stack,
} from './oidc-harness.ts';

// AUT-7: sin acceso a la app el login responde `access: "denied"` y NO resuelve la interacción.
describe('AUT-7 sin acceso: señal explícita para el Portal', () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    await stack.db.query("UPDATE users SET status = 'active'");
    await stack.db.query("UPDATE memberships SET status = 'active'");
    await stack.db.query(
      `INSERT INTO application_accesses (tenant_id, membership_id, application_id)
       SELECT m.tenant_id, m.id, $1 FROM memberships m WHERE m.user_id = $2 ON CONFLICT DO NOTHING`,
      [stack.applicationId, stack.userId],
    );
    await stack.db.query("UPDATE application_accesses SET status = 'active'");
    await stack.db.query("UPDATE applications SET status = 'active'");
    await stack.db.query("UPDATE tenants SET status = 'active'");
    await stack.db.query('UPDATE applications SET home_url = $1, self_signup = true', ['http://localhost:5173/']);
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
  });

  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  // El payload no guarda el uid (es el `jti`, que el adapter saca): se lo reconoce por `returnTo`.
  const interactionPayload = async (uid: string) =>
    (await rows("SELECT payload FROM oidc_payloads WHERE kind = 'Interaction' AND payload->>'returnTo' LIKE '%/' || $1", [uid]))[0]?.payload;

  // Casos: se aplican DESPUES de abrir la interacción (app y tenant suspendidos antes no abren interacción).
  // `relogin`: con app o tenant suspendidos la librería rechaza el client al reanudar (400); lo que importa es
  // que tampoco ahí vuelve a la app con error=access_denied.
  const deniers: [string, string[], boolean][] = [
    ['access suspendido', ["UPDATE application_accesses SET status = 'suspended'"], true],
    // AUT-21 AC12: Brújula (seed) es abierta; "sin access" solo es denied en una app cerrada.
    ['sin access', ['UPDATE applications SET self_signup = false', 'DELETE FROM application_accesses'], true],
    ['membresía suspendida', ["UPDATE memberships SET status = 'suspended'"], true],
    ['app suspendida', ["UPDATE applications SET status = 'suspended'"], false],
    ['tenant suspendido', ["UPDATE tenants SET status = 'suspended'"], false],
  ];

  it.each(deniers)('AUT-7-AC2: %s -> 200 denied sin continuation; la interacción queda sin result y sin sesión ni grant', async (_name, sqls, relogin) => {
    const browser = new Browser();
    const uid = await startInteraction(stack, browser);
    for (const sql of sqls) await stack.db.query(sql);

    const res = await postLogin(stack, browser, uid, EMAIL, PASSWORD);
    expect(res.status).toBe(200);
    // AUT-22 D5: solo el acceso suspendido (Membership activa) suma el motivo; el resto sigue igual que antes.
    expect(res.body).toEqual({ data: { access: 'denied', ...(_name === 'access suspendido' ? { reason: 'blocked' } : {}) } });
    expect(JSON.stringify(res.body)).not.toContain('continuation');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('set-cookie'), 'D1: denied no toca cookies').toBeNull();

    // 1) Primero: la interacción sigue sin `result` (el GET de /oidc/auth/<uid> la destruye).
    const payload = await interactionPayload(uid);
    expect(payload, 'la interacción sigue viva').toBeDefined();
    expect(payload.result).toBeUndefined();

    // 2) Recién ahora: reanudar la interacción NO vuelve a la app con error=access_denied.
    const resumed = await browser.request(`${stack.baseUrl}/oidc/auth/${uid}`);
    const rawLocation = resumed.headers.get('location');
    expect(rawLocation ?? '').not.toContain(REDIRECT_URI);
    expect(rawLocation ?? '').not.toContain('access_denied');
    if (relogin) {
      expect(resumed.status).toBe(303);
      const location = new URL(rawLocation!, stack.baseUrl);
      expect(location.pathname).toMatch(/^\/login\/[\w-]+$/);
      expect(location.pathname).not.toBe(`/login/${uid}`);
    } else {
      // Desvío declarado: con app o tenant suspendidos, la librería responde 400 al reanudar.
      expect(resumed.status).toBe(400);
    }

    expect(await rows('SELECT 1 FROM sso_sessions')).toHaveLength(0);
    expect(await rows("SELECT 1 FROM oidc_payloads WHERE kind IN ('Grant','AuthorizationCode','Session')")).toHaveLength(0);
    const audit = await rows("SELECT metadata FROM audit_events WHERE action = 'auth.login.succeeded'");
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata.access).toBe('denied');
  });

  it('AUT-7-AC2: user sin membresía ni access (cuenta de otro tenant) -> denied', async () => {
    // AUT-21 AC12: cerrada solo en este caso (afterEach la restaura).
    await stack.db.query('UPDATE applications SET self_signup = false');
    await createUser(stack, { email: 'otro@example.com', password: PASSWORD });
    const browser = new Browser();
    const uid = await startInteraction(stack, browser);
    const res = await postLogin(stack, browser, uid, 'otro@example.com', PASSWORD);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { access: 'denied' } });
  });

  it('AUT-7-AC2: contraseña incorrecta -> el mismo 401 de siempre, nunca denied', async () => {
    await stack.db.query("UPDATE application_accesses SET status = 'suspended'");
    const browser = new Browser();
    const uid = await startInteraction(stack, browser);
    const res = await postLogin(stack, browser, uid, EMAIL, 'password-incorrecto-largo');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ type: 'authentication_error', code: 'INVALID_CREDENTIALS' });
    expect(JSON.stringify(res.body)).not.toContain('denied');
  });

  it('AUT-7-AC2: con acceso, el 200 lleva access granted y continuation, y termina en code', async () => {
    const flow = await runAuthorization(stack, new Browser());
    expect(flow.loginResponse?.status).toBe(200);
    expect(flow.loginResponse?.body.data.access).toBe('granted');
    expect(flow.loginResponse?.body.data.continuation).toMatch(/^\/oidc\/auth\/[\w-]+$/);
    expect(flow.code).toBeTruthy();
  });

  it('AUT-7-AC3: SSO sin acceso -> /login, nunca code; con la contraseña correcta denied y la sesión de A sigue viva', async () => {
    const browser = new Browser();
    expect((await runAuthorization(stack, browser)).code).toBeTruthy();
    const session = await rows('SELECT id, revoked_at FROM sso_sessions');
    expect(session).toHaveLength(1);
    expect(session[0].revoked_at).toBeNull();
    const codesBefore = (await rows("SELECT 1 FROM oidc_payloads WHERE kind = 'AuthorizationCode'")).length;

    // La "app Y" es la misma app del seed con el access de A suspendido: el Check de nexo_session
    // vuelve a comprobar el acceso aunque haya sesión central.
    await stack.db.query("UPDATE application_accesses SET status = 'suspended'");
    const url = authorizeUrl(stack.issuer, { redirectUri: REDIRECT_URI, challenge: pkcePair().challenge, resource: null });
    const first = await browser.follow(url);
    expect(first.callback, 'sin code ni error hacia la app').toBeUndefined();
    const location = new URL(first.res!.headers.get('location')!, url);
    expect(location.pathname).toMatch(/^\/login\/[\w-]+$/);
    const uid = location.pathname.split('/').pop()!;

    const res = await postLogin(stack, browser, uid, EMAIL, PASSWORD);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { access: 'denied', reason: 'blocked' } });

    const after = await rows('SELECT id, revoked_at, revoke_reason FROM sso_sessions');
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(session[0].id);
    expect(after[0].revoked_at).toBeNull();
    expect(await rows("SELECT 1 FROM oidc_payloads WHERE kind = 'AuthorizationCode'")).toHaveLength(codesBefore);
  });

  describe('GET /v1/portal/interactions/:id (homeUrl)', () => {
    const getInteraction = async (): Promise<any> => {
      const browser = new Browser();
      const uid = await startInteraction(stack, browser);
      const res = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`);
      expect(res.status).toBe(200);
      return { uid, body: await res.json() };
    };

    it('AUT-7-AC4: devuelve home_url de la columna (distinta del origen de la redirect URI) y el resto del cuerpo no cambia', async () => {
      await stack.db.query('UPDATE applications SET home_url = $1', ['https://brujula.example.com/']);
      const { uid, body } = await getInteraction();
      expect(body).toEqual({
        data: {
          interactionId: uid,
          clientName: 'Brújula',
          mode: 'login',
          signupAllowed: true,
          homeUrl: 'https://brujula.example.com/',
          sessionExpired: false,
          appPaused: false,
        },
      });
    });

    it('AUT-7-AC4: homeUrl es null con la columna NULL y con una URL que pasa el CHECK pero no la regla (http a host público)', async () => {
      await stack.db.query('UPDATE applications SET home_url = NULL');
      expect((await getInteraction()).body.data.homeUrl).toBeNull();

      await stack.db.query('UPDATE applications SET home_url = $1', ['http://evil.example.com/']);
      expect((await getInteraction()).body.data.homeUrl).toBeNull();
    });

    it('AUT-7-AC4: nunca arma homeUrl con datos del request (redirect_uri, Referer, Origin)', async () => {
      await stack.db.query('UPDATE applications SET home_url = NULL');
      const browser = new Browser();
      const uid = await startInteraction(stack, browser);
      const res = await browser.request(`${stack.baseUrl}/v1/portal/interactions/${uid}`, {
        headers: { referer: 'https://evil.example/', origin: 'https://evil.example' },
      });
      expect((await res.json() as any).data.homeUrl).toBeNull();
    });
  });
});
