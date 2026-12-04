import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import pg from 'pg';

import { runSeed, SEED_LOCK_KEY } from '../../src/cli/seed-dev.ts';
import { verifyPassword } from '../../src/identity/password.ts';
import { clientSecret } from '../../src/oauth/client-secret.ts';
import { createPool } from '../../src/shared/db.ts';
import { BASE_ENV } from '../helpers/config.ts';
import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

const TENANT_ID = '0198a0b2-0000-7000-8000-000000000001';
const PASSWORD = 'una-clave-de-prueba-larga';
const EMAIL = 'dev@example.com';
const CLIENT_ID = 'brujula-dev';
const REDIRECTS = ['http://localhost:5173/auth/callback', 'http://127.0.0.1:5173/auth/callback'];
const SECRET_LINE = /^SEED_CLIENT_SECRET=(\S+)$/m;
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

const COUNT_TABLES = [
  'tenants',
  'applications',
  'oauth_clients',
  'oauth_redirect_uris',
  'users',
  'user_emails',
  'credentials',
  'memberships',
  'application_accesses',
] as const;

describe('seed de desarrollo', () => {
  let db: EphemeralDb;
  let admin: pg.Client;

  const seedEnv = (overrides: Record<string, string> = {}): Record<string, string> => ({
    ...(BASE_ENV as Record<string, string>),
    NODE_ENV: 'test',
    DATABASE_URL: db.url,
    // Docker sobre Windows a veces tarda más que los 2 s de producción (query_timeout = +500 ms).
    DB_STATEMENT_TIMEOUT_MS: '10000',
    SEED_TENANT_ID: TENANT_ID,
    SEED_TENANT_NAME: 'Empresa de prueba',
    SEED_APP_SLUG: 'brujula',
    SEED_APP_NAME: 'Brújula',
    SEED_CLIENT_ID: CLIENT_ID,
    SEED_CLIENT_REDIRECT_URIS: REDIRECTS.join(','),
    SEED_USER_EMAIL: EMAIL,
    SEED_USER_PASSWORD: PASSWORD,
    ...overrides,
  });

  const seed = async (argv: string[] = [], env: Record<string, string> = seedEnv()) => {
    let stdout = '';
    const logs: string[] = [];
    const code = await runSeed({
      env,
      argv,
      createPool,
      stdout: { write: (chunk: string) => void (stdout += chunk) },
      logger: { info: (m) => void logs.push(m), error: (m) => void logs.push(m) },
    });
    return { code, stdout, logs: logs.join('\n') };
  };

  const counts = async (): Promise<Record<string, number>> => {
    const result: Record<string, number> = {};
    for (const table of COUNT_TABLES) {
      const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      result[table] = rows[0]?.n ?? -1;
    }
    return result;
  };

  const hashes = async () => {
    const { rows } = await admin.query<{ client: string; cred: string }>(
      `SELECT encode((SELECT secret_hash FROM oauth_clients), 'hex') AS client,
              (SELECT secret_hash FROM credentials) AS cred`,
    );
    return rows[0] as { client: string; cred: string };
  };

  // Una base por archivo (crearla es lento) y TRUNCATE entre tests.
  beforeAll(async () => {
    db = await createMigratedDb();
    admin = new pg.Client({ connectionString: db.url });
    await admin.connect();
  });

  beforeEach(async () => {
    await admin.query('TRUNCATE tenants, users CASCADE');
  });

  // Robusto ante un beforeAll fallido: cada paso se protege por separado.
  afterAll(async () => {
    await admin?.end().catch(() => undefined);
    await db?.drop();
  });

  it('AUT-5-AC2: la primera corrida crea todo y la segunda no duplica ni cambia los hashes', async () => {
    const first = await seed();
    expect(first.code).toBe(0);
    expect(await counts()).toEqual({
      tenants: 1,
      applications: 1,
      oauth_clients: 1,
      oauth_redirect_uris: REDIRECTS.length,
      users: 1,
      user_emails: 1,
      credentials: 1,
      memberships: 1,
      application_accesses: 1,
    });
    const { rows } = await admin.query<{ id: string; verified: boolean; primary: boolean }>(
      'SELECT t.id, e.verified_at IS NOT NULL AS verified, e.is_primary AS "primary" FROM tenants t, user_emails e',
    );
    expect(rows[0]).toEqual({ id: TENANT_ID, verified: true, primary: true });
    const before = await counts();
    const hashesBefore = await hashes();

    const second = await seed();
    expect(second.code).toBe(0);
    expect(await counts()).toEqual(before);
    expect(await hashes()).toEqual(hashesBefore);
  });

  it('AUT-5-AC2: con el user existente sin credential activa el resumen lo dice', async () => {
    await seed();
    await admin.query('UPDATE credentials SET disabled_at = now()');
    const second = await seed();
    expect(second.code).toBe(0);
    expect(second.logs).toContain('credential: missing');
    expect((await counts()).credentials).toBe(1);
  });

  it('AUT-5-AC2: las redirect URIs se reconcilian con el entorno', async () => {
    await seed();
    const reduced = seedEnv({ SEED_CLIENT_REDIRECT_URIS: 'https://app.example.com/cb' });
    expect((await seed([], reduced)).code).toBe(0);
    const { rows } = await admin.query<{ redirect_uri: string }>('SELECT redirect_uri FROM oauth_redirect_uris');
    expect(rows.map((r) => r.redirect_uri)).toEqual(['https://app.example.com/cb']);
  });

  it('AUT-5-AC2: con el advisory lock tomado el seed espera y al liberarlo termina con los conteos de una corrida', async () => {
    const holder = new pg.Client({ connectionString: db.url });
    await holder.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [SEED_LOCK_KEY]);
      let finished = false;
      const running = seed().then((r) => {
        finished = true;
        return r;
      });

      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        const { rows } = await admin.query(
          "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = $1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
          [SEED_LOCK_KEY],
        );
        waiting = rows.length > 0;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(waiting, 'el seed debía quedar esperando el lock').toBe(true);
      expect(finished).toBe(false);

      await holder.query('SELECT pg_advisory_unlock($1)', [SEED_LOCK_KEY]);
      const result = await running;
      expect(result.code).toBe(0);
      const c = await counts();
      expect(c.tenants).toBe(1);
      expect(c.users).toBe(1);
      expect(c.application_accesses).toBe(1);
    } finally {
      await holder.end();
    }
  });

  it('AUT-5-AC3: ni el password ni el secreto en claro están en la base; el secreto sale una vez por stdout', async () => {
    const first = await seed();
    const match = SECRET_LINE.exec(first.stdout);
    expect(match).not.toBeNull();
    expect(first.stdout.split('SEED_CLIENT_SECRET=').length - 1).toBe(1);
    const secret = match?.[1] as string;

    const { rows: columns } = await admin.query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name <> 'pgmigrations' AND data_type IN ('text', 'bytea')`,
    );
    expect(columns.length).toBeGreaterThan(0);
    for (const { table_name, column_name, data_type } of columns) {
      const expr = data_type === 'bytea' ? `encode(${column_name}, 'escape')` : column_name;
      for (const needle of [PASSWORD, secret]) {
        const { rows } = await admin.query(`SELECT 1 FROM ${table_name} WHERE position($1 in ${expr}) > 0`, [needle]);
        expect(rows.length, `${table_name}.${column_name} no debe contener secretos`).toBe(0);
      }
    }

    // El hash guardado corresponde al secreto entregado y al password configurado.
    const stored = await hashes();
    expect(stored.client).toBe(clientSecret.hash(secret).toString('hex'));
    expect(await verifyPassword(stored.cred, PASSWORD)).toBe(true);

    expect(first.logs).not.toContain(PASSWORD);
    expect(first.logs).not.toContain(secret);

    const second = await seed();
    expect(second.stdout).not.toContain('SEED_CLIENT_SECRET');
    expect(second.logs).not.toContain(PASSWORD);
    expect(second.logs).not.toContain(secret);
  });

  it('AUT-5-AC3: --rotate-client-secret cambia el hash y solo el secreto nuevo verifica', async () => {
    const first = await seed();
    const oldSecret = SECRET_LINE.exec(first.stdout)?.[1] as string;
    const rotated = await seed(['--rotate-client-secret']);
    expect(rotated.code).toBe(0);
    const newSecret = SECRET_LINE.exec(rotated.stdout)?.[1] as string;
    expect(newSecret).toBeDefined();
    expect(newSecret).not.toBe(oldSecret);

    const { rows } = await admin.query<{ secret_hash: Buffer }>('SELECT secret_hash FROM oauth_clients');
    const stored = rows[0]?.secret_hash as Buffer;
    expect(clientSecret.compare(newSecret, stored)).toBe(true);
    expect(clientSecret.compare(oldSecret, stored)).toBe(false);
  });

  it('AUT-5-AC5: SEED_CLIENT_ID de otra application aborta con rollback y sin secreto', async () => {
    const { rows: t } = await admin.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Otra') RETURNING id");
    const { rows: a } = await admin.query<{ id: string }>(
      "INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'otra', 'Otra') RETURNING id",
      [t[0]?.id],
    );
    await admin.query(
      "INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash) VALUES ($1, $2, 'confidential', decode(repeat('00', 32), 'hex'))",
      [a[0]?.id, CLIENT_ID],
    );
    const before = await counts();

    const result = await seed();
    expect(result.code).toBe(1);
    expect(result.logs).toContain('oauth_clients');
    expect(result.logs).not.toContain(CLIENT_ID);
    expect(result.stdout).toBe('');
    expect(await counts()).toEqual(before);
  });

  it('AUT-5-AC5: SEED_USER_EMAIL de otro user aborta con rollback y sin secreto', async () => {
    const { rows: u } = await admin.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id');
    await admin.query('INSERT INTO user_emails (user_id, email_normalized) VALUES ($1, $2)', [u[0]?.id, EMAIL]);
    const before = await counts();

    const result = await seed();
    expect(result.code).toBe(1);
    expect(result.logs).toContain('user_emails');
    expect(result.logs).not.toContain(EMAIL);
    expect(result.stdout).toBe('');
    expect(await counts()).toEqual(before);
  });

  it('AUT-5-AC2: como proceso (node src/cli/seed-dev.ts) termina en 0 y entrega el secreto una vez', () => {
    const run = spawnSync(process.execPath, ['src/cli/seed-dev.ts'], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...seedEnv() },
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    expect(run.stdout.split('SEED_CLIENT_SECRET=').length - 1).toBe(1);
    expect(run.stderr).not.toContain(PASSWORD);
  });

  it('AUT-14-AC6: el seed reconcilia self_signup al correr con true y después con false', async () => {
    expect((await seed([], seedEnv({ SEED_APP_SELF_SIGNUP: 'true' }))).code).toBe(0);
    const first = await admin.query<{ self_signup: boolean }>('SELECT self_signup FROM applications');
    expect(first.rows[0]?.self_signup).toBe(true);

    expect((await seed([], seedEnv({ SEED_APP_SELF_SIGNUP: 'false' }))).code).toBe(0);
    const second = await admin.query<{ self_signup: boolean }>('SELECT self_signup FROM applications');
    expect(second.rows[0]?.self_signup).toBe(false);
  });

  it('AUT-7-AC1: el seed carga home_url (default: origen de la redirect URI) y la reconcilia', async () => {
    const homeUrl = async () =>
      (await admin.query<{ home_url: string | null }>('SELECT home_url FROM applications')).rows[0]?.home_url;

    expect((await seed()).code).toBe(0);
    expect(await homeUrl()).toBe('http://localhost:5173/');

    expect((await seed([], seedEnv({ SEED_APP_HOME_URL: 'https://brujula.example.com/' }))).code).toBe(0);
    expect(await homeUrl()).toBe('https://brujula.example.com/');

    expect((await seed([], seedEnv({ SEED_APP_HOME_URL: '' }))).code).toBe(0);
    expect(await homeUrl()).toBeNull();
  });

  it('AUT-7-AC1: un SEED_APP_HOME_URL inválido sale con 1 sin tocar la base ni imprimir el valor', async () => {
    const r = await seed([], seedEnv({ SEED_APP_HOME_URL: 'javascript:alert(1)' }));
    expect(r.code).toBe(1);
    expect(r.logs).toContain('SEED_APP_HOME_URL');
    expect(r.logs).not.toContain('alert');
    expect((await counts()).applications).toBe(0);
  });

  it('AUT-17-AC3: el seed registra el default, reconcilia (solo quedan las últimas) y la vacía borra todo', async () => {
    const uris = async () =>
      (
        await admin.query<{ u: string }>(
          'SELECT post_logout_redirect_uri AS u FROM oauth_post_logout_redirect_uris ORDER BY 1',
        )
      ).rows.map((r) => r.u);

    expect((await seed()).code).toBe(0);
    expect(await uris()).toEqual(['http://localhost:5173/']);

    expect((await seed([], seedEnv({ SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS: 'https://a.example.com/x,https://b.example.com/y' }))).code).toBe(0);
    expect(await uris()).toEqual(['https://a.example.com/x', 'https://b.example.com/y']);

    expect((await seed([], seedEnv({ SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS: 'https://b.example.com/y' }))).code).toBe(0);
    expect(await uris()).toEqual(['https://b.example.com/y']);

    expect((await seed([], seedEnv({ SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS: '' }))).code).toBe(0);
    expect(await uris()).toEqual([]);
  });

  it('AUT-17-AC3: una URI de vuelta inválida sale con 1 nombrando el campo, sin el valor ni tocar la base', async () => {
    const r = await seed([], seedEnv({ SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS: 'http://evil.example.com/valor-secreto' }));
    expect(r.code).toBe(1);
    expect(r.logs).toContain('SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS');
    expect(r.logs).not.toContain('valor-secreto');
    expect((await counts()).applications).toBe(0);
  });
});
