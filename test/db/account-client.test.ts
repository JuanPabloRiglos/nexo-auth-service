import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AccountClientConflictError, ensureAccountClient } from '../../src/account/account-client.ts';
import { runAccountSetup } from '../../src/cli/account-setup.ts';
import { createPool } from '../../src/shared/db.ts';
import { BASE_ENV } from '../helpers/config.ts';
import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

const ORIGIN_A = 'https://auth.example.com';
const ORIGIN_B = 'https://otro.example.com';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

describe('AUT-23 account:setup y ensureAccountClient', () => {
  let ephemeral: EphemeralDb;
  let pool: pg.Pool;

  beforeAll(async () => {
    ephemeral = await createMigratedDb();
    pool = new pg.Pool({ connectionString: ephemeral.url, max: 3 });
  });
  afterAll(async () => {
    await pool?.end();
    await ephemeral?.drop();
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE tenants, users CASCADE');
  });

  const env = (overrides: Record<string, string> = {}): Record<string, string> => ({
    ...(BASE_ENV as Record<string, string>),
    DATABASE_URL: ephemeral.url,
    DB_STATEMENT_TIMEOUT_MS: '10000',
    ...overrides,
  });
  const setup = async (overrides: Record<string, string> = {}) => {
    let stdout = '';
    let stderr = '';
    const code = await runAccountSetup({
      env: env(overrides), createPool,
      stdout: { write: (c: string) => void (stdout += c) }, stderr: { write: (c: string) => void (stderr += c) },
    });
    return { code, stdout, stderr };
  };
  const uris = async (table: string, col: string) =>
    (await pool.query(`SELECT ${col} AS u FROM ${table} ORDER BY 1`)).rows.map((r) => r.u as string);

  it('AUT-23-AC7: base sin el client -> created, con tenant, app self_signup sin dueño, client confidencial de 32 B y las dos URIs', async () => {
    expect(await ensureAccountClient(pool, { clientId: 'nexo-cuenta', issuerOrigin: ORIGIN_A })).toBe('created');
    const { rows } = await pool.query(
      `SELECT t.name AS tenant, a.slug, a.name, a.self_signup, a.owner_user_id, a.home_url, a.status,
              c.client_type, c.status AS client_status, octet_length(c.secret_hash) AS len
         FROM oauth_clients c JOIN applications a ON a.id = c.application_id JOIN tenants t ON t.id = a.tenant_id
        WHERE c.client_id = 'nexo-cuenta'`);
    expect(rows).toEqual([{
      tenant: 'NEXO', slug: 'cuenta', name: 'Tu cuenta NEXO', self_signup: true, owner_user_id: null,
      home_url: `${ORIGIN_A}/cuenta`, status: 'active', client_type: 'confidential', client_status: 'active', len: 32,
    }]);
    expect(await uris('oauth_redirect_uris', 'redirect_uri')).toEqual([`${ORIGIN_A}/v1/portal/account/callback`]);
    expect(await uris('oauth_post_logout_redirect_uris', 'post_logout_redirect_uri')).toEqual([`${ORIGIN_A}/sesion-cerrada`]);
  });

  it('AUT-23-AC7: segunda corrida -> unchanged y sin duplicar; otro issuer -> updated y las URIs nuevas reemplazan a las viejas', async () => {
    await ensureAccountClient(pool, { clientId: 'nexo-cuenta', issuerOrigin: ORIGIN_A });
    const hash = (await pool.query('SELECT encode(secret_hash, \'hex\') AS h FROM oauth_clients')).rows[0].h;
    expect(await ensureAccountClient(pool, { clientId: 'nexo-cuenta', issuerOrigin: ORIGIN_A })).toBe('unchanged');
    expect(Number((await pool.query('SELECT count(*) AS n FROM oauth_clients')).rows[0].n)).toBe(1);
    expect(Number((await pool.query('SELECT count(*) AS n FROM tenants')).rows[0].n)).toBe(1);

    expect(await ensureAccountClient(pool, { clientId: 'nexo-cuenta', issuerOrigin: ORIGIN_B })).toBe('updated');
    expect(await uris('oauth_redirect_uris', 'redirect_uri')).toEqual([`${ORIGIN_B}/v1/portal/account/callback`]);
    expect(await uris('oauth_post_logout_redirect_uris', 'post_logout_redirect_uri')).toEqual([`${ORIGIN_B}/sesion-cerrada`]);
    expect((await pool.query('SELECT encode(secret_hash, \'hex\') AS h FROM oauth_clients')).rows[0].h).toBe(hash);
  });

  it('AUT-28-AC7: crea la app reservada con first_party = true; si estaba en false la pasa a true (updated) y la segunda corrida es unchanged', async () => {
    expect(await ensureAccountClient(pool, { clientId: 'nexo-cuenta', issuerOrigin: ORIGIN_A })).toBe('created');
    const flag = async () => (await pool.query("SELECT first_party FROM applications WHERE slug = 'cuenta'")).rows;
    expect(await flag()).toEqual([{ first_party: true }]);
    expect(await ensureAccountClient(pool, { clientId: 'nexo-cuenta', issuerOrigin: ORIGIN_A })).toBe('unchanged');
    await pool.query("UPDATE applications SET first_party = false WHERE slug = 'cuenta'");
    expect(await ensureAccountClient(pool, { clientId: 'nexo-cuenta', issuerOrigin: ORIGIN_A })).toBe('updated');
    expect(await flag()).toEqual([{ first_party: true }]);
    expect(await ensureAccountClient(pool, { clientId: 'nexo-cuenta', issuerOrigin: ORIGIN_A })).toBe('unchanged');
  });

  it('AUT-23-AC7: la CLI imprime solo "account client <resultado>", sin secretos ni email, y es idempotente', async () => {
    const first = await setup({ OIDC_ISSUER: 'http://127.0.0.1:3100/oidc' });
    expect(first).toEqual({ code: 0, stdout: 'account client created\n', stderr: '' });
    expect(await setup({ OIDC_ISSUER: 'http://127.0.0.1:3100/oidc' })).toEqual({ code: 0, stdout: 'account client unchanged\n', stderr: '' });
    const moved = await setup({ OIDC_ISSUER: 'http://127.0.0.1:3200/oidc' });
    expect(moved.stdout).toBe('account client updated\n');
    expect(await uris('oauth_redirect_uris', 'redirect_uri')).toEqual(['http://127.0.0.1:3200/v1/portal/account/callback']);
    const hash = (await pool.query('SELECT encode(secret_hash, \'hex\') AS h FROM oauth_clients')).rows[0].h as string;
    expect(first.stdout + first.stderr + moved.stdout).not.toContain(hash);
  });

  it('AUT-23-AC7: un client existente de otra app no se modifica', async () => {
    const tenant = (await pool.query("INSERT INTO tenants (name) VALUES ('Otro') RETURNING id")).rows[0].id;
    const app = (await pool.query(
      "INSERT INTO applications (tenant_id, slug, name) VALUES ($1, 'brujula', 'Brújula') RETURNING id", [tenant])).rows[0].id;
    const oc = (await pool.query(
      "INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash) VALUES ($1, 'brujula-dev', 'confidential', $2) RETURNING id",
      [app, Buffer.alloc(32)])).rows[0].id;
    await pool.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [oc, 'http://localhost:5173/auth/callback']);
    await pool.query('INSERT INTO oauth_post_logout_redirect_uris (oauth_client_id, post_logout_redirect_uri) VALUES ($1, $2)', [oc, 'http://localhost:5173/']);

    await expect(ensureAccountClient(pool, { clientId: 'brujula-dev', issuerOrigin: ORIGIN_A })).rejects.toBeInstanceOf(AccountClientConflictError);
    const r = await setup({ ACCOUNT_CLIENT_ID: 'brujula-dev' });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).not.toContain('brujula-dev');
    expect(await uris('oauth_redirect_uris', 'redirect_uri')).toEqual(['http://localhost:5173/auth/callback']);
    expect(await uris('oauth_post_logout_redirect_uris', 'post_logout_redirect_uri')).toEqual(['http://localhost:5173/']);
    expect(Number((await pool.query('SELECT count(*) AS n FROM tenants')).rows[0].n)).toBe(1);
  });

  it('AUT-23-AC7: con config inválida la CLI sale con 1 sin tocar la base', async () => {
    const r = await setup({ OIDC_ISSUER: 'no-es-una-url' });
    expect(r.code).toBe(1);
    expect(r.stderr).not.toContain('no-es-una-url');
    expect(Number((await pool.query('SELECT count(*) AS n FROM oauth_clients')).rows[0].n)).toBe(0);
  });

  it('AUT-23-AC7: pnpm db:seed (el proceso del seed) deja el client creado', async () => {
    const run = spawnSync(process.execPath, ['src/cli/seed-dev.ts'], {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...env(),
        SEED_TENANT_ID: '0198a0b2-0000-7000-8000-000000000001', SEED_TENANT_NAME: 'Empresa', SEED_APP_SLUG: 'brujula',
        SEED_APP_NAME: 'Brújula', SEED_CLIENT_ID: 'brujula-dev', SEED_CLIENT_REDIRECT_URIS: 'http://localhost:5173/auth/callback',
        SEED_USER_EMAIL: 'dev@example.com', SEED_USER_PASSWORD: 'una-clave-de-prueba-larga',
      },
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    expect(run.stderr).toContain('account client: created');
    expect((await pool.query("SELECT 1 FROM oauth_clients WHERE client_id = 'nexo-cuenta'")).rowCount).toBe(1);
  });
});
