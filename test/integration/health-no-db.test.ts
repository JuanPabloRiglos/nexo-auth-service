import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/app.ts';
import { createShutdown } from '../../src/observability/shutdown.ts';
import { buildTestConfig } from '../helpers/config.ts';
import { createFakeMailer } from '../helpers/fake-mailer.ts';
import { captureLogs } from '../helpers/logs.ts';

const REQ_ID = /^req_[0-9a-f]{32}$/;
// Puerto 1: nadie escucha, la conexión se rechaza al instante.
const DEAD_DB = 'postgres://u:S3CRET-MARK@127.0.0.1:1/x';

describe('health sin base de datos', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  const start = async () => {
    const logs = captureLogs();
    app = buildApp(buildTestConfig({ DATABASE_URL: DEAD_DB }), { logStream: logs.stream });
    await app.listen({ host: '127.0.0.1', port: 0 });
    return logs;
  };

  it('AUT-14-AC3: arranca con el mailer inyectado aunque no haya servidor SMTP', async () => {
    const mailer = createFakeMailer();
    app = buildApp(buildTestConfig({ DATABASE_URL: DEAD_DB, MAIL_SMTP_URL: 'smtp://127.0.0.1:1' }), { mailer });
    await app.ready();
    // AUT-30 D6: `app.mailer` es el inyectado envuelto por el guard; un destinatario reservado llega al interno.
    expect(mailer.sent).toEqual([]);
    await app.mailer.send({ to: 'ana@ejemplo.test', subject: 'S', text: 'T' });
    expect(mailer.sent).toHaveLength(1);
  });

  it('AUT-1-AC4: livez 200 sin tocar la DB, con X-Request-Id propio', async () => {
    await start();
    const res = await app.inject({ method: 'GET', url: '/livez', headers: { 'x-request-id': 'evil' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { status: 'ok' } });
    expect(res.headers['x-request-id']).toMatch(REQ_ID);
  });

  it('AUT-1-AC4: readyz 503 con el envelope exacto y sin filtrar host, usuario ni secreto', async () => {
    const logs = await start();
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    const requestId = res.headers['x-request-id'];
    expect(requestId).toMatch(REQ_ID);
    expect(res.json()).toEqual({
      error: {
        type: 'internal_error',
        code: 'SERVICE_UNAVAILABLE',
        message: 'El servicio no está listo para recibir tráfico.',
        requestId,
      },
    });
    expect(res.body).not.toMatch(/127\.0\.0\.1|ECONNREFUSED|S3CRET-MARK/);
    expect(logs.raw().filter((l) => l.includes('S3CRET-MARK'))).toEqual([]);
    // El error de pg va al log en warn.
    const warn = logs.lines().find((l) => l.level === 40 && l.msg === 'readiness check failed');
    expect(warn).toBeDefined();
    // Solo un subconjunto del error (nunca el cliente de pg con sus connectionParameters).
    expect(warn?.dbError).toMatchObject({ name: 'Error' });
    expect(logs.raw().join('\n')).not.toContain('connectionParameters');
  });

  it('AUT-1-AC4: sin listen (lifecycle starting) readyz da 503', async () => {
    app = buildApp(buildTestConfig({ DATABASE_URL: DEAD_DB }), { logStream: captureLogs().stream });
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
  });

  it('AUT-1-AC4: con el apagado empezado, readyz da 503 y el apagado es idempotente', async () => {
    await start();
    const exits: number[] = [];
    const shutdown = createShutdown({ app, lifecycle: app.lifecycle, exit: (c) => void exits.push(c) });
    const first = shutdown();
    expect(app.lifecycle.state).toBe('shutting_down');
    expect(shutdown()).toBe(first);
    await first;
    expect(exits).toEqual([0]);
  });

  it('AUT-1-AC4: lifecycle shutting_down -> readyz 503 con el envelope', async () => {
    await start();
    app.lifecycle.state = 'shutting_down';
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('SERVICE_UNAVAILABLE');
  });
});
