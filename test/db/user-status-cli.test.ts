import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runUserStatus } from '../../src/cli/user-status.ts';
import { createPool } from '../../src/shared/db.ts';
import { BASE_ENV } from '../helpers/config.ts';
import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

const EMAIL = 'persona@example.com';

describe('CLI user-status (AUT-18 D1)', () => {
  let db: EphemeralDb;
  let userId: string;
  beforeAll(async () => {
    db = await createMigratedDb();
    const pool = new pg.Pool({ connectionString: db.url });
    userId = (await pool.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
    await pool.query('INSERT INTO user_emails (user_id, email_normalized, is_primary) VALUES ($1, $2, true)', [userId, EMAIL]);
    await pool.end();
  });
  afterAll(async () => {
    await db?.drop();
  });

  const run = async (argv: string[]) => {
    let out = '';
    let err = '';
    const code = await runUserStatus({
      env: { ...(BASE_ENV as Record<string, string>), NODE_ENV: 'test', DATABASE_URL: db.url },
      argv,
      createPool,
      stdout: { write: (c: string) => void (out += c) },
      stderr: { write: (c: string) => void (err += c) },
    });
    return { code, out, err };
  };

  it('AUT-18-AC6: suspend / reactivate / unchanged: exit 0, línea de contrato y sin el email', async () => {
    const a = await run(['suspend', 'Persona@Example.com']);
    expect(a).toEqual({ code: 0, out: `suspended user ${userId}\n`, err: '' });
    const b = await run(['suspend', EMAIL]);
    expect(b).toEqual({ code: 0, out: `unchanged user ${userId} (already suspended)\n`, err: '' });
    const c = await run(['reactivate', EMAIL]);
    expect(c).toEqual({ code: 0, out: `reactivated user ${userId}\n`, err: '' });
    for (const r of [a, b, c]) expect(r.out + r.err).not.toContain('example.com');
  });

  it('AUT-18-AC6: email inexistente -> exit 1; sin args o acción desconocida -> exit 2', async () => {
    const nf = await run(['suspend', 'nadie@example.com']);
    expect(nf).toEqual({ code: 1, out: '', err: 'user not found\n' });
    expect((await run([])).code).toBe(2);
    expect((await run(['borrar', EMAIL])).code).toBe(2);
    expect((await run(['suspend'])).code).toBe(2);
  });
});
