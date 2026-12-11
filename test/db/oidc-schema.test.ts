import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAdapterFactory } from '../../src/oidc/adapter.ts';
import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

// Cada rechazo de la base afirma SQLSTATE y nombre de la constraint.
const rejects = async (promise: Promise<unknown>, code: string, constraint: string) => {
  const err = (await promise.then(
    () => undefined,
    (e: unknown) => e,
  )) as { code?: string; constraint?: string } | undefined;
  expect(err, 'se esperaba un rechazo de la base').toBeDefined();
  expect({ code: err?.code, constraint: err?.constraint }).toEqual({ code, constraint });
};

describe('schema de oidc_payloads y sso_sessions (T4, T5)', () => {
  let ephemeral: EphemeralDb;
  let db: pg.Pool;
  let userId: string;

  beforeAll(async () => {
    ephemeral = await createMigratedDb();
    db = new pg.Pool({ connectionString: ephemeral.url, max: 2 });
    userId = (await db.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0]!.id;
  });
  afterAll(async () => {
    await db?.end();
    await ephemeral?.drop();
  });

  const payload = (kind: string, hash: Buffer, uid: string | null = null) =>
    db.query('INSERT INTO oidc_payloads (kind, id_hash, payload, uid, expires_at) VALUES ($1, $2, $3, $4, now())', [kind, hash, {}, uid]);
  const session = (uid: string, absolute: string, reason: string | null = null) =>
    db.query(
      `INSERT INTO sso_sessions (user_id, oidc_session_uid, auth_time, security_version, created_at, last_seen_at, absolute_expires_at, revoked_at, revoke_reason)
       VALUES ($1, $2, now(), 0, now(), now(), ${absolute}, ${reason ? 'now()' : 'NULL'}, $3)`,
      [userId, uid, reason],
    );

  it('AUT-6-AC6: id_hash de otro largo -> 23514 oidc_payloads_id_hash_length_check', async () => {
    await rejects(payload('Grant', Buffer.alloc(31)), '23514', 'oidc_payloads_id_hash_length_check');
  });

  it('AUT-6-AC6: kind fuera de la lista (Client incluido) -> 23514 oidc_payloads_kind_check', async () => {
    await rejects(payload('Client', Buffer.alloc(32, 1)), '23514', 'oidc_payloads_kind_check');
  });

  it('AUT-6-AC6: PK (kind, id_hash) -> 23505 oidc_payloads_pkey; UNIQUE parcial (kind, uid) -> 23505 oidc_payloads_kind_uid_key', async () => {
    await payload('Session', Buffer.alloc(32, 2), 'uid-1');
    await rejects(payload('Session', Buffer.alloc(32, 2), 'uid-x'), '23505', 'oidc_payloads_pkey');
    await rejects(payload('Session', Buffer.alloc(32, 3), 'uid-1'), '23505', 'oidc_payloads_kind_uid_key');
    await payload('Interaction', Buffer.alloc(32, 4)); // uid nulo no choca
    await payload('Interaction', Buffer.alloc(32, 5));
  });

  it('AUT-6-AC4: absolute_expires_at <= created_at -> 23514; revoke_reason fuera de la lista -> 23514', async () => {
    await rejects(session('s-abs', "now() - interval '1 second'"), '23514', 'sso_sessions_absolute_after_created_check');
    await rejects(session('s-rsn', "now() + interval '8 hours'", 'otro'), '23514', 'sso_sessions_revoke_reason_check');
  });

  it('AUT-6-AC4: UNIQUE parcial (oidc_session_uid) WHERE revoked_at IS NULL: dos vigentes -> 23505, una revocada y una vigente conviven', async () => {
    await session('s-1', "now() + interval '8 hours'");
    await rejects(session('s-1', "now() + interval '8 hours'"), '23505', 'sso_sessions_active_uid_key');
    await session('s-1', "now() + interval '8 hours'", 'logout');
    await session('s-1', "now() + interval '8 hours'", 'expired');
  });

  it('AUT-6-AC4: user_id inexistente -> 23503 sso_sessions_user_id_fkey', async () => {
    await rejects(
      db.query(
        `INSERT INTO sso_sessions (user_id, oidc_session_uid, auth_time, security_version, created_at, last_seen_at, absolute_expires_at)
         VALUES ('0198a0b2-0000-7000-8000-00000000ffff', 's-fk', now(), 0, now(), now(), now() + interval '1 hour')`,
      ),
      '23503',
      'sso_sessions_user_id_fkey',
    );
  });

  it('AUT-6-AC2: consume() doble sobre el mismo code -> InvalidGrant y la familia queda revocada', async () => {
    const adapter = createAdapterFactory({ db })('AuthorizationCode') as {
      upsert(id: string, p: object, ttl: number): Promise<void>;
      consume(id: string): Promise<void>;
    };
    const grants = createAdapterFactory({ db })('Grant') as { upsert(id: string, p: object, ttl: number): Promise<void> };
    await grants.upsert('grant-1', { jti: 'grant-1' }, 60);
    await adapter.upsert('code-1', { jti: 'code-1', grantId: 'grant-1' }, 60);
    await adapter.consume('code-1');
    await expect(adapter.consume('code-1')).rejects.toMatchObject({ error: 'invalid_grant' });
    const left = await db.query("SELECT count(*)::int AS n FROM oidc_payloads WHERE grant_id = 'grant-1' OR kind = 'Grant'");
    expect(left.rows[0].n).toBe(0);
  });

  it('AUT-6-AC6: db:migrate:down de las dos migraciones nuevas deja la base sin esas tablas', async () => {
    await ephemeral.migrate('down', 15); // Primero la función de purga de auditoría (hardening), AUT-29, AUT-28, AUT-22, AUT-18, AUT-21, AUT-16, AUT-17, AUT-7, AUT-15 y AUT-14, las 2 de AUT-8, luego las 2 de AUT-6.
    const { rows } = await db.query("SELECT to_regclass('oidc_payloads') AS a, to_regclass('sso_sessions') AS b");
    expect(rows[0]).toEqual({ a: null, b: null });
  });
});
