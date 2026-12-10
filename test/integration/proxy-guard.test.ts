import { connect } from 'node:net';

import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.ts';
import { buildTestConfig } from '../helpers/config.ts';
import { captureLogs } from '../helpers/logs.ts';

// Puerto 1: nadie escucha. El guard corre antes de cualquier acceso a la DB.
const DEAD_DB = 'postgres://u:p@127.0.0.1:1/x';
const EDGE = '172.29.10.10';
const ISSUER = 'https://auth.localhost:8443/oidc';
const GOOD = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'auth.localhost:8443' };

describe('guard de proxy (AUTH-013 d4)', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  const start = (env: Record<string, string> = {}) => {
    app = buildApp(buildTestConfig({ DATABASE_URL: DEAD_DB, ...env }), { logStream: captureLogs().stream });
    app.get('/_probe', async (request) => ({
      ip: request.ip,
      headers: Object.fromEntries(
        ['forwarded', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-port',
          'x-forwarded-prefix', 'x-real-ip'].map((h) => [h, request.raw.headers[h] ?? null]),
      ),
    }));
    return app;
  };
  const exposed = () =>
    start({ HOST: '0.0.0.0', TRUSTED_PROXIES: EDGE, OIDC_ISSUER: ISSUER, NODE_ENV: 'test' });

  const get = (url: string, remoteAddress: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url, remoteAddress, headers });

  it('AUT-13-AC2: un peer no confiable pierde los siete encabezados de proxy (en loopback)', async () => {
    start({ TRUSTED_PROXIES: '127.0.0.1' });
    const res = await get('/_probe', '::1', {
      forwarded: 'for=1.1.1.1', 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https',
      'x-forwarded-host': 'evil.example', 'x-forwarded-port': '443', 'x-forwarded-prefix': '/x', 'x-real-ip': '1.2.3.4',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.values(body.headers).every((v) => v === null)).toBe(true);
    expect(body.ip).toBe('::1');
  });

  it('AUT-13-AC2: un peer confiable conserva sus encabezados', async () => {
    start({ TRUSTED_PROXIES: '127.0.0.1' });
    const res = await get('/_probe', '127.0.0.1', { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' });
    expect(res.json().headers).toMatchObject({ 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' });
    expect(res.json().ip).toBe('203.0.113.9');
  });

  it('AUT-13-AC3: en proxied un peer no confiable recibe 403 UNTRUSTED_PEER (el envelope no cita encabezados); /livez y /readyz pasan', async () => {
    exposed();
    for (const url of ['/oidc/.well-known/openid-configuration', '/oidc/auth?client_id=x', '/v1/portal/account', '/_probe']) {
      const res = await get(url, '172.29.10.11', { ...GOOD, 'x-real-ip': 'valor-del-encabezado' });
      expect(res.statusCode, url).toBe(403);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toEqual({
        error: { type: 'authorization_error', code: 'UNTRUSTED_PEER', message: 'Forbidden', requestId: res.headers['x-request-id'] },
      });
    }
    const post = await app.inject({ method: 'POST', url: '/v1/portal/sessions', remoteAddress: '172.29.10.11', payload: {} });
    expect(post.statusCode).toBe(403);
    expect((await get('/livez', '172.29.10.11')).statusCode).toBe(200);
    expect((await get('/readyz', '172.29.10.11')).statusCode).not.toBe(403);
    // otro peer no confiable también puede consultar los health checks.
    expect((await get('/livez', '203.0.113.1')).statusCode).toBe(200);
  });

  it('AUT-13-AC4: peer confiable con X-Forwarded-Proto ausente o distinto de https -> 400 INSECURE_TRANSPORT', async () => {
    exposed();
    for (const proto of [undefined, 'http', 'https, http', 'HTTPS ', '']) {
      const headers: Record<string, string> = { 'x-forwarded-host': 'auth.localhost:8443' };
      if (proto !== undefined) headers['x-forwarded-proto'] = proto;
      const res = await get('/_probe', EDGE, headers);
      expect(res.statusCode, String(proto)).toBe(400);
      expect(res.json()).toEqual({
        error: { type: 'validation_error', code: 'INSECURE_TRANSPORT', message: 'HTTPS required', requestId: res.headers['x-request-id'] },
      });
    }
  });

  it('AUT-13-AC4: host efectivo distinto o múltiple -> 421 MISDIRECTED_REQUEST', async () => {
    exposed();
    const cases: Record<string, string>[] = [
      { ...GOOD, 'x-forwarded-host': 'evil.example' },
      { ...GOOD, 'x-forwarded-host': 'auth.localhost:8443, evil.example' },
      { ...GOOD, 'x-forwarded-host': 'auth.localhost' },
      { 'x-forwarded-proto': 'https', host: 'evil.example' },
      { 'x-forwarded-proto': 'https', host: 'auth.localhost:8443, evil.example' },
    ];
    for (const headers of cases) {
      const res = await get('/_probe', EDGE, headers);
      expect(res.statusCode, JSON.stringify(headers)).toBe(421);
      expect(res.json()).toEqual({
        error: { type: 'validation_error', code: 'MISDIRECTED_REQUEST', message: 'Misdirected request', requestId: res.headers['x-request-id'] },
      });
      expect(JSON.stringify(res.json())).not.toContain('evil');
    }
  });

  it('AUT-13-AC4: un request-target en forma absoluta -> 421 aunque Host y X-Forwarded-Proto sean correctos', async () => {
    start({ HOST: '0.0.0.0', TRUSTED_PROXIES: '127.0.0.1', OIDC_ISSUER: ISSUER, NODE_ENV: 'test' });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const port = Number(new URL(address).port);
    const send = (target: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1');
        let data = '';
        socket.on('connect', () =>
          socket.write(
            `GET ${target} HTTP/1.1\r\nHost: auth.localhost:8443\r\nX-Forwarded-Proto: https\r\nConnection: close\r\n\r\n`,
          ),
        );
        socket.on('data', (chunk) => (data += chunk.toString()));
        socket.on('end', () => resolve(data));
        socket.on('error', reject);
      });
    const absolute = await send('http://evil.example/oidc/.well-known/openid-configuration');
    expect(absolute).toMatch(/^HTTP\/1\.1 421 /);
    expect(absolute).toContain('MISDIRECTED_REQUEST');
    expect(absolute).not.toContain('evil.example/oidc');
    // Control: la misma ruta en forma de origen pasa y usa el host del issuer.
    const normal = await send('/oidc/.well-known/openid-configuration');
    expect(normal).toMatch(/^HTTP\/1\.1 200 /);
    expect(normal).toContain(`${ISSUER}/auth`);
  });

  it('AUT-13-AC4: el host se compara en minúsculas y sin X-Forwarded-Host vale Host', async () => {
    exposed();
    expect((await get('/_probe', EDGE, { ...GOOD, 'x-forwarded-host': 'AUTH.localhost:8443' })).statusCode).toBe(200);
    expect((await get('/_probe', EDGE, { ...GOOD, 'x-forwarded-host': 'auth.localhost:8443' })).statusCode).toBe(200);
    expect((await get('/_probe', EDGE, { 'x-forwarded-proto': 'https', host: 'Auth.Localhost:8443' })).statusCode).toBe(200);
  });

  it('AUT-13-AC4: la discovery responde 200 con el issuer exacto y endpoints bajo el issuer', async () => {
    exposed();
    const res = await get('/oidc/.well-known/openid-configuration', EDGE, { ...GOOD, 'x-forwarded-host': 'AUTH.localhost:8443' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.issuer).toBe(ISSUER);
    expect(body.authorization_endpoint.startsWith(ISSUER)).toBe(true);
  });

  it('AUT-13-AC6: request.ip es la dirección más a la derecha que no es un proxy confiable', async () => {
    exposed();
    const res = await get('/_probe', EDGE, { ...GOOD, 'x-forwarded-for': '198.51.100.4, 203.0.113.7' });
    expect(res.json().ip).toBe('203.0.113.7');
    const chained = await get('/_probe', EDGE, { ...GOOD, 'x-forwarded-for': '203.0.113.7, 172.29.10.10' });
    expect(chained.json().ip).toBe('203.0.113.7');
  });

  it('AUT-13: en loopback no cambia nada para un peer confiable sin encabezados', async () => {
    start();
    expect((await get('/_probe', '127.0.0.1')).statusCode).toBe(200);
  });
});
