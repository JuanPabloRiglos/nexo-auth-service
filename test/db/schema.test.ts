import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';

import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

// Todo rechazo de la base afirma SQLSTATE y nombre de la constraint.
const expectDbError = async (promise: Promise<unknown>, code: string, constraint: string): Promise<void> => {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e as { code?: string; constraint?: string },
  );
  expect(err, 'se esperaba un rechazo de la base').toBeDefined();
  expect(err?.code).toBe(code);
  expect(err?.constraint).toBe(constraint);
};

describe('schema de identidad y organización', () => {
  let db: EphemeralDb;
  let client: pg.Client;

  beforeAll(async () => {
    db = await createMigratedDb();
    client = new pg.Client({ connectionString: db.url });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end().catch(() => undefined);
    await db?.drop();
  });

  const one = async (sql: string, params: unknown[] = []): Promise<string> => {
    const { rows } = await client.query<{ id: string }>(sql, params);
    return rows[0]?.id as string;
  };
  const newUser = () => one('INSERT INTO users DEFAULT VALUES RETURNING id');
  const newTenant = (name: string) => one('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [name]);

  it('AUT-5-AC4: email duplicado exacto en minúsculas viola el UNIQUE de email_normalized', async () => {
    const a = await newUser();
    const b = await newUser();
    await client.query("INSERT INTO user_emails (user_id, email_normalized) VALUES ($1, 'dup@example.com')", [a]);
    await expectDbError(
      client.query("INSERT INTO user_emails (user_id, email_normalized) VALUES ($1, 'dup@example.com')", [b]),
      '23505',
      'user_emails_email_normalized_key',
    );
  });

  it('AUT-5-AC4: email con mayúsculas viola el CHECK de minúsculas', async () => {
    const a = await newUser();
    await expectDbError(
      client.query("INSERT INTO user_emails (user_id, email_normalized) VALUES ($1, 'Mayus@example.com')", [a]),
      '23514',
      'user_emails_email_lowercase_check',
    );
  });

  it('AUT-5-AC4: access con membership y application de tenants distintos viola la FK compuesta', async () => {
    const tenantA = await newTenant('A');
    const tenantB = await newTenant('B');
    const user = await newUser();
    const membershipA = await one('INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id', [
      tenantA,
      user,
    ]);
    const appB = await one(
      "INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'app', 'App') RETURNING id",
      [tenantB],
    );
    await expectDbError(
      client.query(
        'INSERT INTO application_accesses (tenant_id, membership_id, application_id) VALUES ($1, $2, $3)',
        [tenantA, membershipA, appB],
      ),
      '23503',
      'application_accesses_application_fkey',
    );
  });

  it('AUT-5-AC4: access con application de un tenant y membership de otro viola la FK compuesta de membership', async () => {
    const tenantA = await newTenant('MA');
    const tenantB = await newTenant('MB');
    const user = await newUser();
    const membershipB = await one('INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id', [
      tenantB,
      user,
    ]);
    const appA = await one(
      "INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'ma', 'MA') RETURNING id",
      [tenantA],
    );
    await expectDbError(
      client.query(
        'INSERT INTO application_accesses (tenant_id, membership_id, application_id) VALUES ($1, $2, $3)',
        [tenantA, membershipB, appA],
      ),
      '23503',
      'application_accesses_membership_fkey',
    );
  });

  it('AUT-5-AC4: segunda credential password activa viola el UNIQUE parcial', async () => {
    const user = await newUser();
    await client.query("INSERT INTO credentials (user_id, kind, secret_hash) VALUES ($1, 'password', 'h1')", [user]);
    await expectDbError(
      client.query("INSERT INTO credentials (user_id, kind, secret_hash) VALUES ($1, 'password', 'h2')", [user]),
      '23505',
      'credentials_one_active_password_per_user_idx',
    );
  });

  it('AUT-5-AC4: segundo email primario del mismo user viola el UNIQUE parcial', async () => {
    const user = await newUser();
    await client.query(
      "INSERT INTO user_emails (user_id, email_normalized, is_primary) VALUES ($1, 'p1@example.com', true)",
      [user],
    );
    await expectDbError(
      client.query(
        "INSERT INTO user_emails (user_id, email_normalized, is_primary) VALUES ($1, 'p2@example.com', true)",
        [user],
      ),
      '23505',
      'user_emails_one_primary_per_user_idx',
    );
  });

  it('AUT-5-AC4: client confidencial sin hash viola el CHECK', async () => {
    const tenant = await newTenant('C');
    const app = await one(
      "INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'c', 'C') RETURNING id",
      [tenant],
    );
    await expectDbError(
      client.query("INSERT INTO oauth_clients (application_id, client_id, client_type) VALUES ($1, 'sin-hash', 'confidential')", [
        app,
      ]),
      '23514',
      'oauth_clients_confidential_secret_check',
    );
  });

  it('AUT-5-AC4: status fuera del CHECK en users y en oauth_clients', async () => {
    await expectDbError(
      client.query("INSERT INTO users (status) VALUES ('borrado')"),
      '23514',
      'users_status_check',
    );
    const tenant = await newTenant('D');
    const app = await one(
      "INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'd', 'D') RETURNING id",
      [tenant],
    );
    await expectDbError(
      client.query(
        "INSERT INTO oauth_clients (application_id, client_id, client_type, status, secret_hash) VALUES ($1, 'st', 'confidential', 'borrado', decode(repeat('00', 32), 'hex'))",
        [app],
      ),
      '23514',
      'oauth_clients_status_check',
    );
  });

  it('AUT-5-AC4: db:migrate:down de todas las migraciones deja la base sin las tablas', async () => {
    await db.migrate('down', Infinity);
    const { rows } = await client.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'pgmigrations'",
    );
    expect(rows).toEqual([]);
  });
});
