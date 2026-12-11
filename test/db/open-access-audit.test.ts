import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

describe('migración open-access-audit (AUT-21 D0)', () => {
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

  const insert = (action: string) =>
    client.query(
      "INSERT INTO audit_events (occurred_at, action, request_id, metadata) VALUES (now(), $1, 'req_1', '{}'::jsonb)",
      [action],
    );
  const failure = async (action: string) =>
    insert(action).then(
      () => undefined,
      (e: unknown) => e as { code?: string; constraint?: string },
    );

  it('AUT-21-D0: acepta auth.access.self_granted y las anteriores; rechaza una desconocida con 23514', async () => {
    for (const action of ['auth.access.self_granted', 'auth.refresh.reuse_detected', 'auth.signup.app_linked']) {
      await insert(action);
    }
    const err = await failure('auth.otra');
    expect({ code: err?.code, constraint: err?.constraint }).toEqual({ code: '23514', constraint: 'audit_events_action_check' });
  });

  it('AUT-21-D0: el down vuelve a la lista de AUT-16 y el up la restaura', async () => {
    await client.query('TRUNCATE audit_events');
    await db.migrate('down', 6); // Primero la función de purga de auditoría (hardening), AUT-29, AUT-28, AUT-22, AUT-18, luego esta.
    expect((await failure('auth.access.self_granted'))?.code).toBe('23514');
    await insert('auth.user.reactivated');
    await client.query('TRUNCATE audit_events');
    await db.migrate('up');
    await insert('auth.access.self_granted');
  });
});
