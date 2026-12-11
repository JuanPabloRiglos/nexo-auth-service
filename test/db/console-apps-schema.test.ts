import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

const expectDbError = async (promise: Promise<unknown>, code: string, constraint?: string): Promise<void> => {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e as { code?: string; constraint?: string },
  );
  expect(err, 'se esperaba un rechazo de la base').toBeDefined();
  expect(err?.code).toBe(code);
  if (constraint !== undefined) expect(err?.constraint).toBe(constraint);
};

const NEW_ACTIONS = [
  'app.created',
  'app.updated',
  'app.secret_rotated',
  'app.paused',
  'app.resumed',
  'app.deleted',
  'app.suspended',
  'app.unsuspended',
  'app.owner_assigned',
  'app.person.blocked',
  'app.person.reactivated',
];
const OLD_ACTIONS = [
  'auth.login.succeeded',
  'auth.login.failed',
  'auth.signup.code_requested',
  'auth.signup.code_failed',
  'auth.signup.account_created',
  'auth.signup.app_linked',
  'auth.refresh.reuse_detected',
  'auth.logout',
  'auth.user.suspended',
  'auth.user.reactivated',
  'auth.access.self_granted',
];
const OLD_SCOPES = ['login_email', 'login_ip', 'signup_email', 'signup_ip', 'signup_verify_ip', 'signup_verify_email'];

// AUT-22 D1: migración console-apps (dueño de app, pausa, último ingreso, índices y CHECK ampliados).
describe('migración console-apps (AUT-22 D1)', () => {
  let db: EphemeralDb;
  let client: pg.Client;
  let tenantId: string;
  let userId: string;
  let applicationId: string;

  beforeAll(async () => {
    db = await createMigratedDb();
    client = new pg.Client({ connectionString: db.url });
    await client.connect();
    tenantId = (await client.query("INSERT INTO tenants (name) VALUES ('T') RETURNING id")).rows[0].id;
    userId = (await client.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
    applicationId = (
      await client.query("INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'app', 'App') RETURNING id", [tenantId])
    ).rows[0].id;
  });
  afterAll(async () => {
    await client?.end().catch(() => undefined);
    await db?.drop();
  });

  const audit = (action: string) =>
    client.query("INSERT INTO audit_events (occurred_at, action, request_id, metadata) VALUES (now(), $1, 'req_1', '{}'::jsonb)", [action]);
  const throttle = (scope: string) =>
    client.query('INSERT INTO login_throttle (scope, key_hash, tat) VALUES ($1, $2, now())', [scope, randomBytes(32)]);
  const indexNames = async () =>
    (await client.query("SELECT indexname FROM pg_indexes WHERE indexname IN ('applications_owner_user_id_idx', 'oidc_payloads_client_id_idx')"))
      .rows.map((r) => r.indexname as string).sort();

  it('AUT-22-AC1: owner_user_id acepta NULL y un user existente; rechaza uno inexistente con 23503', async () => {
    const { rows } = await client.query('SELECT owner_user_id FROM applications WHERE id = $1', [applicationId]);
    expect(rows[0].owner_user_id).toBeNull();
    await client.query('UPDATE applications SET owner_user_id = $1 WHERE id = $2', [userId, applicationId]);
    await expectDbError(
      client.query('UPDATE applications SET owner_user_id = $1 WHERE id = $2', ['0198a0b2-0000-7000-8000-00000000ffff', applicationId]),
      '23503',
    );
    await client.query('UPDATE applications SET owner_user_id = NULL WHERE id = $1', [applicationId]);
  });

  it("AUT-22-AC1: applications.status acepta 'paused' y rechaza 'borrada' con 23514", async () => {
    await client.query("UPDATE applications SET status = 'paused' WHERE id = $1", [applicationId]);
    await expectDbError(
      client.query("UPDATE applications SET status = 'borrada' WHERE id = $1", [applicationId]),
      '23514',
      'applications_status_check',
    );
    await client.query("UPDATE applications SET status = 'active' WHERE id = $1", [applicationId]);
  });

  it('AUT-22-AC1: application_accesses.last_login_at existe y es nullable', async () => {
    const { rows } = await client.query(
      "SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'application_accesses' AND column_name = 'last_login_at'",
    );
    expect(rows).toEqual([{ data_type: 'timestamp with time zone', is_nullable: 'YES' }]);
  });

  it('AUT-22-AC1: scopes account_write y app_create pasan en login_throttle; otro da 23514', async () => {
    for (const scope of ['account_write', 'app_create', ...OLD_SCOPES]) await throttle(scope);
    await expectDbError(throttle('otro'), '23514', 'login_throttle_scope_check');
  });

  it('AUT-22-AC1: las 11 acciones nuevas y las anteriores pasan en audit_events; app.otra da 23514', async () => {
    for (const action of [...NEW_ACTIONS, ...OLD_ACTIONS]) await audit(action);
    await expectDbError(audit('app.otra'), '23514', 'audit_events_action_check');
  });

  it('AUT-22-AC1: existen los dos índices', async () => {
    expect(await indexNames()).toEqual(['applications_owner_user_id_idx', 'oidc_payloads_client_id_idx']);
    const { rows } = await client.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'applications_owner_user_id_idx'");
    expect(rows[0].indexdef).toMatch(/WHERE \(?owner_user_id IS NOT NULL/);
    const clientIdx = await client.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'oidc_payloads_client_id_idx'");
    expect(clientIdx.rows[0].indexdef).toContain("clientId");
  });

  it('AUT-22-AC1: el down deja el esquema como antes (sin filas nuevas) y el up lo restaura', async () => {
    await client.query('TRUNCATE audit_events, login_throttle');
    await client.query("UPDATE applications SET status = 'active'");
    await db.migrate('down', 4); // Primero la función de purga de auditoría (hardening), AUT-29 (password-recovery), AUT-28 (first-party), luego esta.
    expect(await indexNames()).toEqual([]);
    const cols = await client.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE (table_name = 'applications' AND column_name = 'owner_user_id')
           OR (table_name = 'application_accesses' AND column_name = 'last_login_at')`,
    );
    expect(cols.rows).toEqual([]);
    await expectDbError(
      client.query("UPDATE applications SET status = 'paused'"),
      '23514',
      'applications_status_check',
    );
    await expectDbError(throttle('account_write'), '23514', 'login_throttle_scope_check');
    await expectDbError(audit('app.created'), '23514', 'audit_events_action_check');
    // Los CHECK viejos siguen aceptando su lista completa (se cae auth.access.self_granted si la lista vuelve vieja).
    for (const action of OLD_ACTIONS) await audit(action);
    for (const scope of OLD_SCOPES) await throttle(scope);
    await client.query('TRUNCATE audit_events, login_throttle');
    await db.migrate('up');
    await audit('app.created');
    await throttle('app_create');
  });
});
