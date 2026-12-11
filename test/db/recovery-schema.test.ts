import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

// AUT-29 D1: migración password-recovery (tabla, índice único parcial, scopes y acciones).
describe('migración password-recovery (AUT-29 D1)', () => {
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

  const newUser = async () => (await client.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id as string;
  const insertToken = (userId: string, extra: { hash?: Buffer; expires?: string; consumed?: boolean; invalidated?: boolean } = {}) =>
    client.query(
      `INSERT INTO password_recovery_tokens (user_id, token_hash, created_at, expires_at, consumed_at, invalidated_at)
       VALUES ($1, $2, now(), ${extra.expires ?? "now() + interval '30 minutes'"}, ${extra.consumed ? 'now()' : 'NULL'},
               ${extra.invalidated ? 'now()' : 'NULL'})`,
      [userId, extra.hash ?? randomBytes(32)],
    );
  const pgCode = async (run: () => Promise<unknown>) => {
    await client.query('BEGIN');
    try {
      await run();
      return undefined;
    } catch (error) {
      return (error as { code?: string }).code;
    } finally {
      await client.query('ROLLBACK');
    }
  };
  const throttle = (scope: string) =>
    client.query('INSERT INTO login_throttle (scope, key_hash, tat) VALUES ($1, $2, now())', [scope, randomBytes(32)]);
  const audit = (action: string) =>
    client.query(
      "INSERT INTO audit_events (occurred_at, action, request_id, metadata) VALUES (now(), $1, 'req_x', '{}'::jsonb)",
      [action],
    );

  it('AUT-29-AC1: un token vivo por persona (23505); vivo + consumido o invalidado conviven', async () => {
    const user = await newUser();
    await insertToken(user);
    expect(await pgCode(() => insertToken(user))).toBe('23505');
    await insertToken(user, { consumed: true });
    await insertToken(user, { invalidated: true });
    const other = await newUser();
    await insertToken(other);
    const { rows } = await client.query('SELECT count(*)::int AS n FROM password_recovery_tokens WHERE user_id = $1', [user]);
    expect(rows[0].n).toBe(3);
  });

  it('AUT-29-AC1: hash de 31 bytes, expires_at <= created_at y consumido + invalidado dan 23514; el hash es único', async () => {
    const user = await newUser();
    expect(await pgCode(() => insertToken(user, { hash: randomBytes(31) }))).toBe('23514');
    expect(await pgCode(() => insertToken(user, { expires: 'now()' }))).toBe('23514');
    expect(await pgCode(() => insertToken(user, { expires: "now() - interval '1 minute'" }))).toBe('23514');
    expect(await pgCode(() => insertToken(user, { consumed: true, invalidated: true }))).toBe('23514');
    const hash = randomBytes(32);
    await insertToken(user, { hash, consumed: true });
    expect(await pgCode(() => insertToken(user, { hash, consumed: true }))).toBe('23505');
  });

  it('AUT-29-AC1: los 3 scopes y las 5 acciones nuevas pasan; los inventados dan 23514; las previas siguen pasando', async () => {
    for (const scope of ['recovery_ip', 'recovery_email', 'recovery_verify_ip', 'login_ip', 'app_create']) {
      expect(await pgCode(() => throttle(scope)), scope).toBeUndefined();
    }
    expect(await pgCode(() => throttle('recovery_otro'))).toBe('23514');
    for (const action of [
      'auth.recovery.requested', 'auth.recovery.completed', 'auth.recovery.failed', 'ops.restore.revoked',
      'auth.credential.locked', 'app.person.reactivated', 'auth.access.self_granted',
    ]) {
      expect(await pgCode(() => audit(action)), action).toBeUndefined();
    }
    expect(await pgCode(() => audit('auth.recovery.otra'))).toBe('23514');
  });

  it('AUT-29-AC1: el down deja el esquema como antes (sin tabla, sin scopes ni acciones nuevas) y el up lo restituye', async () => {
    const tables = () => client.query("SELECT to_regclass('password_recovery_tokens') AS t");
    expect((await tables()).rows[0].t).not.toBeNull();
    await db.migrate('down', 2); // la purga de auditoría (hardening) y luego password-recovery
    expect((await tables()).rows[0].t).toBeNull();
    expect(await pgCode(() => throttle('recovery_ip'))).toBe('23514');
    expect(await pgCode(() => audit('auth.recovery.requested'))).toBe('23514');
    expect(await pgCode(() => audit('app.person.reactivated'))).toBeUndefined();
    expect(await pgCode(() => throttle('app_create'))).toBeUndefined();
    await db.migrate('up');
    expect((await tables()).rows[0].t).not.toBeNull();
    expect(await pgCode(() => audit('auth.credential.locked'))).toBeUndefined();
  });
});
