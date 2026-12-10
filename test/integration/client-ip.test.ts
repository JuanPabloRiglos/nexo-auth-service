import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/shared/config.ts';
import { BASE_ENV, buildTestConfig } from '../helpers/config.ts';
import { captureLogs } from '../helpers/logs.ts';

// Puerto 1: nadie escucha; las rutas de /oidc fallan rápido, y a este test no le importa el
// status de las primeras 300, solo que no sea 429.
const DEAD_DB = 'postgres://u:p@127.0.0.1:1/x';

describe('IP real y freno grueso (AUT-8, D4/D5)', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  const start = (env: Record<string, string> = {}) => {
    app = buildApp(buildTestConfig({ DATABASE_URL: DEAD_DB, ...env }), { logStream: captureLogs().stream });
    app.get('/_ip', async (request) => ({ ip: request.ip }));
    return app;
  };

  it('AUT-8-AC8: con peer loopback, request.ip es el último X-Forwarded-For; con peer no loopback se ignora el header', async () => {
    start();
    const viaProxy = await app.inject({ method: 'GET', url: '/_ip', headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.7' } });
    expect(viaProxy.json()).toEqual({ ip: '203.0.113.7' });
    const spoof = await app.inject({
      method: 'GET',
      url: '/_ip',
      remoteAddress: '192.0.2.1',
      headers: { 'x-forwarded-for': '203.0.113.7' },
    });
    expect(spoof.json()).toEqual({ ip: '192.0.2.1' });
  });

  // AUT-13: HOST=0.0.0.0 ya no se rechaza por el modo proxy de Koa; exige TRUSTED_PROXIES escrita a mano.
  it('AUT-8-AC8: loadConfig sigue sin aceptar HOST=0.0.0.0 a secas (AUT-13: exige TRUSTED_PROXIES)', () => {
    const result = loadConfig({ ...BASE_ENV, HOST: '0.0.0.0' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain('/TRUSTED_PROXIES');
  });

  const expectFlood = (res: { statusCode: number; headers: Record<string, unknown>; json(): any }) => {
    expect(res.statusCode).toBe(429);
    const retry = Number(res.headers['retry-after']);
    expect(Number.isInteger(retry) && retry >= 1 && retry <= 60).toBe(true);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({
      error: { type: 'rate_limit', code: 'RATE_LIMITED', message: 'Too many attempts', requestId: res.headers['x-request-id'] },
    });
  };

  it('AUT-8-AC8: la request 301 de una IP en la ventana da 429 en GET /oidc/auth; otra IP no', async () => {
    start();
    const ip = { 'x-forwarded-for': '203.0.113.20' };
    for (let i = 0; i < 300; i++) {
      const res = await app.inject({ method: 'GET', url: '/oidc/auth', headers: ip });
      expect(res.statusCode, `request ${i + 1}`).not.toBe(429);
    }
    expectFlood(await app.inject({ method: 'GET', url: '/oidc/auth?client_id=x', headers: ip }));
    const other = await app.inject({ method: 'GET', url: '/oidc/auth', headers: { 'x-forwarded-for': '203.0.113.21' } });
    expect(other.statusCode).not.toBe(429);
  });

  it('AUT-8-AC8: la request 301 da 429 también en POST /oidc/token', async () => {
    start();
    const ip = { 'x-forwarded-for': '203.0.113.30' };
    for (let i = 0; i < 300; i++) {
      const res = await app.inject({ method: 'POST', url: '/oidc/token', headers: ip, payload: 'grant_type=x' });
      expect(res.statusCode, `request ${i + 1}`).not.toBe(429);
    }
    expectFlood(await app.inject({ method: 'POST', url: '/oidc/token', headers: ip, payload: 'grant_type=x' }));
  });

  it('AUT-8-AC8: /livez y /readyz nunca se frenan ni cuentan', async () => {
    start();
    const ip = { 'x-forwarded-for': '203.0.113.40' };
    for (let i = 0; i < 305; i++) {
      expect((await app.inject({ method: 'GET', url: '/livez', headers: ip })).statusCode).toBe(200);
    }
    for (let i = 0; i < 305; i++) {
      expect((await app.inject({ method: 'GET', url: '/readyz', headers: ip })).statusCode).not.toBe(429);
    }
    // y no consumieron el cupo: la 1.ª de /oidc sigue pasando
    expect((await app.inject({ method: 'GET', url: '/oidc/auth', headers: ip })).statusCode).not.toBe(429);
  });

  it('AUT-8-AC8: el tope de claves del mapa expulsa la más vieja (no rechaza al saturarse)', async () => {
    start({ REQUEST_LIMIT_PER_MIN: '2' });
    const hit = (ip: string) => app.inject({ method: 'GET', url: '/_ip', headers: { 'x-forwarded-for': ip } });
    expect((await hit('10.0.0.1')).statusCode).not.toBe(429);
    expect((await hit('10.0.0.1')).statusCode).not.toBe(429);
    expect((await hit('10.0.0.1')).statusCode).toBe(429);
    // 10 000 IPs distintas más: la primera es expulsada y vuelve a empezar de cero.
    for (let i = 0; i < 10_000; i++) await hit(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${(i & 255) + 2}`);
    expect((await hit('10.0.0.1')).statusCode).not.toBe(429);
  }, 120_000);
});
