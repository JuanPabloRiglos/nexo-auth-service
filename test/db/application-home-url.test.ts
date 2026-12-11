import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

describe('applications.home_url (AUT-7)', () => {
  let db: EphemeralDb;
  let client: pg.Client;
  let tenantId: string;
  let n = 0;

  beforeAll(async () => {
    db = await createMigratedDb();
    client = new pg.Client({ connectionString: db.url });
    await client.connect();
    tenantId = (
      await client.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Home URL Tenant') RETURNING id")
    ).rows[0]!.id;
  });

  afterAll(async () => {
    await client?.end().catch(() => undefined);
    await db?.drop();
  });

  const insertApp = (homeUrl: string | null) =>
    client.query('INSERT INTO applications (tenant_id, slug, name, home_url) VALUES ($1, $2, $3, $4)', [
      tenantId,
      `app-${++n}`,
      'App',
      homeUrl,
    ]);

  it('AUT-7-AC1: el CHECK rechaza javascript:, relativas, espacios y más de 2048 con applications_home_url_check', async () => {
    for (const bad of ['javascript:x', '/inicio', 'https://x.com/a b', `https://x.com/${'a'.repeat(2048)}`, 'ftp://x.com/']) {
      const err = await insertApp(bad).then(
        () => undefined,
        (e: unknown) => e as { code?: string; constraint?: string },
      );
      expect({ bad: bad.slice(0, 30), code: err?.code, constraint: err?.constraint }).toEqual({
        bad: bad.slice(0, 30),
        code: '23514',
        constraint: 'applications_home_url_check',
      });
    }
  });

  it('AUT-7-AC1: el CHECK acepta NULL, https y http (la regla fina del host es de home-url.ts)', async () => {
    await insertApp(null);
    await insertApp('https://brujula.example.com/');
    await insertApp('http://evil.example.com/');
    const { rows } = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM applications');
    expect(rows[0]?.n).toBe(3);
  });

  it('AUT-7-AC1: down quita la columna y el constraint; up de nuevo los recrea', async () => {
    await client.query('TRUNCATE applications CASCADE');
    await db.migrate('down', 9); // Primero la función de purga de auditoría (hardening), AUT-29 (password-recovery), AUT-28, AUT-22 (console-apps), AUT-18 (account), AUT-21, AUT-16 (auditoría), AUT-17 y luego AUT-7.
    const cols = await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'applications' AND column_name = 'home_url'");
    expect(cols.rowCount).toBe(0);
    const cons = await client.query("SELECT 1 FROM pg_constraint WHERE conname = 'applications_home_url_check'");
    expect(cons.rowCount).toBe(0);
    await db.migrate('up');
    const back = await client.query("SELECT 1 FROM pg_constraint WHERE conname = 'applications_home_url_check'");
    expect(back.rowCount).toBe(1);
  });
});
