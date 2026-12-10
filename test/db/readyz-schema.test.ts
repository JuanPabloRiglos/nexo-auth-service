import { describe, it, expect, afterEach } from 'vitest';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/app.ts';
import { buildTestConfig } from '../helpers/config.ts';
import { captureLogs } from '../helpers/logs.ts';
import { createEmptyDb, type EphemeralDb } from './ephemeral.ts';

const tableCount = async (url: string): Promise<number> => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
    return (rows[0] as { n: number }).n;
  } finally {
    await client.end();
  }
};

describe('readyz y el esquema (AUT-30 D4)', () => {
  let app: FastifyInstance | undefined;
  let db: EphemeralDb | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
    await db?.drop();
    db = undefined;
  });

  const start = async (logs = captureLogs()) => {
    db = await createEmptyDb();
    app = buildApp(buildTestConfig({ DATABASE_URL: db.url }), { logStream: logs.stream });
    await app.listen({ host: '127.0.0.1', port: 0 });
    return { logs, db };
  };

  it('AUT-30-AC3: base vacía -> livez 200, readyz 503 y el servicio no migra; tras migrar -> 200', async () => {
    const { logs, db: ephemeral } = await start();
    expect((await app!.inject({ method: 'GET', url: '/livez' })).statusCode).toBe(200);
    const behind = await app!.inject({ method: 'GET', url: '/readyz' });
    expect(behind.statusCode).toBe(503);
    expect(behind.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    expect(await tableCount(ephemeral.url)).toBe(0);
    expect(logs.lines().some((l) => l.msg === 'readiness: schema behind')).toBe(true);

    await ephemeral.migrate('up');
    const ready = await app!.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ data: { status: 'ok' } });
  });

  it('AUT-30-AC3: con una fila de pgmigrations borrada -> 503; con migraciones de más -> 200; el log no trae nombres', async () => {
    const { logs, db: ephemeral } = await start();
    await ephemeral.migrate('up');
    const client = new pg.Client({ connectionString: ephemeral.url });
    await client.connect();
    try {
      await client.query("INSERT INTO pgmigrations (name, run_on) VALUES ('9999999999999_del-futuro', 'epoch')");
      expect((await app!.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);
      const { rows } = await client.query<{ name: string }>('SELECT name FROM pgmigrations ORDER BY id LIMIT 1');
      const victim = rows[0]!.name;
      await client.query('DELETE FROM pgmigrations WHERE name = $1', [victim]);
      expect((await app!.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(503);
      expect(logs.raw().join('\n')).not.toContain(victim);
    } finally {
      await client.end();
    }
  });
});
