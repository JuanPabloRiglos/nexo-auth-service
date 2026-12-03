import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

// Todo rechazo de la base afirma SQLSTATE y nombre de la constraint.
const expectDbError = async (promise: Promise<unknown>, code: string, constraint?: string): Promise<void> => {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e as { code?: string; constraint?: string },
  );
  expect(err, 'se esperaba un rechazo de la base').toBeDefined();
  expect(err?.code).toBe(code);
  if (constraint !== undefined) expect(err?.constraint).toBe(constraint);
};

describe('schema de login_throttle y audit_events (AUT-8)', () => {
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

  const insertThrottle = (scope: string, key: Buffer) =>
    client.query('INSERT INTO login_throttle (scope, key_hash, tat) VALUES ($1, $2, now())', [scope, key]);
  const insertAudit = (overrides: { action?: string; metadata?: string; actor?: string | null } = {}) =>
    client.query(
      `INSERT INTO audit_events (occurred_at, action, actor_user_id, request_id, metadata)
       VALUES (now(), $1, $2, 'req_x', $3::jsonb) RETURNING id`,
      [overrides.action ?? 'auth.login.failed', overrides.actor ?? null, overrides.metadata ?? '{}'],
    );

  it('AUT-8-AC1: login_throttle rechaza un scope fuera de la lista (CHECK)', async () => {
    await expectDbError(insertThrottle('otro', randomBytes(32)), '23514', 'login_throttle_scope_check');
    await insertThrottle('login_email', randomBytes(32));
    await insertThrottle('login_ip', randomBytes(32));
  });

  it('AUT-8-AC1: login_throttle rechaza un key_hash que no mide 32 bytes (CHECK)', async () => {
    await expectDbError(insertThrottle('login_ip', randomBytes(31)), '23514', 'login_throttle_key_hash_check');
    await expectDbError(insertThrottle('login_ip', randomBytes(33)), '23514', 'login_throttle_key_hash_check');
  });

  it('AUT-8-AC1: login_throttle tiene PK (scope, key_hash)', async () => {
    const key = randomBytes(32);
    await insertThrottle('login_ip', key);
    await expectDbError(insertThrottle('login_ip', key), '23505', 'login_throttle_pkey');
    await insertThrottle('login_email', key); // otro scope, misma clave: permitido
  });

  it('AUT-8-AC6: audit_events rechaza una action fuera de la allowlist', async () => {
    await expectDbError(insertAudit({ action: 'auth.login.hack' }), '23514', 'audit_events_action_check');
    await insertAudit({ action: 'auth.login.succeeded' });
  });

  it('AUT-8-AC6: audit_events exige metadata objeto de hasta 2048 bytes', async () => {
    await expectDbError(insertAudit({ metadata: '[]' }), '23514', 'audit_events_metadata_object_check');
    await expectDbError(insertAudit({ metadata: '"texto"' }), '23514', 'audit_events_metadata_object_check');
    await expectDbError(
      insertAudit({ metadata: JSON.stringify({ x: 'a'.repeat(2100) }) }),
      '23514',
      'audit_events_metadata_size_check',
    );
  });

  it('AUT-8-AC6: un UPDATE de audit_events se rechaza (append-only) y el DELETE sigue abierto', async () => {
    const { rows } = await insertAudit();
    const id = rows[0].id as string;
    await expectDbError(client.query("UPDATE audit_events SET request_id = 'otro' WHERE id = $1", [id]), '55000');
    const { rows: still } = await client.query('SELECT request_id FROM audit_events WHERE id = $1', [id]);
    expect(still[0].request_id).toBe('req_x');
    // Cualquier columna cuenta: el trigger no puede ser `UPDATE OF <columnas>`.
    const { rows: u } = await client.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const updates: [string, unknown[]][] = [
      ["metadata = '{\"emailHash\": \"x\"}'::jsonb", []],
      ['actor_user_id = $2', [u[0].id]],
      ["action = 'auth.login.succeeded'", []],
      ["ip = '203.0.113.7'", []],
      ['tenant_id = $2', [u[0].id]],
      ['occurred_at = now() + interval \'1 day\'', []],
    ];
    for (const [set, params] of updates) {
      await expectDbError(client.query(`UPDATE audit_events SET ${set} WHERE id = $1`, [id, ...params]), '55000');
    }
    const { rows: intact } = await client.query('SELECT metadata, actor_user_id, action FROM audit_events WHERE id = $1', [id]);
    expect(intact[0]).toEqual({ metadata: {}, actor_user_id: null, action: 'auth.login.failed' });
    await client.query('DELETE FROM audit_events WHERE id = $1', [id]); // la retención es de AUT-13
  });

  it('AUT-8-AC6: borrar un user auditado se rechaza por la FK (RESTRICT, 23001)', async () => {
    const { rows: u } = await client.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    await insertAudit({ actor: u[0].id });
    await expectDbError(
      client.query('DELETE FROM users WHERE id = $1', [u[0].id]),
      '23001',
      'audit_events_actor_user_id_fkey',
    );
  });
});
