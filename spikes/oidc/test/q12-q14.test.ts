import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  Browser, CLIENT_A, RESOURCE, authorizeUrl, exchangeCode, freePort, makeKey, pkcePair, refresh, resetDb,
  runAuthorization, startServer, tokenRequest, fullLogin, type Server,
} from './helpers/harness.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

describe('Q12 storage en PostgreSQL: el estado sobrevive al reinicio del proceso', () => {
  let child: ChildProcess | undefined;
  const spawnServer = async (port: number, jwks: unknown) => {
    const c = spawn(process.execPath, [MAIN], {
      env: { ...process.env, SPIKE_PORT: String(port), SPIKE_JWKS: JSON.stringify(jwks) },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise<void>((resolve, reject) => {
      c.stdout!.on('data', (d) => String(d).includes('READY') && resolve());
      c.once('exit', (code) => reject(new Error('server exited ' + code)));
    });
    return c;
  };
  const kill = async (c: ChildProcess) => {
    c.removeAllListeners('exit');
    c.kill();
    await once(c, 'exit');
  };
  afterAll(async () => {
    if (child && child.exitCode === null) await kill(child);
  });

  it('Q12 reiniciar el proceso (PID distinto, proceso OS real): el code y el refresh siguen siendo validos', async () => {
    await resetDb();
    const port = await freePort();
    const jwks = { keys: [await makeKey('k-persist')] };
    child = await spawnServer(port, jwks);
    const pid1 = child.pid;
    const view = { issuer: `http://127.0.0.1:${port}/oidc`, baseUrl: `http://127.0.0.1:${port}` } as Server;

    const login = await fullLogin(view); // deja un refresh token
    const pending = await runAuthorization(view, new Browser()); // deja un code sin canjear
    expect(pending.code).toBeTruthy();

    await kill(child);
    child = await spawnServer(port, jwks);
    expect(child.pid).not.toBe(pid1);

    const ex = await exchangeCode(view, pending.code!, pending.verifier);
    expect(ex.status).toBe(200);
    const rf = await refresh(view, login.tokens.refresh_token);
    expect(rf.status).toBe(200);
    // y la rotacion tambien persiste: el viejo ya no sirve despues del reinicio
    expect((await refresh(view, login.tokens.refresh_token)).json.error).toBe('invalid_grant');
  });
});

describe('Q13 monta en Fastify sin bypass', () => {
  let s: Server;
  beforeAll(async () => {
    s = await startServer({ jwks: { keys: [await makeKey('k1')] } });
  });
  afterAll(async () => {
    await s.close();
  });
  beforeEach(async () => {
    await resetDb();
    s.hooks.rateLimit = undefined;
    s.logs.length = 0;
  });

  it('Q13a un onRequest (rate limit) corre antes de /oidc/* y corta con 429 (GET y POST)', async () => {
    s.hooks.rateLimit = (req) => req.headers['x-test-limit'] === '1';
    const get = await fetch(`${s.issuer}/.well-known/openid-configuration`, { headers: { 'x-test-limit': '1' } });
    expect(get.status).toBe(429);
    expect(get.headers.get('retry-after')).toBe('1');
    const post = await fetch(`${s.issuer}/token`, {
      method: 'POST', headers: { 'x-test-limit': '1', 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=authorization_code',
    });
    expect(post.status).toBe(429);
    // sin el header, pasa al provider
    const ok = await fetch(`${s.issuer}/.well-known/openid-configuration`);
    expect(ok.status).toBe(200);
  });

  it('Q13b error OIDC conserva el formato estandar; la ruta propia /v1 conserva el envelope', async () => {
    const bad = await tokenRequest(s, { grant_type: 'refresh_token', refresh_token: 'nope' });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.json).sort()).toEqual(['error', 'error_description']);
    expect(bad.json.error).toBe('invalid_grant');
    const res = await fetch(`${s.baseUrl}/v1/ping`);
    const body: any = await res.json();
    expect(body.data.ok).toBe(true);
    expect(body.meta.requestId).toMatch(/^[0-9a-f-]{36}$/);
    // y una ruta /v1 inexistente tampoco es capturada por el provider
    const nf = await fetch(`${s.baseUrl}/v1/no-existe`);
    expect(nf.status).toBe(404);
    expect(((await nf.json()) as any).error).toBe('Not Found'); // formato de Fastify, no de OIDC
  });

  it('Q13c el request ID de Fastify llega al log del evento del provider', async () => {
    await fullLogin(s);
    const lines = s.logs.map((l) => JSON.parse(l));
    const grant = lines.find((l) => l.msg === 'oidc grant.success');
    expect(grant?.reqId).toMatch(/^[0-9a-f-]{36}$/);
    const incoming = lines.find((l) => l.msg === 'incoming request' && l.reqId === grant.reqId);
    expect(incoming?.req?.url).toContain('/oidc/token');
  });

  it('Q13 proxy = true: X-Forwarded-Proto https hace las cookies Secure; sin el header no', async () => {
    expect(s.provider.proxy).toBe(true);
    const { challenge } = pkcePair();
    const plain = new Browser();
    await plain.request(authorizeUrl(s, { challenge }));
    expect(plain.lastSetCookies.some((c) => /secure/i.test(c))).toBe(false);
    const proxied = new Browser();
    await proxied.request(authorizeUrl(s, { challenge }), { headers: { 'x-forwarded-proto': 'https' } });
    expect(proxied.lastSetCookies.length).toBeGreaterThan(0);
    expect(proxied.lastSetCookies.every((c) => /secure/i.test(c))).toBe(true);
  });
});

describe('Q14 como continua la interaccion el Portal', () => {
  let s: Server;
  let sA: Server;
  beforeAll(async () => {
    const keys = [await makeKey('k1')];
    s = await startServer({ jwks: { keys } });
    sA = await startServer({ jwks: { keys }, interactionCookiePath: '/v1/portal' });
  });
  afterAll(async () => {
    await s.close();
    await sA.close();
  });
  beforeEach(resetDb);

  async function startInteraction(srv: Server) {
    const b = new Browser();
    const { challenge } = pkcePair();
    const first = await b.follow(authorizeUrl(srv, { challenge }), (u) => u.pathname.startsWith('/v1/portal/interactions/'));
    return { b, interactionId: first.url.split('/').pop()!, url: first.url };
  }

  it('Q14 default: la cookie _interaction toma el path de la URL; GET /v1/portal/interactions/{id} la recibe, POST /v1/portal/sessions no', async () => {
    const { b, interactionId, url } = await startInteraction(s);
    const cookie = b.jar.find((c) => c.name === '_interaction');
    expect(cookie?.path).toBe(`/v1/portal/interactions/${interactionId}`);
    const get = await b.request(url);
    expect(get.status).toBe(200);
    expect(((await get.json()) as any).data.prompt).toBe('login');
    const post = await b.request(`${s.baseUrl}/v1/portal/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ interactionId, email: 'ana@nexo.test', mode: 'cookie' }),
    });
    expect(post.status).toBe(404); // sin cookie: interactionDetails falla
  });

  it('Q14 salida B: POST /v1/portal/sessions resuelve por interactionId (Interaction.find) y la continuacion entrega code', async () => {
    const f = await runAuthorization(s, new Browser(), { mode: 'id' });
    expect(f.code).toBeTruthy();
    expect((await exchangeCode(s, f.code!, f.verifier)).status).toBe(200);
  });

  it('Q14 salida B no ata la interaccion al navegador: otro navegador con el interactionId la completa (riesgo a documentar)', async () => {
    const { interactionId } = await startInteraction(s);
    const attacker = new Browser(); // sin cookie
    const r = await attacker.request(`${s.baseUrl}/v1/portal/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ interactionId, email: 'ana@nexo.test', mode: 'id' }),
    });
    expect(r.status).toBe(200);
  });

  it('Q14 salida A: cookies.short.path = /v1/portal hace que la cookie llegue a POST /v1/portal/sessions, y otro navegador no puede completarla', async () => {
    const { b, interactionId } = await startInteraction(sA);
    expect(b.jar.find((c) => c.name === '_interaction')?.path).toBe('/v1/portal');
    const post = await b.request(`${sA.baseUrl}/v1/portal/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ana@nexo.test', mode: 'cookie' }),
    });
    expect(post.status).toBe(200);
    const { data } = (await post.json()) as any;
    const done = await b.follow(data.continuation);
    expect(done.callback?.searchParams.get('code')).toBeTruthy();
    // otro navegador, aun conociendo el interactionId, no puede (modo cookie)
    const { interactionId: id2 } = await startInteraction(sA);
    const other = await new Browser().request(`${sA.baseUrl}/v1/portal/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ interactionId: id2, email: 'ana@nexo.test', mode: 'cookie' }),
    });
    expect(other.status).toBe(404);
    void interactionId; void RESOURCE; void CLIENT_A;
  });
});
