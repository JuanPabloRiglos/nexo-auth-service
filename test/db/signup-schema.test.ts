import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

const expectDbError = async (promise: Promise<unknown>, code: string, constraint: string): Promise<void> => {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e as { code?: string; constraint?: string },
  );
  expect(err, 'se esperaba un rechazo de la base').toBeDefined();
  expect({ code: err?.code, constraint: err?.constraint }).toEqual({ code, constraint });
};

describe('schema de signup (AUT-14)', () => {
  let db: EphemeralDb;
  let client: pg.Client;
  let appId: string;

  beforeAll(async () => {
    db = await createMigratedDb();
    client = new pg.Client({ connectionString: db.url });
    await client.connect();
    const tenantId = (
      await client.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Signup Tenant') RETURNING id")
    ).rows[0]!.id;
    appId = (
      await client.query<{ id: string }>(
        "INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'signup-app', 'Signup App') RETURNING id",
        [tenantId],
      )
    ).rows[0]!.id;
  });

  afterAll(async () => {
    await client?.end().catch(() => undefined);
    await db?.drop();
  });

  const insertChallenge = (overrides: {
    interactionUid?: string;
    applicationId?: string;
    email?: string;
    codeHmac?: Buffer;
    attempts?: number;
    expiresOffset?: string;
    verifiedAt?: string | null;
    consumedAt?: string | null;
    supersededAt?: string | null;
  } = {}) =>
    client.query(
      `INSERT INTO signup_challenges (
         interaction_uid, client_id, application_id, email_normalized, code_hmac, attempts,
         created_at, expires_at, verified_at, consumed_at, superseded_at
       )
       VALUES (
         $1, 'client-1', $2, $3, $4, $5,
         now(), now() + (${overrides.expiresOffset ?? "interval '10 minutes'"}),
         ${overrides.verifiedAt ?? 'NULL'}, ${overrides.consumedAt ?? 'NULL'}, ${overrides.supersededAt ?? 'NULL'}
       )
       RETURNING id`,
      [
        overrides.interactionUid ?? 'ix-default',
        overrides.applicationId ?? appId,
        overrides.email ?? 'persona@example.com',
        overrides.codeHmac ?? randomBytes(32),
        overrides.attempts ?? 0,
      ],
    );

  it('AUT-14-AC2: applications.self_signup arranca en false por defecto', async () => {
    const { rows } = await client.query<{ self_signup: boolean }>(
      'SELECT self_signup FROM applications WHERE id = $1',
      [appId],
    );
    expect(rows[0]?.self_signup).toBe(false);
  });

  it('AUT-14-AC2: users.display_name admite NULL y 1..80 chars, pero rechaza espacios solos o 81 chars', async () => {
    await expectDbError(
      client.query("INSERT INTO users (display_name) VALUES ('   ')"),
      '23514',
      'users_display_name_check',
    );
    await expectDbError(
      client.query('INSERT INTO users (display_name) VALUES ($1)', ['a'.repeat(81)]),
      '23514',
      'users_display_name_check',
    );
    await client.query('INSERT INTO users (display_name) VALUES (NULL)');
    await client.query('INSERT INTO users (display_name) VALUES ($1)', ['a'.repeat(80)]);
  });

  it('AUT-14-AC2: signup_challenges hace cumplir todos los CHECKs y FK', async () => {
    await expectDbError(insertChallenge({ interactionUid: '' }), '23514', 'signup_challenges_interaction_uid_check');
    await expectDbError(
      insertChallenge({ interactionUid: 'x'.repeat(129) }),
      '23514',
      'signup_challenges_interaction_uid_check',
    );
    await expectDbError(insertChallenge({ attempts: -1 }), '23514', 'signup_challenges_attempts_check');
    await expectDbError(insertChallenge({ attempts: 6 }), '23514', 'signup_challenges_attempts_check');
    await expectDbError(insertChallenge({ codeHmac: randomBytes(31) }), '23514', 'signup_challenges_code_hmac_check');
    await expectDbError(insertChallenge({ email: 'Persona@example.com' }), '23514', 'signup_challenges_email_check');
    await expectDbError(
      insertChallenge({ email: `${'a'.repeat(245)}@example.com` }),
      '23514',
      'signup_challenges_email_check',
    );
    await expectDbError(insertChallenge({ expiresOffset: "interval '0 seconds'" }), '23514', 'signup_challenges_expiry_check');
    await expectDbError(
      insertChallenge({ verifiedAt: null, consumedAt: 'now()' }),
      '23514',
      'signup_challenges_consumed_check',
    );
    await expectDbError(
      insertChallenge({ applicationId: '0198a0b2-0000-7000-8000-00000000ffff' }),
      '23503',
      'signup_challenges_application_id_fkey',
    );
  });

  it('AUT-14-AC2: índice único parcial permite un solo desafío vivo por interacción y permite otro tras supersede', async () => {
    const first = await insertChallenge({ interactionUid: 'ix-unique' });
    const firstId = first.rows[0]?.id as string;

    await expectDbError(
      insertChallenge({ interactionUid: 'ix-unique' }),
      '23505',
      'signup_challenges_one_live_per_interaction_idx',
    );

    await client.query('UPDATE signup_challenges SET superseded_at = now() WHERE id = $1', [firstId]);
    await insertChallenge({ interactionUid: 'ix-unique' });
  });

  it('AUT-14-AC2: login_throttle acepta los scopes nuevos de signup y sigue rechazando foo', async () => {
    for (const scope of ['signup_email', 'signup_ip', 'signup_verify_ip', 'signup_verify_email']) {
      await client.query('INSERT INTO login_throttle (scope, key_hash, tat) VALUES ($1, $2, now())', [
        scope,
        randomBytes(32),
      ]);
    }
    await expectDbError(
      client.query('INSERT INTO login_throttle (scope, key_hash, tat) VALUES ($1, $2, now())', ['foo', randomBytes(32)]),
      '23514',
      'login_throttle_scope_check',
    );
  });

  it('AUT-14-AC2: audit_events acepta las actions nuevas de signup y rechaza una desconocida', async () => {
    for (const action of [
      'auth.signup.code_requested',
      'auth.signup.code_failed',
      'auth.signup.account_created',
      'auth.signup.app_linked',
    ]) {
      await client.query(
        "INSERT INTO audit_events (occurred_at, action, request_id, metadata) VALUES (now(), $1, 'req_1', '{}'::jsonb)",
        [action],
      );
    }
    await expectDbError(
      client.query(
        "INSERT INTO audit_events (occurred_at, action, request_id, metadata) VALUES (now(), 'auth.signup.foo', 'req_1', '{}'::jsonb)",
      ),
      '23514',
      'audit_events_action_check',
    );
  });

  it('AUT-14-AC2: down de la migración signup vuelve atrás limpio sin filas nuevas', async () => {
    await client.query('TRUNCATE signup_challenges, login_throttle, audit_events');
    await db.migrate('down', 11); // Primero la función de purga de auditoría (hardening), AUT-29, AUT-28, AUT-22, AUT-18, AUT-21, AUT-16, AUT-17, AUT-7, luego el índice de AUT-15 y la migración de AUT-14.

    const { rows: tableRows } = await client.query<{ reg: string | null }>(
      "SELECT to_regclass('signup_challenges') AS reg",
    );
    expect(tableRows[0]?.reg).toBeNull();

    const { rows: colRows } = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND ((table_name = 'applications' AND column_name = 'self_signup')
           OR (table_name = 'users' AND column_name = 'display_name'))`,
    );
    expect(colRows).toEqual([]);

    await expectDbError(
      client.query('INSERT INTO login_throttle (scope, key_hash, tat) VALUES ($1, $2, now())', [
        'signup_email',
        randomBytes(32),
      ]),
      '23514',
      'login_throttle_scope_check',
    );
    await expectDbError(
      client.query(
        "INSERT INTO audit_events (occurred_at, action, request_id, metadata) VALUES (now(), 'auth.signup.code_requested', 'req_1', '{}'::jsonb)",
      ),
      '23514',
      'audit_events_action_check',
    );
  });
});
