import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/app.ts';
import { buildTestConfig } from '../helpers/config.ts';
import { captureLogs, type CapturedLogs } from '../helpers/logs.ts';

const CENSOR = '[Redacted]';

// Se busca en el texto crudo de todas las líneas, en cualquier campo (incluido `msg`).
const expectNoSentinel = (logs: CapturedLogs, sentinels: string[]): void => {
  const raw = logs.raw();
  for (const sentinel of sentinels) {
    expect(raw.filter((l) => l.includes(sentinel)), `"${sentinel}" aparece en el log`).toEqual([]);
  }
};

describe('logger estructurado y redactado', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  it('AUT-1-AC5: un objeto logueado a mano sale con los campos sensibles censurados', async () => {
    const logs = captureLogs();
    app = buildApp(buildTestConfig({ LOG_LEVEL: 'info' }), { logStream: logs.stream });
    app.get('/test/log', async (request) => {
      request.log.info(
        {
          req: { headers: { authorization: 'Bearer S3CRET-A' } },
          password: 'S3CRET-B',
          token: 'TCK-C',
          nested: { code: 'COD-D' },
          cfg: { connectionString: 'postgres://u:CONN-E@h/db' },
        },
        'x',
      );
      return { ok: true };
    });

    expect((await app.inject({ method: 'GET', url: '/test/log' })).statusCode).toBe(200);
    expectNoSentinel(logs, ['S3CRET-A', 'S3CRET-B', 'TCK-C', 'COD-D', 'CONN-E']);

    const line = logs.lines().find((entry) => entry.msg === 'x');
    expect(line).toBeDefined(); // redacción, no borrado de la línea
    expect(line).toMatchObject({
      password: CENSOR,
      token: CENSOR,
      nested: { code: CENSOR },
      cfg: { connectionString: CENSOR },
      service: 'nexo-auth-service',
    });
  });

  it('AUT-1-AC5: un 404 con code y state en la query no los loguea', async () => {
    const logs = captureLogs();
    app = buildApp(buildTestConfig({ LOG_LEVEL: 'info' }), { logStream: logs.stream });
    const res = await app.inject({ method: 'GET', url: '/x?code=COD-E&state=ST-F' });
    expect(res.statusCode).toBe(404);
    expectNoSentinel(logs, ['COD-E', 'ST-F']);
    const lines = logs.lines();
    expect(lines.some((l) => typeof l.msg === 'string' && l.msg.includes('GET:/x not found'))).toBe(true);
    const reqIds = lines.map((l) => l.reqId).filter((id) => id !== undefined);
    expect(reqIds.length).toBeGreaterThan(0);
    for (const id of reqIds) expect(id).toMatch(/^req_[0-9a-f]{32}$/);
  });
});
