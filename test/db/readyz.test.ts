import { describe, it, expect, afterEach } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/app.ts';
import { buildTestConfig } from '../helpers/config.ts';
import { captureLogs } from '../helpers/logs.ts';
import { testDatabaseUrl, withDatabase } from './helpers.ts';

describe('readyz con PostgreSQL real', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  // La base de tests se crea sola si no existe (el compose solo crea `nexo_auth`).
  const ensureTestDatabase = async (): Promise<void> => {
    const name = new URL(testDatabaseUrl()).pathname.slice(1);
    const admin = new pg.Client({ connectionString: withDatabase(testDatabaseUrl(), 'postgres') });
    await admin.connect();
    try {
      const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
      if (!rowCount) await admin.query(`CREATE DATABASE "${name.replaceAll('"', '""')}"`);
    } finally {
      await admin.end();
    }
  };

  it('AUT-1-AC6: con DB, readyz responde 200 y livez también', async () => {
    await ensureTestDatabase();
    app = buildApp(buildTestConfig({ DATABASE_URL: testDatabaseUrl() }), { logStream: captureLogs().stream });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const ready = await app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ data: { status: 'ok' } });
    expect((await app.inject({ method: 'GET', url: '/livez' })).statusCode).toBe(200);
  });
});
