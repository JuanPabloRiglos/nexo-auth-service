import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runPostRestore } from '../../src/ops/post-restore.ts';
import { runPostRestoreCli } from '../../src/cli/post-restore.ts';
import { createPool } from '../../src/shared/db.ts';
import { BASE_ENV } from '../helpers/config.ts';
import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

const KINDS = ['Session', 'Interaction', 'Grant', 'AuthorizationCode', 'AccessToken', 'RefreshToken', 'ReplayDetection'];
const NOW = new Date('2026-12-10T12:00:00Z');

describe('AUT-31 D4: revocación post-restore', () => {
  let db: EphemeralDb;
  let pool: pg.Pool;
  const userIds: string[] = [];

  beforeAll(async () => {
    db = await createMigratedDb();
    pool = new pg.Pool({ connectionString: db.url });
    for (let i = 0; i < 3; i++) {
      const { rows } = await pool.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id');
      userIds.push(rows[0]!.id);
    }
  });
  afterAll(async () => {
    await pool?.end();
    await db?.drop();
  });

  // Una de cada clase de oidc_payloads, 2 sesiones SSO vivas (+1 ya revocada), 1 desafío vivo (+1 consumido), 2 tokens (+1 consumido).
  beforeEach(async () => {
    await pool.query('TRUNCATE oidc_payloads, sso_sessions, signup_challenges, password_recovery_tokens, audit_events');
    await pool.query('UPDATE users SET security_version = 1');
    for (const kind of KINDS) {
      await pool.query(
        `INSERT INTO oidc_payloads (kind, id_hash, payload, expires_at) VALUES ($1, $2, '{}', $3)`,
        [kind, randomBytes(32), new Date(NOW.getTime() + 3_600_000)],
      );
    }
    const live = new Date(NOW.getTime() + 3_600_000);
    for (const [i, revoked] of [[0, false], [1, false], [2, true]] as const) {
      await pool.query(
        `INSERT INTO sso_sessions (user_id, oidc_session_uid, auth_time, security_version, created_at, last_seen_at, absolute_expires_at, revoked_at, revoke_reason)
         VALUES ($1, $2, $3, 1, $3, $3, $4, $5, $6)`,
        [userIds[i], `uid-${i}`, NOW, live, revoked ? NOW : null, revoked ? 'logout' : null],
      );
    }
    for (const [uid, consumed] of [['int-a', false], ['int-b', true]] as const) {
      const appId = await ensureApplication();
      await pool.query(
        `INSERT INTO signup_challenges (interaction_uid, client_id, application_id, email_normalized, code_hmac, created_at, expires_at, verified_at, consumed_at)
         VALUES ($1, 'c', $2, $3, $4, $5, $6, $7, $8)`,
        [uid, appId, `${uid}@example.com`, randomBytes(32), NOW, live, consumed ? NOW : null, consumed ? NOW : null],
      );
    }
    for (const [i, consumed] of [[0, false], [1, false], [2, true]] as const) {
      await pool.query(
        `INSERT INTO password_recovery_tokens (user_id, token_hash, created_at, expires_at, consumed_at) VALUES ($1, $2, $3, $4, $5)`,
        [userIds[i], randomBytes(32), NOW, live, consumed ? NOW : null],
      );
    }
  });

  const ensureApplication = async (): Promise<string> => {
    const existing = await pool.query<{ id: string }>('SELECT id FROM applications LIMIT 1');
    if (existing.rows[0]) return existing.rows[0].id;
    const tenant = await pool.query<{ id: string }>(`INSERT INTO tenants (name) VALUES ('t') RETURNING id`);
    const app = await pool.query<{ id: string }>(
      `INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'app', 'App') RETURNING id`,
      [tenant.rows[0]!.id],
    );
    return app.rows[0]!.id;
  };

  const count = async (sql: string): Promise<number> => Number((await pool.query(sql)).rows[0].n);

  it('AUT-31-AC4: borra todo oidc_payloads, revoca sesiones vivas, +1 a security_version, cierra desafíos y tokens vivos y audita con conteos', async () => {
    const counts = await runPostRestore(pool, { now: NOW, requestId: 'req_test' });
    expect(counts).toEqual({ payloads: 7, sessions: 2, users: 3, challenges: 1, recoveryTokens: 2 });
    expect(await count('SELECT count(*) AS n FROM oidc_payloads')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM sso_sessions WHERE revoked_at IS NULL')).toBe(0);
    expect(await count("SELECT count(*) AS n FROM sso_sessions WHERE revoke_reason = 'security_version'")).toBe(2);
    expect(await count('SELECT count(*) AS n FROM users WHERE security_version = 2')).toBe(3);
    expect(await count('SELECT count(*) AS n FROM signup_challenges WHERE consumed_at IS NULL AND superseded_at IS NULL')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM password_recovery_tokens WHERE consumed_at IS NULL AND invalidated_at IS NULL')).toBe(0);
    const audit = (await pool.query("SELECT actor_user_id, metadata FROM audit_events WHERE action = 'ops.restore.revoked'")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_user_id).toBeNull();
    expect(audit[0].metadata).toEqual({ restore: counts, via: 'cli' });
  });

  it('AUT-31-AC4: una segunda corrida no cambia nada más y audita ceros', async () => {
    await runPostRestore(pool, { now: NOW, requestId: 'req_1' });
    const before = (await pool.query('SELECT id, security_version, updated_at FROM users ORDER BY id')).rows;
    const second = await runPostRestore(pool, { now: new Date(NOW.getTime() + 1000), requestId: 'req_2' });
    expect(second).toEqual({ payloads: 0, sessions: 0, users: 0, challenges: 0, recoveryTokens: 0 });
    expect((await pool.query('SELECT id, security_version, updated_at FROM users ORDER BY id')).rows).toEqual(before);
    const audit = (await pool.query("SELECT metadata FROM audit_events WHERE action = 'ops.restore.revoked' ORDER BY occurred_at")).rows;
    expect(audit).toHaveLength(2);
    expect(audit[1].metadata.restore).toEqual(second);
  });

  it('AUT-31-AC4: todo o nada: con una falla en el último paso (la auditoría) no se borra nada', async () => {
    const failing = {
      connect: async () => {
        const client = await pool.connect();
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
          if (typeof args[0] === 'string' && args[0].includes('INSERT INTO audit_events')) return Promise.reject(new Error('falla forzada'));
          return query(...args);
        };
        return client;
      },
    } as unknown as pg.Pool;
    await expect(runPostRestore(failing, { now: NOW, requestId: 'req_x' })).rejects.toThrow('falla forzada');
    expect(await count('SELECT count(*) AS n FROM oidc_payloads')).toBe(7);
    expect(await count('SELECT count(*) AS n FROM sso_sessions WHERE revoked_at IS NULL')).toBe(2);
    expect(await count('SELECT count(*) AS n FROM users WHERE security_version = 1')).toBe(3);
    expect(await count('SELECT count(*) AS n FROM signup_challenges WHERE superseded_at IS NULL AND consumed_at IS NULL')).toBe(1);
    expect(await count('SELECT count(*) AS n FROM password_recovery_tokens WHERE invalidated_at IS NULL AND consumed_at IS NULL')).toBe(2);
    expect(await count('SELECT count(*) AS n FROM audit_events')).toBe(0);
  });

  it('AUT-31-AC4: el CLI imprime los conteos y sale con 0', async () => {
    let out = '';
    let err = '';
    const code = await runPostRestoreCli({
      env: { ...(BASE_ENV as Record<string, string>), NODE_ENV: 'test', DATABASE_URL: db.url },
      createPool,
      stdout: { write: (c: string) => void (out += c) },
      stderr: { write: (c: string) => void (err += c) },
      now: () => NOW,
    });
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(JSON.parse(out)).toEqual({ restore: { payloads: 7, sessions: 2, users: 3, challenges: 1, recoveryTokens: 2 } });
  });
});
