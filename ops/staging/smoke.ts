// Smoke del staging local (AUT-30 AC6): `pnpm staging:smoke` con el staging arriba (`pnpm staging:up`) y sembrado
// (`pnpm staging:seed`). Confía en la CA interna de Caddy copiándole el root.crt al contenedor (no usa rejectUnauthorized:false).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import pg from 'pg';

const HOST = 'auth.localhost:8443';
const ORIGIN = `https://${HOST}`;
const CADDY_IP = '172.29.10.10';
const GATEWAY_IP = '172.29.10.1'; // gateway fijo de la red (compose.yaml): por ahí entra el host a Caddy
const PROJECT = 'nexo-staging';

const dir = mkdtempSync(join(tmpdir(), 'nexo-staging-'));
const rootCrt = join(dir, 'root.crt');
const copied = spawnSync('docker', ['compose', '-p', PROJECT, 'cp', 'caddy:/data/caddy/pki/authorities/local/root.crt', rootCrt], { encoding: 'utf8' });
if (copied.status !== 0) {
  console.error('No se pudo copiar el root.crt de Caddy: ¿está arriba el staging (pnpm staging:up)?');
  process.exit(1);
}
const ca = readFileSync(rootCrt, 'utf8');

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
const request = (path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> =>
  new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1', port: 8443, servername: 'auth.localhost', method: options.method ?? 'GET', path, ca, agent: false,
        headers: { host: HOST, ...options.headers, ...(options.body ? { 'content-length': String(Buffer.byteLength(options.body)) } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });

// Los frenos por email de Auth no se aflojan en staging: el smoke limpia los contadores para poder repetirse.
{
  const client = new pg.Client({ connectionString: process.env.STAGING_HOST_DATABASE_URL });
  await client.connect();
  await client.query('DELETE FROM login_throttle');
  await client.end();
}

let failures = 0;
const check = async (id: string, fn: () => Promise<void>): Promise<void> => {
  try {
    await fn();
    console.log(`ok   ${id}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${id}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const setCookies = (res: Res): string[] => {
  const raw = res.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
};

await check('discovery: issuer exacto', async () => {
  const res = await request('/oidc/.well-known/openid-configuration');
  assert.equal(res.status, 200);
  assert.equal((JSON.parse(res.body) as { issuer?: string }).issuer, `${ORIGIN}/oidc`);
});

await check('/login/abc lo sirve el Portal con CSP y HSTS', async () => {
  const res = await request('/login/abc');
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-security-policy'] ?? ''), /default-src 'self'/);
  assert.match(String(res.headers['strict-transport-security'] ?? ''), /^max-age=\d+/);
});

await check('/v1/portal/interactions/abc da el 404 JSON de Auth', async () => {
  const res = await request('/v1/portal/interactions/abc');
  assert.equal(res.status, 404);
  assert.match(String(res.headers['content-type']), /application\/json/);
  assert.match(String(res.headers['x-request-id']), /^req_[0-9a-f]{32}$/);
});

await check('respuestas de Auth con anti-framing y nosniff (/oidc y /v1); las del Portal no las pisa Auth', async () => {
  const auth = [await request('/oidc/.well-known/openid-configuration'), await request('/v1/portal/interactions/abc'), await request('/oidc/auth?client_id=x&redirect_uri=https%3A%2F%2Fno.example%2Fcb&response_type=code')];
  for (const res of auth) {
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['content-security-policy'], "frame-ancestors 'none'");
  }
  // El Portal conserva su propia CSP (no la de Auth).
  assert.match(String((await request('/login/abc')).headers['content-security-policy'] ?? ''), /default-src 'self'/);
});

await check('/livez y /readyz desde afuera -> 404', async () => {
  for (const path of ['/livez', '/readyz']) assert.equal((await request(path)).status, 404, path);
});

await check('auth y portal no publican puertos (docker port vacío)', async () => {
  // No se sondea 127.0.0.1:3100/:4321 del host: otros procesos de desarrollo pueden usarlos. Se mira lo que Docker publica.
  // Ningún servicio de aplicación publica puertos al host (`->` en la columna de puertos): solo Caddy, db y mail.
  const ps = spawnSync('docker', ['compose', '-p', PROJECT, 'ps', '--format', '{{.Service}} {{.Ports}}'], { encoding: 'utf8' }).stdout;
  for (const line of ps.split(String.fromCharCode(10))) if (/^(auth|portal|migrate|setup) .*->/.test(line)) assert.fail(`publica puertos: ${line}`);
});

await check('mínimo privilegio: el entorno de auth y portal no trae credenciales de db, dueño ni host (solo nombres)', async () => {
  const forbidden = /^(POSTGRES_PASSWORD|NEXO_AUTH_OWNER_PASSWORD|NEXO_AUTH_APP_PASSWORD|MIGRATIONS_DATABASE_URL|STAGING_HOST_DATABASE_URL|SEED_.*)$/;
  for (const service of ['auth', 'setup', 'portal']) {
    const id = spawnSync('docker', ['compose', '-p', PROJECT, 'ps', '-a', '-q', service], { encoding: 'utf8' }).stdout.trim().split(String.fromCharCode(10))[0];
    assert.ok(id, `no hay contenedor de ${service}`);
    const env = JSON.parse(spawnSync('docker', ['inspect', '--format', '{{json .Config.Env}}', id], { encoding: 'utf8' }).stdout) as string[];
    const names = env.map((entry) => entry.split('=')[0] as string).filter((name) => forbidden.test(name));
    assert.deepEqual(names, [], `${service} recibe: ${names.join(', ')}`);
  }
});

await check('limpieza (AUT-32) como nexo_auth_app con el grants.sql endurecido: sin errores, auditoría por purge_audit_events', async () => {
  // Misma imagen, mismo entorno y mismo rol que el servicio: `node src/cli/cleanup.ts` dentro del contenedor `auth`.
  const run = spawnSync('docker', ['compose', '-p', PROJECT, 'exec', '-T', 'auth', 'node', 'src/cli/cleanup.ts'], { encoding: 'utf8' });
  assert.equal(run.status, 0, `cleanup salió con ${run.status}: ${(run.stderr ?? '').trim().split(String.fromCharCode(10)).pop()}`);
  const result = JSON.parse(run.stdout) as { errors: unknown[]; counts: Record<string, number> };
  assert.deepEqual(result.errors, [], 'la limpieza informó errores');
  assert.ok('audit_events' in result.counts, 'la limpieza no pasó por audit_events');
  // Y el rol de la app sigue sin poder borrar auditoría ni escribir el historial de migraciones (B2, B3).
  const client = new pg.Client({ connectionString: process.env.STAGING_HOST_DATABASE_URL });
  await client.connect();
  try {
    await assert.rejects(client.query('DELETE FROM audit_events WHERE false'), (e: { code?: string }) => e.code === '42501');
    await assert.rejects(client.query("INSERT INTO pgmigrations (name, run_on) VALUES ('x', now())"), (e: { code?: string }) => e.code === '42501');
  } finally {
    await client.end();
  }
});

const authorize = (): Promise<Res> =>
  request('/oidc/auth?' + new URLSearchParams({
    client_id: 'brujula-dev', response_type: 'code', scope: 'openid email api',
    redirect_uri: 'http://localhost:5173/api/v1/auth/nexo/callback',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256',
    state: 'smoke', nonce: 'smoke',
  }));

await check('/oidc/auth del client del seed deja cookies Secure', async () => {
  const res = await authorize();
  assert.equal(res.status, 303, `status ${res.status}: ¿corriste pnpm staging:seed?`);
  const cookies = setCookies(res);
  assert.ok(cookies.length > 0, 'sin cookies');
  for (const cookie of cookies) assert.match(cookie, /;\s*secure/i, cookie.split('=')[0]);
});

await check('login fallido con X-Forwarded-For puesto por el cliente: se audita la IP que ve Caddy', async () => {
  const start = await authorize();
  assert.equal(start.status, 303, 'sin seed no hay client');
  const jar = setCookies(start).map((c) => c.split(';')[0]).join('; ');
  const uid = /\/login\/([^/?#]+)/.exec(String(start.headers.location))?.[1];
  assert.ok(uid, 'la interacción no redirige a /login/<uid>');
  const login = await request('/v1/portal/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: jar, 'x-forwarded-for': '1.2.3.4' },
    body: JSON.stringify({ interactionId: uid, email: `nadie-${Date.now()}@example.test`, password: 'contrasena-incorrecta-123' }), // gitleaks:allow
  });
  assert.equal(login.status, 401, `status ${login.status}`);
  const requestId = String(login.headers['x-request-id']);
  const url = process.env.STAGING_HOST_DATABASE_URL;
  assert.ok(url, 'falta STAGING_HOST_DATABASE_URL');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ ip: string | null }>('SELECT host(ip) AS ip FROM audit_events WHERE request_id = $1', [requestId]);
    assert.equal(rows.length, 1, 'el intento no quedó auditado');
    const ip = rows[0]?.ip;
    assert.notEqual(ip, '1.2.3.4', 'se auditó la IP falseada por el cliente');
    assert.notEqual(ip, CADDY_IP, 'se auditó la IP de Caddy (el edge), no la del cliente');
    assert.ok(ip && net.isIP(ip) !== 0, 'IP auditada inválida');
    // La IP que Caddy ve como peer de este cliente (el host entra por el gateway de la red del compose).
    const gateway = GATEWAY_IP;
    assert.equal(ip, gateway, `se auditó ${ip} y el peer de Caddy es ${gateway}`);
  } finally {
    await client.end();
  }
});

await check('login real y logout: /oidc/session/end redirige a /salir del Portal', async () => {
  const email = process.env.SEED_USER_EMAIL;
  const password = process.env.SEED_USER_PASSWORD;
  assert.ok(email && password, 'faltan SEED_USER_EMAIL/SEED_USER_PASSWORD');
  const jar = new Map<string, string>();
  const remember = (res: Res) => { for (const c of setCookies(res)) { const [pair] = c.split(';'); const i = pair!.indexOf('='); jar.set(pair!.slice(0, i), pair!.slice(i + 1)); } };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const start = await authorize();
  remember(start);
  const uid = /\/login\/([^/?#]+)/.exec(String(start.headers.location))?.[1];
  assert.ok(uid, 'sin interacción');
  const login = await request('/v1/portal/sessions', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: cookie() },
    body: JSON.stringify({ interactionId: uid, email, password }),
  });
  remember(login);
  assert.equal(login.status, 200, `login ${login.status}`);
  let next = (JSON.parse(login.body) as { data: { continuation: string } }).data.continuation;
  for (let i = 0; i < 4 && !next.startsWith('http://localhost:5173'); i++) {
    const hop = await request(next.replace(ORIGIN, ''), { headers: { cookie: cookie() } });
    remember(hop);
    assert.ok([302, 303].includes(hop.status), `salto ${hop.status}`);
    next = String(hop.headers.location);
  }
  assert.ok(next.startsWith('http://localhost:5173'), 'el flujo no llegó al callback');
  const end = await request('/oidc/session/end', { headers: { cookie: cookie() } });
  assert.ok([302, 303].includes(end.status), `session/end ${end.status}`);
  assert.match(String(end.headers.location), /\/salir$/);
  assert.equal((await request('/salir')).status, 200);
});

rmSync(dir, { recursive: true, force: true });
console.log(failures === 0 ? '\nstaging smoke: OK' : `\nstaging smoke: ${failures} chequeo(s) con FALLA`);
process.exit(failures === 0 ? 0 : 1);
