import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/app.ts';
import { buildTestConfig } from '../helpers/config.ts';
import { captureLogs } from '../helpers/logs.ts';
import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

describe('readyz con PostgreSQL real', () => {
  let app: FastifyInstance | undefined;
  let db: EphemeralDb | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
    await db?.drop();
    db = undefined;
  });

  it('AUT-1-AC6: con DB, readyz responde 200 y livez también', async () => {
    // AUT-30 D4: /readyz exige el esquema al día, así que la base va migrada.
    db = await createMigratedDb();
    app = buildApp(buildTestConfig({ DATABASE_URL: db.url }), { logStream: captureLogs().stream });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const ready = await app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ data: { status: 'ok' } });
    expect((await app.inject({ method: 'GET', url: '/livez' })).statusCode).toBe(200);
  });
});
