import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import pg from 'pg';
import { runner } from 'node-pg-migrate';

import { testDatabaseUrl, withDatabase } from './helpers.ts';

const DB_NAME = `auth_test_${randomBytes(6).toString('hex')}`;
const FIXTURES = fileURLToPath(new URL('../fixtures/migrations', import.meta.url));

describe('runner de migraciones', () => {
  const admin = new pg.Client({ connectionString: withDatabase(testDatabaseUrl(), 'postgres') });
  const databaseUrl = withDatabase(testDatabaseUrl(), DB_NAME);

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  });

  afterAll(async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.end();
  });

  const tableExists = async (): Promise<boolean> => {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      const { rows } = await client.query("SELECT to_regclass('public.fixture_probe') AS t");
      return rows[0].t !== null;
    } finally {
      await client.end();
    }
  };

  const options = (direction: 'up' | 'down') => ({
    databaseUrl,
    dir: FIXTURES,
    direction,
    migrationsTable: 'pgmigrations',
    count: direction === 'down' ? 1 : Infinity,
    log: () => undefined,
  });

  it('AUT-1-AC7: up crea la tabla de la fixture y down la borra', async () => {
    expect(await tableExists()).toBe(false);
    await runner(options('up'));
    expect(await tableExists()).toBe(true);
    await runner(options('down'));
    expect(await tableExists()).toBe(false);
  });
});
