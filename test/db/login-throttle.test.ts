import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../../src/app.ts';
import * as passwordModule from '../../src/identity/password.ts';
import { loadConfig } from '../../src/shared/config.ts';
import { Browser, EMAIL, PASSWORD, postLogin, startInteraction, startStack, type Stack } from './oidc-harness.ts';

vi.mock('../../src/identity/password.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/identity/password.ts')>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});

const actualVerify = (await vi.importActual<typeof import('../../src/identity/password.ts')>(
  '../../src/identity/password.ts',
)).verifyPassword;

const WRONG = 'una-clave-incorrecta-larga';
const RATE_LIMITED = (requestId: string) => ({
  error: { type: 'rate_limit', code: 'RATE_LIMITED', message: 'Too many attempts', requestId },
});

describe('AUT-8 freno del login por email e IP (PostgreSQL real)', () => {
  let stack: Stack;
  let t0: number;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.mocked(passwordModule.verifyPassword).mockReset();
    vi.mocked(passwordModule.verifyPassword).mockImplementation(actualVerify);
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
  });

  const freeze = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    t0 = Math.floor(Date.now() / 1000) * 1000;
    vi.setSystemTime(t0);
  };
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const verifyCalls = () => vi.mocked(passwordModule.verifyPassword).mock.calls.length;
  const emailRow = async (email: string) =>
    (await stack.db.query<{ tat: Date }>("SELECT tat FROM login_throttle WHERE scope = 'login_email' AND key_hash = $1", [stack.pii.email(email)])).rows[0];

  const setup = async (xff?: string) => {
    const browser = new Browser();
    const interactionId = await startInteraction(stack, browser);
    const headers: Record<string, string> = xff ? { 'x-forwarded-for': xff } : {};
    const post = (email: string, password = WRONG) => postLogin(stack, browser, interactionId, email, password, headers);
    return { browser, interactionId, post };
  };

  // Recorrido de AC2 para un email: 5 intentos, el 6.º, y +180 s.
  const walk = async (email: string) => {
    freeze();
    const { post } = await setup();
    const out: { status: number; retryAfter: string | null; cache: string | null; body: unknown }[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await post(email);
      const requestId = r.headers.get('x-request-id');
      const body = r.status === 429 ? (r.body as any) : r.body;
      if (r.status === 429) expect(body).toEqual(RATE_LIMITED(requestId as string));
      out.push({
        status: r.status,
        retryAfter: r.headers.get('retry-after'),
        cache: r.headers.get('cache-control'),
        body: JSON.parse(JSON.stringify(body, (k, v) => (k === 'requestId' ? '<id>' : v))),
      });
    }
    const calls = verifyCalls();
    advance(180_000);
    const seventh = await post(email);
    out.push({ status: seventh.status, retryAfter: seventh.headers.get('retry-after'), cache: seventh.headers.get('cache-control'), body: null });
    return { out, calls };
  };

  it('AUT-8-AC2: 5 fallos dan 401, el 6.º da 429 con Retry-After 180 y el envelope, sin llamar a verifyPassword; +180 s pasa uno más', async () => {
    const { out, calls } = await walk(EMAIL);
    expect(out.slice(0, 5).map((o) => o.status)).toEqual([401, 401, 401, 401, 401]);
    expect(out[5]).toMatchObject({ status: 429, retryAfter: '180', cache: 'no-store' });
    expect(calls).toBe(5); // el 6.º no hasheó
    expect(out[6]?.status).toBe(401);
  });

  it('AUT-8-AC2: un email inexistente da los mismos status, headers y cuerpos (salvo requestId)', async () => {
    const real = await walk(EMAIL);
    await stack.db.query('TRUNCATE login_throttle, audit_events');
    vi.mocked(passwordModule.verifyPassword).mockClear();
    vi.useRealTimers();
    const ghost = await walk('nadie-existe@example.com');
    expect(ghost.out).toEqual(real.out);
    expect(ghost.calls).toBe(5);
  });

  it('AUT-8-AC2: `Usuario@Seed.test ` y `usuario@seed.test` comparten contador', async () => {
    freeze();
    const { post } = await setup();
    for (let i = 0; i < 3; i++) expect((await post('Usuario@Seed.test ')).status).toBe(401);
    for (let i = 0; i < 2; i++) expect((await post('usuario@seed.test')).status).toBe(401);
    expect((await post('USUARIO@seed.TEST')).status).toBe(429);
    const { rows } = await stack.db.query("SELECT count(*)::int AS n FROM login_throttle WHERE scope = 'login_email'");
    expect(rows[0].n).toBe(1);
  });

  it('AUT-8-AC2: un login correcto en el medio no resetea ni reescribe el contador: solo consume un intento', async () => {
    freeze();
    const a = await setup();
    expect((await a.post(EMAIL)).status).toBe(401);
    expect((await a.post(EMAIL)).status).toBe(401);
    const before = (await emailRow(EMAIL))!.tat.getTime();
    const b = await setup(); // otra interacción para el login bueno
    const ok = await b.post(EMAIL, PASSWORD);
    expect(ok.status).toBe(200);
    expect((await emailRow(EMAIL))!.tat.getTime()).toBe(before + 180_000); // avanza un paso, no vuelve a 0
    expect((await a.post(EMAIL)).status).toBe(401); // 4.º
    expect((await a.post(EMAIL)).status).toBe(401); // 5.º
    expect((await a.post(EMAIL)).status).toBe(429); // 6.º: el éxito no devolvió intentos
  });

  it('AUT-8-AC2: un POST con interacción inválida (404) también consume intentos', async () => {
    freeze();
    const browser = new Browser(); // sin cookie de interacción
    const res = await postLogin(stack, browser, 'no-existe', EMAIL, WRONG);
    expect(res.status).toBe(404);
    expect(await emailRow(EMAIL)).toBeDefined();
    for (let i = 0; i < 4; i++) expect((await postLogin(stack, browser, 'no-existe', EMAIL, WRONG)).status).toBe(404);
    expect((await postLogin(stack, browser, 'no-existe', EMAIL, WRONG)).status).toBe(429);
  });

  it('AUT-8-AC2: un tat inflado (now + 10 h) da Retry-After <= 180, se recorta a now + W y a now + W vuelve a pasar', async () => {
    freeze();
    const { post } = await setup();
    await stack.db.query("INSERT INTO login_throttle (scope, key_hash, tat) VALUES ('login_email', $1, $2)", [
      stack.pii.email(EMAIL),
      new Date(t0 + 10 * 3_600_000),
    ]);
    const blocked = await post(EMAIL);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('180');
    expect((await emailRow(EMAIL))!.tat.getTime()).toBe(t0 + 900_000);
    advance(900_000);
    const later = await setup(); // la interacción original ya venció con el reloj adelantado
    expect((await later.post(EMAIL)).status).toBe(401);
  });

  it('AUT-8-AC3: 30 intentos con emails distintos desde una IP: el 31.º da 429 y otra IP sigue en 401', async () => {
    freeze();
    const { post } = await setup('203.0.113.7');
    for (let i = 0; i < 30; i++) expect((await post(`persona${i}@example.com`)).status, `intento ${i + 1}`).toBe(401);
    // La víctima ya tenía su fila antes del bloqueo de la IP.
    const other = await setup('198.51.100.9');
    expect((await other.post(EMAIL)).status).toBe(401);
    const victimBefore = (await emailRow(EMAIL))!.tat.getTime();
    const blocked = await post(EMAIL);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('30');
    expect(blocked.body).toEqual(RATE_LIMITED(blocked.headers.get('x-request-id') as string));
    expect((await emailRow(EMAIL))!.tat.getTime()).toBe(victimBefore); // D3: con la IP frenada no se toca el email
    expect((await other.post('otra@example.com')).status).toBe(401); // otra IP sigue pasando
  });

  it('AUT-8-AC3: dos IPv6 del mismo /64 comparten contador; otro /64 no', async () => {
    freeze();
    const a = await setup('2001:db8:1:2::1');
    const b = await setup('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    const c = await setup('2001:db8:1:3::1');
    for (let i = 0; i < 30; i++) expect((await (i % 2 ? a : b).post(`persona${i}@example.com`)).status).toBe(401);
    expect((await a.post('x@example.com')).status).toBe(429);
    expect((await b.post('y@example.com')).status).toBe(429);
    expect((await c.post('z@example.com')).status).toBe(401);
  });

  it('AUT-8-AC4: dos procesos (dos buildApp con Pools propios) y 12 POST concurrentes al mismo email: exactamente 5 llegan a verifyPassword y 7 dan 429', async () => {
    const port2 = stack.port + 1;
    const loaded = loadConfig({ ...stack.env, PORT: String(port2), OIDC_ISSUER: `http://127.0.0.1:${port2}/oidc` });
    if (!loaded.ok) throw new Error('config inválida');
    const app2 = buildApp(loaded.config);
    try {
      const browser = new Browser();
      const interactionId = await startInteraction(stack, browser);
      const cookie = browser.jar.map((c) => `${c.name}=${c.value}`).join('; ');
      const viaApp1 = () => postLogin(stack, browser, interactionId, EMAIL, WRONG).then((r) => r.status);
      const viaApp2 = () =>
        app2
          .inject({
            method: 'POST',
            url: '/v1/portal/sessions',
            headers: { 'content-type': 'application/json', origin: new URL(loaded.config.oidc.issuer).origin, cookie },
            payload: JSON.stringify({ interactionId, email: EMAIL, password: WRONG }),
          })
          .then((r) => r.statusCode);
      const statuses = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? viaApp2() : viaApp1())));
      expect(statuses.filter((s) => s === 401)).toHaveLength(5);
      expect(statuses.filter((s) => s === 429)).toHaveLength(7);
      expect(verifyCalls()).toBe(5);
    } finally {
      await app2.close();
    }
  });

  it('AUT-8-AC5: 3 hashes en vuelo, 16 en cola y el siguiente da 429 con Retry-After 5, sin auditoría y con sus tokens ya gastados; al soltar terminan los 19', async () => {
    freeze();
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(passwordModule.verifyPassword).mockImplementation(async (hash, password) => {
      await barrier;
      return actualVerify(hash, password);
    });
    const { post } = await setup();
    const first19 = Array.from({ length: 19 }, (_, i) => post(`carga${i}@example.com`).then((r) => r.status));
    // Esperar a que 3 estén en vuelo; el resto queda en la cola del limiter.
    for (let i = 0; i < 100 && verifyCalls() < 3; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(verifyCalls()).toBe(3);

    const ipBefore = (await stack.db.query<{ tat: Date }>("SELECT tat FROM login_throttle WHERE scope = 'login_ip'")).rows[0]!.tat.getTime();
    const overflow = await post('desborde@example.com');
    expect(overflow.status).toBe(429);
    expect(overflow.headers.get('retry-after')).toBe('5');
    expect(overflow.body).toEqual(RATE_LIMITED(overflow.headers.get('x-request-id') as string));
    expect(await emailRow('desborde@example.com')).toBeDefined(); // ya consumió su token de email
    const ipAfter = (await stack.db.query<{ tat: Date }>("SELECT tat FROM login_throttle WHERE scope = 'login_ip'")).rows[0]!.tat.getTime();
    expect(ipAfter - ipBefore).toBe(30_000); // y el de IP
    const audited = await stack.db.query('SELECT 1 FROM audit_events');
    expect(audited.rowCount).toBe(0);

    release();
    expect(await Promise.all(first19)).toEqual(Array(19).fill(401));
    expect((await stack.db.query("SELECT 1 FROM audit_events WHERE action = 'auth.login.failed'")).rowCount).toBe(19);
  });
});
