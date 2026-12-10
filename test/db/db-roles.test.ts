import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { runner } from 'node-pg-migrate';

import { MIGRATIONS_DIR } from './ephemeral.ts';
import { testDatabaseUrl, withDatabase } from './helpers.ts';

// AUT-30 D5. Aplica ops/db/roles.sql y grants.sql con el psql del contenedor de Postgres (no hace falta psql en el host).
// Crea/rota los roles nexo_auth_owner y nexo_auth_app del cluster de test; las bases son efímeras.
const ROLES_SQL = readFileSync(fileURLToPath(new URL('../../ops/db/roles.sql', import.meta.url)), 'utf8');
const GRANTS_SQL = readFileSync(fileURLToPath(new URL('../../ops/db/grants.sql', import.meta.url)), 'utf8');
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const owner = 'nexo_auth_owner';
const app = 'nexo_auth_app';
const ownerPassword = randomBytes(12).toString('hex');
const appPassword = randomBytes(12).toString('hex');

const adminUrl = (): string => withDatabase(testDatabaseUrl(), 'postgres');

const asRole = (role: string, password: string, database: string): string => {
  const url = new URL(withDatabase(testDatabaseUrl(), database));
  url.username = role;
  url.password = password;
  return url.toString();
};

// El contenedor que publica el puerto de TEST_DATABASE_URL.
const containerId = (): string => {
  const port = new URL(testDatabaseUrl()).port || '5432';
  const out = spawnSync('docker', ['ps', '-q', '--filter', `publish=${port}`], { encoding: 'utf8' });
  const id = out.stdout.trim().split('\n')[0];
  if (out.status !== 0 || !id) throw new Error(`no hay un contenedor de Postgres publicado en el puerto ${port} (pnpm db:up)`);
  return id;
};

