import { createHash } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

describe('migración oidc-payloads-account (AUT-18 D2)', () => {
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

  const index = async () =>
    (await client.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'oidc_payloads_account_id_idx'")).rows[0]?.indexdef as string | undefined;

  it('AUT-18-AC5: el backfill toma accountId de la raíz, de session y de result.login; ReplayDetection queda NULL; el down quita todo', async () => {
    await client.query('TRUNCATE oidc_payloads');
    await db.migrate('down', 5); // Primero la función de purga de auditoría (hardening), AUT-29, AUT-28, AUT-22 (console-apps), luego esta.
    expect(await index()).toBeUndefined();
    const insert = (kind: string, name: string, payload: object) =>
      client.query('INSERT INTO oidc_payloads (kind, id_hash, payload, expires_at) VALUES ($1, $2, $3, now() + interval \'1 hour\')', [
        kind,
        createHash('sha256').update(name).digest(),
        payload,
      ]);
    await insert('Session', 'root', { accountId: 'u-root' });
    await insert('Interaction', 'sess', { session: { accountId: 'u-session' } });
    await insert('Interaction', 'login', { result: { login: { accountId: 'u-login' } } });
    await insert('Interaction', 'switch', { session: { accountId: 'u-A' }, result: { login: { accountId: 'u-B' } } });
    await insert('ReplayDetection', 'replay', { iss: 'x' });
    await db.migrate('up');
    const byKind = (await client.query("SELECT payload, account_id FROM oidc_payloads")).rows as any[];
    const got = Object.fromEntries(
      byKind.map((r) => [r.payload.accountId ?? r.payload.session?.accountId ?? r.payload.result?.login?.accountId ?? 'none', r.account_id]),
    );
    expect(got).toEqual({ 'u-root': 'u-root', 'u-session': 'u-session', 'u-login': 'u-login', 'u-A': 'u-B', none: null });
    // Cambio de cuenta: la fila queda con la cuenta que la interacción va a autorizar (B), y suspender a B la borra.
    const del = await client.query("DELETE FROM oidc_payloads WHERE account_id = 'u-B'");
    expect(del.rowCount).toBe(1);
    expect(await index()).toMatch(/WHERE \(?account_id IS NOT NULL/);
    await db.migrate('down', 5); // Primero la función de purga de auditoría (hardening), AUT-29, AUT-28, AUT-22 (console-apps), luego esta.
    expect((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'oidc_payloads' AND column_name = 'account_id'")).rowCount).toBe(0);
    expect(await index()).toBeUndefined();
    await db.migrate('up');
  });
});
