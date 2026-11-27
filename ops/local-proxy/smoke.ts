// Smoke del proxy local contra el stack real (Auth + Portal + Caddy levantados). AC6-AC8 de AUT-4.
// Confía en la CA con el root.crt de Caddy (no usa rejectUnauthorized:false).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from './test/harness.ts';

const httpsPort = Number(process.env.PROXY_HTTPS_PORT ?? 443);
const rootCrt =
  process.env.CADDY_ROOT_CRT ??
  join(
    process.env.XDG_DATA_HOME ?? process.env.APPDATA ?? '',
    'Caddy',
    'pki',
    'authorities',
    'local',
    'root.crt',
  );
const target = { httpsPort, ca: readFileSync(rootCrt, 'utf8') };

let failures = 0;
async function check(id: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`ok   ${id}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

await check('AUT-4-AC6 GET / da 200 con CSP del Portal (script-src con hash, frame-ancestors none)', async () => {
  const res = await request(target, { path: '/' });
  assert.equal(res.status, 200);
  const csp = String(res.headers['content-security-policy'] ?? '');
  assert.match(csp, /script-src[^;]*'sha256-/);
  assert.match(csp, /frame-ancestors 'none'/);
});

await check('AUT-4-AC7 /v1/no-existe llega a Auth (404 JSON de Fastify con X-Request-Id)', async () => {
  const res = await request(target, { path: '/v1/no-existe' });
  assert.equal(res.status, 404);
  assert.match(String(res.headers['content-type']), /application\/json/);
  assert.match(String(res.headers['x-request-id']), /^req_[0-9a-f]{32}$/);
});

// AUT-6-AC7: desde AUT-6 el provider responde el discovery (antes era un 404 de Fastify).
await check('AUT-6-AC7 /oidc/.well-known/openid-configuration da 200 con issuer https://auth.localhost/oidc', async () => {
  const res = await request(target, { path: '/oidc/.well-known/openid-configuration' });
  assert.equal(res.status, 200);
  assert.equal((JSON.parse(res.body) as { issuer?: string }).issuer, 'https://auth.localhost/oidc');
  assert.match(String(res.headers['x-request-id']), /^req_[0-9a-f]{32}$/);
});

const form = (origin: string) =>
  request(target, {
    method: 'POST',
    path: '/',
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: Buffer.from('a=1'),
  });

await check('AUT-4-AC8 POST de formulario con Origin https://auth.localhost no da 403', async () => {
  const res = await form('https://auth.localhost');
  assert.notEqual(res.status, 403);
});

await check('AUT-4-AC8 POST de formulario con Origin http://localhost:5173 da 403', async () => {
  const res = await form('http://localhost:5173');
  assert.equal(res.status, 403);
});

if (failures > 0) {
  console.log(`${failures} chequeo(s) fallaron`);
  process.exit(1);
}
