import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAdapterFactory } from '../../src/oidc/adapter.ts';
import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';
import { CLIENT_ID, startStack, type Stack } from './oidc-harness.ts';

describe('oauth_post_logout_redirect_uris (AUT-17)', () => {
  let db: EphemeralDb;
  let client: pg.Client;
  let clientRowId: string;

  beforeAll(async () => {
    db = await createMigratedDb();
    client = new pg.Client({ connectionString: db.url });
    await client.connect();
    const tenant = await client.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('T') RETURNING id");
    const app = await client.query<{ id: string }>(
      "INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'a', 'A') RETURNING id",
      [tenant.rows[0]!.id],
    );
    const c = await client.query<{ id: string }>(
      `INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash)
       VALUES ($1, 'c1', 'confidential', $2) RETURNING id`,
      [app.rows[0]!.id, Buffer.alloc(32)],
    );
    clientRowId = c.rows[0]!.id;
  });

  afterAll(async () => {
    await client?.end().catch(() => undefined);
    await db?.drop();
  });

  const insert = (uri: string) =>
    client.query('INSERT INTO oauth_post_logout_redirect_uris (oauth_client_id, post_logout_redirect_uri) VALUES ($1, $2)', [
      clientRowId,
      uri,
    ]);
  const count = async () =>
    (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM oauth_post_logout_redirect_uris')).rows[0]!.n;

  it('AUT-17-AC1: UNIQUE (client, uri) rechaza el duplicado con su constraint', async () => {
    await insert('http://localhost:5173/');
    const err = await insert('http://localhost:5173/').then(
      () => undefined,
      (e: unknown) => e as { code?: string; constraint?: string },
    );
    expect(err?.code).toBe('23505');
    expect(err?.constraint).toBe('oauth_post_logout_redirect_uris_client_uri_key');
  });

  it('AUT-17-AC1: borrar el client borra sus URIs (ON DELETE CASCADE)', async () => {
    expect(await count()).toBe(1);
    await client.query('DELETE FROM oauth_clients WHERE id = $1', [clientRowId]);
    expect(await count()).toBe(0);
  });

  it('AUT-17-AC1: down borra la tabla y up la recrea', async () => {
    await db.migrate('down', 8); // Primero la función de purga de auditoría (hardening), AUT-29, AUT-28, AUT-22, AUT-18, AUT-21 y AUT-16 (auditoría), luego AUT-17.
    const gone = await client.query("SELECT to_regclass('oauth_post_logout_redirect_uris') AS t");
    expect(gone.rows[0]?.t).toBeNull();
    await db.migrate('up');
    const back = await client.query("SELECT to_regclass('oauth_post_logout_redirect_uris') AS t");
    expect(back.rows[0]?.t).not.toBeNull();
  });
});

describe('ClientStore y end_session (AUT-17)', () => {
  let stack: Stack;
  let clientRowId: string;

  beforeAll(async () => {
    stack = await startStack();
    clientRowId = (
      await stack.db.query<{ id: string }>('SELECT id FROM oauth_clients WHERE client_id = $1', [CLIENT_ID])
    ).rows[0]!.id;
  });
  afterAll(async () => {
    await stack?.close();
  });

  const endSession = async (uri: string) => {
    const q = new URLSearchParams({ client_id: CLIENT_ID, post_logout_redirect_uri: uri });
    const res = await fetch(`${stack.issuer}/session/end?${q.toString()}`, { redirect: 'manual' });
    return { status: res.status, text: await res.text() };
  };

  it('AUT-17-AC2: la URI registrada (default del seed) pasa la validación y otra da el error de la librería', async () => {
    const ok = await endSession('http://localhost:5173/');
    expect(ok.status).toBe(200);
    expect(ok.text).not.toContain('post_logout_redirect_uri not registered');
    const bad = await endSession('https://evil.example.com/');
    expect(bad.status).toBe(400);
    expect(bad.text).toContain('post_logout_redirect_uri not registered');
  });

  it('AUT-17-AC2: con 2 redirect URIs y 2 de vuelta el client expone exactamente 2 de cada una', async () => {
    await stack.db.query(
      'INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)',
      [clientRowId, 'https://app.example.com/cb'],
    );
    await stack.db.query(
      'INSERT INTO oauth_post_logout_redirect_uris (oauth_client_id, post_logout_redirect_uri) VALUES ($1, $2)',
      [clientRowId, 'https://app.example.com/bye'],
    );
    const store = createAdapterFactory({ db: stack.db })('Client') as {
      find(id: string): Promise<{ redirect_uris: string[]; post_logout_redirect_uris: string[] } | undefined>;
    };
    const found = await store.find(CLIENT_ID);
    expect(found?.redirect_uris).toEqual(['http://localhost:5173/auth/callback', 'https://app.example.com/cb']);
    expect(found?.post_logout_redirect_uris).toEqual(['http://localhost:5173/', 'https://app.example.com/bye']);
  });

  it('AUT-17-AC2: un client sin URIs de vuelta expone una lista vacía', async () => {
    await stack.db.query('DELETE FROM oauth_post_logout_redirect_uris');
    const store = createAdapterFactory({ db: stack.db })('Client') as {
      find(id: string): Promise<{ post_logout_redirect_uris: string[] } | undefined>;
    };
    expect((await store.find(CLIENT_ID))?.post_logout_redirect_uris).toEqual([]);
  });
});
