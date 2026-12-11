import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

// AUT-28 D1: migración applications-first-party (backfill por dueño y down).
describe('migración applications-first-party (AUT-28 D1)', () => {
  let db: EphemeralDb;
  let client: pg.Client;

  beforeAll(async () => {
    db = await createMigratedDb();
    client = new pg.Client({ connectionString: db.url });
    await client.connect();
  });
  afterAll(async () => {
    await client?.end();
    await db?.drop();
  });

  const column = () => client.query(
    "SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'applications' AND column_name = 'first_party'");

  it('AUT-28-AC5: el backfill marca true las apps sin dueño y false las con dueño; el default es false; el down quita la columna', async () => {
    await db.migrate('down', 3); // la purga de auditoría (hardening), AUT-29 (password-recovery) y applications-first-party
    expect((await column()).rows).toEqual([]);
    const tenant = (await client.query("INSERT INTO tenants (name) VALUES ('T') RETURNING id")).rows[0].id;
    const user = (await client.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
    await client.query("INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'sin-dueno', 'A')", [tenant]);
    await client.query("INSERT INTO applications (tenant_id, slug, name, owner_user_id) VALUES ($1, 'con-dueno', 'B', $2)", [tenant, user]);
    await db.migrate('up');
    const { rows } = await client.query('SELECT slug, first_party FROM applications ORDER BY slug');
    expect(rows).toEqual([{ slug: 'con-dueno', first_party: false }, { slug: 'sin-dueno', first_party: true }]);
    expect((await column()).rows).toEqual([{ data_type: 'boolean', is_nullable: 'NO', column_default: 'false' }]);
    await client.query("INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'nueva', 'C')", [tenant]);
    expect((await client.query("SELECT first_party FROM applications WHERE slug = 'nueva'")).rows).toEqual([{ first_party: false }]);
  });
});