// psql dentro del contenedor; el SQL entra por stdin. Las contraseñas pasan por el entorno del proceso (`-e NOMBRE` sin
// valor las hereda del cliente docker): no quedan en argv.
const psql = (container: string, sql: string, database: string, vars: Record<string, string> = {}, secrets: Record<string, string> = {}) => {
  const args = ['exec', '-i', ...Object.keys(secrets).flatMap((k) => ['-e', k]), container, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    '-U', new URL(testDatabaseUrl()).username, '-d', database, ...Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`]), '-f', '-'];
  return spawnSync('docker', args, { input: sql, encoding: 'utf8', env: { ...process.env, ...secrets } });
};

const sqlstate = async (url: string, sql: string): Promise<string | undefined> => {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    await client.query(sql);
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  } finally {
    await client.end().catch(() => undefined);
  }
};

const migrateAs = async (url: string): Promise<void> => {
  await runner({ databaseUrl: url, dir: MIGRATIONS_DIR, direction: 'up', migrationsTable: 'pgmigrations', count: Infinity, singleTransaction: true, log: () => undefined });
};

describe('roles y permisos de base (AUT-30 D5)', () => {
  let container = '';
  const created: string[] = [];

  const createDatabase = async (name: string, withOwner: boolean): Promise<void> => {
    const admin = new pg.Client({ connectionString: adminUrl() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${name}${withOwner ? ` OWNER ${owner}` : ''}`);
      created.push(name);
    } finally {
      await admin.end();
    }
  };
  const applyGrants = (name: string) => psql(container, GRANTS_SQL, name, { db: name, owner, app });

  beforeAll(() => {
    // Nunca contra una base que no sea local: crea roles y rota contraseñas del cluster.
    const host = new URL(testDatabaseUrl()).hostname;
    if (!LOOPBACK.has(host)) throw new Error('db-roles solo corre contra un Postgres local (host loopback)');
    container = containerId();
    const result = psql(container, ROLES_SQL, 'postgres', {}, { NEXO_AUTH_OWNER_PASSWORD: ownerPassword, NEXO_AUTH_APP_PASSWORD: appPassword });
    if (result.status !== 0) throw new Error(`roles.sql falló: ${result.stderr}`);
  });

  afterAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl() });
    await admin.connect();
    try {
      for (const name of created) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  it('AUT-30-AC4: roles.sql es idempotente y rota las contraseñas; sin contraseñas en el entorno aborta', async () => {
    const newOwner = randomBytes(12).toString('hex');
    const rerun = psql(container, ROLES_SQL, 'postgres', {}, { NEXO_AUTH_OWNER_PASSWORD: newOwner, NEXO_AUTH_APP_PASSWORD: appPassword });
    expect(rerun.status).toBe(0);
    // La contraseña vieja ya no sirve y la nueva sí.
    expect(await sqlstate(asRole(owner, ownerPassword, 'postgres'), 'SELECT 1')).toBe('28P01');
    expect(await sqlstate(asRole(owner, newOwner, 'postgres'), 'SELECT 1')).toBeUndefined();
    // Se deja la contraseña original para el resto de los tests.
    const restore = psql(container, ROLES_SQL, 'postgres', {}, { NEXO_AUTH_OWNER_PASSWORD: ownerPassword, NEXO_AUTH_APP_PASSWORD: appPassword });
    expect(restore.status).toBe(0);

    const missing = psql(container, ROLES_SQL, 'postgres', {}, { NEXO_AUTH_OWNER_PASSWORD: ownerPassword });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('NEXO_AUTH_APP_PASSWORD');
    expect(missing.stderr).not.toContain(ownerPassword);
  });

  it('AUT-30-AC4: con grants.sql el app hace DML, no DDL, y lo que crea el owner después es legible', async () => {
    const name = `auth_roles_${randomBytes(5).toString('hex')}`;
    await createDatabase(name, false);
    const granted = applyGrants(name);
    expect(granted.status, granted.stderr).toBe(0);
    // Idempotente.
    expect(applyGrants(name).status).toBe(0);
    await migrateAs(asRole(owner, ownerPassword, name));

    const appUrl = asRole(app, appPassword, name);
    expect(await sqlstate(appUrl, 'SELECT count(*) FROM users')).toBeUndefined();
    expect(await sqlstate(appUrl, 'SELECT count(*) FROM pgmigrations')).toBeUndefined();
    expect(await sqlstate(appUrl, 'UPDATE users SET display_name = display_name WHERE false')).toBeUndefined();
    expect(await sqlstate(appUrl, 'DELETE FROM login_throttle WHERE false')).toBeUndefined();
    expect(await sqlstate(appUrl, 'CREATE TABLE x ()')).toBe('42501');
    expect(await sqlstate(appUrl, 'DROP TABLE users')).toBe('42501');
    expect(await sqlstate(appUrl, 'TRUNCATE users')).toBe('42501');

    // Default privileges: una tabla que el owner crea después también la lee el app.
    expect(await sqlstate(asRole(owner, ownerPassword, name), 'CREATE TABLE despues (id int)')).toBeUndefined();
    expect(await sqlstate(appUrl, 'SELECT * FROM despues')).toBeUndefined();
  });

  it('AUT-30-AC4: en una segunda base CREATE DATABASE ... OWNER, con grants.sql el app lee; sin grants.sql, 42501', async () => {
    const withGrants = `auth_roles_${randomBytes(5).toString('hex')}`;
    const without = `auth_roles_${randomBytes(5).toString('hex')}`;
    await createDatabase(withGrants, true);
    await createDatabase(without, true);
    expect(applyGrants(withGrants).status).toBe(0);
    await migrateAs(asRole(owner, ownerPassword, withGrants));
    await migrateAs(asRole(owner, ownerPassword, without));

    expect(await sqlstate(asRole(app, appPassword, withGrants), 'SELECT count(*) FROM users')).toBeUndefined();
    expect(await sqlstate(asRole(app, appPassword, without), 'SELECT count(*) FROM users')).toBe('42501');
  });
});
