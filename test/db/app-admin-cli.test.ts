import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runAppAdmin } from '../../src/cli/app-admin.ts';
import { createPool } from '../../src/shared/db.ts';
import { BASE_ENV } from '../helpers/config.ts';
import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

const EMAIL = 'persona@example.com';
const CLIENT = 'mi-app-abc123';

describe('CLI app-admin (AUT-27 D1)', () => {
  let db: EphemeralDb;
  let userId: string;
  let appId: string;
  let sql: pg.Pool;
  beforeAll(async () => {
    db = await createMigratedDb();
    sql = new pg.Pool({ connectionString: db.url });
    userId = (await sql.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
    await sql.query('INSERT INTO user_emails (user_id, email_normalized, is_primary) VALUES ($1, $2, true)', [userId, EMAIL]);
    const tenant = (await sql.query("INSERT INTO tenants (name) VALUES ('T') RETURNING id")).rows[0].id;
    appId = (await sql.query("INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'a', 'A') RETURNING id", [tenant])).rows[0].id;
    const pk = (await sql.query(
      "INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash) VALUES ($1, $2, 'confidential', decode(repeat('00', 32), 'hex')) RETURNING id", [appId, CLIENT],
    )).rows[0].id;
    await sql.query("INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, 'https://a.example.com/cb')", [pk]);
    const pk2 = (await sql.query("INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash) SELECT $1, 'dos-uris', 'confidential', decode(repeat('01', 32), 'hex') RETURNING id", [appId])).rows[0].id;
    await sql.query("INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, 'https://b.example.com/1'), ($1, 'https://b.example.com/2')", [pk2]);
  });
  afterAll(async () => {
    await sql?.end();
    await db?.drop();
  });

  const run = async (argv: string[]) => {
    let out = '';
    let err = '';
    const code = await runAppAdmin({
      env: { ...(BASE_ENV as Record<string, string>), NODE_ENV: 'test', DATABASE_URL: db.url },
      argv,
      createPool,
      stdout: { write: (c: string) => void (out += c) },
      stderr: { write: (c: string) => void (err += c) },
    });
    return { code, out, err };
  };

  it('AUT-27-AC5: suspend / unchanged / reactivate: exit 0 y líneas de contrato', async () => {
    expect(await run(['suspend', CLIENT])).toEqual({ code: 0, out: `suspended app ${CLIENT}\n`, err: '' });
    expect(await run(['suspend', CLIENT])).toEqual({ code: 0, out: `unchanged app ${CLIENT} (already suspended)\n`, err: '' });
    expect(await run(['reactivate', CLIENT])).toEqual({ code: 0, out: `reactivated app ${CLIENT}\n`, err: '' });
    expect(await run(['reactivate', CLIENT])).toEqual({ code: 0, out: `unchanged app ${CLIENT} (already active)\n`, err: '' });
  });

  it('AUT-27-AC5: reactivate de una app pausada -> app is paused by its owner, exit 1', async () => {
    await sql.query("UPDATE applications SET status = 'paused' WHERE id = $1", [appId]);
    expect(await run(['reactivate', CLIENT])).toEqual({ code: 1, out: '', err: 'app is paused by its owner\n' });
    await sql.query("UPDATE applications SET status = 'active' WHERE id = $1", [appId]);
  });

  it('AUT-27-AC5: owner imprime el uuid y nunca el email; errores exit 1; uso exit 2', async () => {
    const ok = await run(['owner', CLIENT, 'Persona@Example.com']);
    expect(ok).toEqual({ code: 0, out: `owner set app ${CLIENT} user ${userId}\n`, err: '' });
    expect(ok.out + ok.err).not.toContain('example.com');
    const other = (await sql.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
    await sql.query('INSERT INTO user_emails (user_id, email_normalized, is_primary) VALUES ($1, $2, true)', [other, 'otra@example.com']);
    const re = await run(['owner', CLIENT, 'otra@example.com']);
    expect(re).toEqual({ code: 0, out: `owner set app ${CLIENT} user ${other} (replaced owner ${userId})\n`, err: '' });
    expect(re.out + re.err).not.toContain('example.com');
    await sql.query("UPDATE users SET status = 'suspended' WHERE id = $1", [other]);
    expect(await run(['owner', CLIENT, 'otra@example.com'])).toEqual({ code: 1, out: '', err: 'user is not active\n' });
    await sql.query("UPDATE users SET status = 'active' WHERE id = $1", [other]);
    expect(await run(['owner', 'no-existe', EMAIL])).toEqual({ code: 1, out: '', err: 'app not found\n' });
    expect(await run(['owner', 'nexo-cuenta', EMAIL])).toEqual({ code: 1, out: '', err: 'app not found\n' });
    const nu = await run(['owner', CLIENT, 'nadie@example.com']);
    expect(nu).toEqual({ code: 1, out: '', err: 'user not found\n' });
    expect(await run(['owner', 'dos-uris', EMAIL])).toEqual({ code: 1, out: '', err: 'app has 2 redirect uris\n' });
    expect(await run(['suspend', 'no-existe'])).toEqual({ code: 1, out: '', err: 'app not found\n' });
    for (const argv of [[], ['borrar', CLIENT], ['suspend'], ['owner', CLIENT], ['suspend', CLIENT, 'x'], ['owner', CLIENT, EMAIL, 'y']]) {
      expect((await run(argv)).code).toBe(2);
    }
  });
});
