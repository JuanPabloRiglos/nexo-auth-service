import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  Browser,
  CLIENT_ID,
  createUser,
  EMAIL,
  PASSWORD,
  postLogin,
  sha256,
  startInteraction,
  startStack,
  type Stack,
} from './oidc-harness.ts';

const WRONG = 'una-clave-incorrecta-larga';

describe('AUT-8 auditoría del login (audit_events)', () => {
  let stack: Stack;
  let suspendedId: string;
  let noCredentialId: string;

  beforeAll(async () => {
    stack = await startStack();
    suspendedId = await createUser(stack, { email: 'suspendido@example.com', password: PASSWORD, status: 'suspended' });
    noCredentialId = await createUser(stack, { email: 'sincred@example.com' });
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
    await stack.db.query("UPDATE application_accesses SET status = 'active'");
    await stack.db.query('ALTER TABLE IF EXISTS audit_events_off RENAME TO audit_events');
  });

  const rows = async () =>
    (await stack.db.query('SELECT * FROM audit_events ORDER BY occurred_at, id')).rows as any[];
  const hex = (email: string) => sha256(email).toString('hex');
  const login = async (email: string, password: string, headers: Record<string, string> = {}) => {
    const browser = new Browser();
    const interactionId = await startInteraction(stack, browser);
    const res = await postLogin(stack, browser, interactionId, email, password, headers);
    return { res, browser, interactionId, requestId: res.headers.get('x-request-id') as string };
  };

  it('AUT-8-AC6: cada 401 deja una fila auth.login.failed con request_id, ip, reason y emailHash; actor solo si el email existe', async () => {
    const cases: { email: string; password: string; reason: string; actor: string | null }[] = [
      { email: 'Nadie@Example.com ', password: WRONG, reason: 'unknown_email', actor: null },
      { email: EMAIL, password: WRONG, reason: 'bad_password', actor: stack.userId },
      { email: 'suspendido@example.com', password: PASSWORD, reason: 'suspended', actor: suspendedId },
      { email: 'sincred@example.com', password: PASSWORD, reason: 'no_credential', actor: noCredentialId },
    ];
    for (const c of cases) {
      await stack.db.query('TRUNCATE audit_events');
      const { res, requestId } = await login(c.email, c.password, { 'x-forwarded-for': '203.0.113.7' });
      expect(res.status, c.reason).toBe(401);
      const [row, ...rest] = await rows();
      expect(rest, c.reason).toHaveLength(0);
      expect(row).toMatchObject({ action: 'auth.login.failed', request_id: requestId, ip: '203.0.113.7', actor_user_id: c.actor });
      expect(row.metadata).toEqual({ emailHash: hex(c.email.trim().toLowerCase()), clientId: CLIENT_ID, reason: c.reason });
    }
  });

  it('AUT-8-AC6: sin X-Forwarded-For la ip es la del peer; un "email" sin @ deja emailHash null', async () => {
    const { res } = await login('una-clave-pegada-en-el-campo-email', WRONG);
    expect(res.status).toBe(401);
    const [row] = await rows();
    expect(row.ip).toBe('127.0.0.1');
    expect(row.metadata).toEqual({ emailHash: null, clientId: CLIENT_ID, reason: 'unknown_email' });
    expect(JSON.stringify(row)).not.toContain('una-clave-pegada');
  });

  it('AUT-8-AC6: el 200 deja auth.login.succeeded con access granted; con acceso suspendido, access denied', async () => {
    const ok = await login(EMAIL, PASSWORD);
    expect(ok.res.status).toBe(200);
    let [row] = await rows();
    expect(row).toMatchObject({ action: 'auth.login.succeeded', request_id: ok.requestId, actor_user_id: stack.userId });
    expect(row.metadata).toEqual({ emailHash: hex(EMAIL), clientId: CLIENT_ID, access: 'granted' });

    await stack.db.query('TRUNCATE audit_events');
    await stack.db.query("UPDATE application_accesses SET status = 'suspended'");
    const denied = await login(EMAIL, PASSWORD);
    expect(denied.res.status).toBe(200);
    [row] = await rows();
    expect(row).toMatchObject({ action: 'auth.login.succeeded', actor_user_id: stack.userId });
    expect(row.metadata.access).toBe('denied');
  });

  it('AUT-8-AC6: un 429 no deja fila', async () => {
    const browser = new Browser();
    const interactionId = await startInteraction(stack, browser);
    for (let i = 0; i < 5; i++) await postLogin(stack, browser, interactionId, EMAIL, WRONG);
    expect((await postLogin(stack, browser, interactionId, EMAIL, WRONG)).status).toBe(429);
    expect(await rows()).toHaveLength(5);
  });

  it('AUT-8-AC6: ninguna columna contiene la password, el email en claro ni el interactionId', async () => {
    const a = await login(EMAIL, WRONG);
    const b = await login(EMAIL, PASSWORD);
    const c = await login('Nadie@Example.com', WRONG);
    const dump = JSON.stringify(await rows());
    for (const secret of [WRONG, PASSWORD, EMAIL, 'nadie@example.com', 'Nadie@Example.com', a.interactionId, b.interactionId, c.interactionId]) {
      expect(dump).not.toContain(secret);
    }
  });

  it('AUT-8-AC6: si el insert falla en el camino correcto: 500 INTERNAL_ERROR sin continuation y el resume no emite code ni sesión', async () => {
    await stack.db.query('ALTER TABLE audit_events RENAME TO audit_events_off');
    try {
      const { res, browser, interactionId } = await login(EMAIL, PASSWORD);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        error: { type: 'internal_error', code: 'INTERNAL_ERROR', message: 'Internal error', requestId: res.headers.get('x-request-id') },
      });
      expect(JSON.stringify(res.body)).not.toContain('continuation');
      const resume = await browser.request(`${stack.baseUrl}/oidc/auth/${interactionId}`);
      expect(resume.headers.get('location') ?? '').not.toContain('code=');
      expect(resume.headers.get('location') ?? '').not.toContain('localhost:5173');
      const grants = await stack.db.query("SELECT 1 FROM oidc_payloads WHERE kind IN ('AuthorizationCode', 'Session')");
      expect(grants.rowCount).toBe(0);
      expect((await stack.db.query('SELECT 1 FROM sso_sessions')).rowCount).toBe(0);
    } finally {
      await stack.db.query('ALTER TABLE audit_events_off RENAME TO audit_events');
    }
  });

  it('AUT-8-AC6: si el insert del fallo falla: 500 y no 401', async () => {
    await stack.db.query('ALTER TABLE audit_events RENAME TO audit_events_off');
    try {
      const { res } = await login(EMAIL, WRONG);
      expect(res.status).toBe(500);
    } finally {
      await stack.db.query('ALTER TABLE audit_events_off RENAME TO audit_events');
    }
  });

  it('AUT-8-AC9: los logs de los intentos no llevan password, email en claro, emailHash ni interactionId', async () => {
    const seen: string[] = [];
    for (const [email, password] of [
      [EMAIL, WRONG],
      [EMAIL, PASSWORD],
      ['Nadie@Example.com', WRONG],
    ] as const) {
      const r = await login(email, password);
      seen.push(r.interactionId);
    }
    const browser = new Browser();
    const interactionId = await startInteraction(stack, browser);
    seen.push(interactionId);
    for (let i = 0; i < 6; i++) await postLogin(stack, browser, interactionId, EMAIL, WRONG);
    const logs = stack.logs.raw().join('\n');
    expect(logs).toContain('login.throttled');
    for (const secret of [WRONG, PASSWORD, EMAIL, 'nadie@example.com', 'Nadie@Example.com', hex(EMAIL), hex('nadie@example.com'), ...seen]) {
      expect(logs, `no debe contener ${secret.slice(0, 6)}...`).not.toContain(secret);
    }
  });
});
