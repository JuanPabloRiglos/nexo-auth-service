import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { runner } from 'node-pg-migrate';

import { buildApp } from '../../src/app.ts';
import { runCleanup } from '../../src/ops/cleanup.ts';
import { buildTestConfig } from '../helpers/config.ts';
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
  // Hardening B2/B3 (docs/seguridad/2026-12-10-pruebas-seguridad.md). Una base con owner, grants y migraciones, y filas de auditoría
  // sembradas por el propio rol de la app (INSERT sí puede).
  const hardenedDb = async () => {
    const name = `auth_roles_${randomBytes(5).toString('hex')}`;
    await createDatabase(name, false);
    expect(applyGrants(name).status).toBe(0);
    await migrateAs(asRole(owner, ownerPassword, name));
    const appUrl = asRole(app, appPassword, name);
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    const insert = (id: string, daysAgo: number) =>
      client.query(
        "INSERT INTO audit_events (occurred_at, action, request_id, metadata) VALUES (now() - make_interval(days => $1::int), 'auth.login.failed', $2, '{}')",
        [daysAgo, id],
      );
    await insert('vencida', 100);
    await insert('vigente', 1);
    return { name, appUrl, client, insert };
  };

  it('AUT-HARD-B2: el app no puede hacer DELETE en audit_events (vigente ni vencida); la limpieza borra solo lo vencido', async () => {
    const { appUrl, client } = await hardenedDb();
    try {
      expect(await sqlstate(appUrl, "DELETE FROM audit_events WHERE request_id = 'vigente'")).toBe('42501');
      expect(await sqlstate(appUrl, "DELETE FROM audit_events WHERE request_id = 'vencida'")).toBe('42501');
      expect(await sqlstate(appUrl, 'UPDATE audit_events SET action = action')).toBeDefined();
      const result = await runCleanup(client, new Date(), { auditRetentionDays: 90 });
      expect(result.errors).toEqual([]);
      expect(result.counts.audit_events).toBe(1);
      const left = await client.query('SELECT request_id FROM audit_events');
      expect(left.rows.map((r) => r.request_id)).toEqual(['vigente']);
    } finally {
      await client.end();
    }
  });

  it('AUT-HARD-B2: purge_audit_events aplica un piso de 7 días aunque el llamador pida borrar todo, y rechaza argumentos nulos', async () => {
    const { appUrl, client, insert } = await hardenedDb();
    try {
      await insert('de-6-dias', 6);
      await insert('de-8-dias', 8);
      const purged = await client.query("SELECT purge_audit_events(now() + interval '10 years', 100) AS n");
      expect(purged.rows[0].n).toBe(2); // 'vencida' (100 d) y 'de-8-dias'
      const left = await client.query('SELECT request_id FROM audit_events ORDER BY request_id');
      expect(left.rows.map((r) => r.request_id)).toEqual(['de-6-dias', 'vigente']);
      expect(await sqlstate(appUrl, 'SELECT purge_audit_events(NULL, 10)')).toBe('22023');
      expect(await sqlstate(appUrl, "SELECT purge_audit_events(now(), 0)")).toBe('22023');
    } finally {
      await client.end();
    }
  });

  it('AUT-HARD-B3: el app lee pgmigrations pero no la escribe; /readyz sigue en 200', async () => {
    const { appUrl, client } = await hardenedDb();
    let server: ReturnType<typeof buildApp> | undefined;
    try {
      expect(await sqlstate(appUrl, 'SELECT count(*) FROM pgmigrations')).toBeUndefined();
      expect(await sqlstate(appUrl, "INSERT INTO pgmigrations (name, run_on) VALUES ('9999999999999_x', now())")).toBe('42501');
      expect(await sqlstate(appUrl, "UPDATE pgmigrations SET name = name WHERE false")).toBe('42501');
      expect(await sqlstate(appUrl, 'DELETE FROM pgmigrations WHERE false')).toBe('42501');
      server = buildApp(buildTestConfig({ DATABASE_URL: appUrl }), { logStream: { write: () => undefined } });
      await server.listen({ host: '127.0.0.1', port: 0 });
      expect((await server.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);
    } finally {
      await server?.close();
      await client.end();
    }
  });

  it('AUT-HARD-B2/B3: re-correr grants.sql (base restaurada o ya migrada) deja el REVOKE aunque antes se hubiera dado el permiso', async () => {
    const { name, appUrl, client } = await hardenedDb();
    try {
      // Simula el estado tras pg_restore --no-privileges: las tablas con los default privileges completos.
      expect(psql(container, `GRANT DELETE ON audit_events TO ${app}; GRANT INSERT, UPDATE, DELETE ON pgmigrations TO ${app}`, name).status).toBe(0);
      expect(await sqlstate(appUrl, 'DELETE FROM audit_events WHERE false')).toBeUndefined();
      expect(applyGrants(name).status).toBe(0);
      expect(await sqlstate(appUrl, 'DELETE FROM audit_events WHERE false')).toBe('42501');
      expect(await sqlstate(appUrl, 'DELETE FROM pgmigrations WHERE false')).toBe('42501');
      // El resto del DML sigue.
      expect(await sqlstate(appUrl, 'DELETE FROM login_throttle WHERE false')).toBeUndefined();
    } finally {
      await client.end();
    }
  });

  it('AUT-HARD-B2: EXECUTE de purge_audit_events solo para la app: un rol sin grant no puede, la app sí, y runCleanup como app anda', async () => {
    const { name, appUrl, client } = await hardenedDb();
    try {
      const extra = 'nexo_hard_extra';
      const extraPassword = randomBytes(12).toString('hex');
      const admin = new pg.Client({ connectionString: adminUrl() });
      await admin.connect();
      try {
        await admin.query(`DROP ROLE IF EXISTS ${extra}`);
        await admin.query(`CREATE ROLE ${extra} LOGIN PASSWORD '${extraPassword}'`);
        await admin.query(`GRANT CONNECT ON DATABASE ${name} TO ${extra}`);
      } finally {
        await admin.end();
      }
      try {
        expect(await sqlstate(asRole(extra, extraPassword, name), 'SELECT purge_audit_events(now(), 10)')).toBe('42501');
        expect(await sqlstate(appUrl, 'SELECT purge_audit_events(now(), 10)')).toBeUndefined();
        // Re-correr grants.sql después de migrar mantiene el EXECUTE de la app y fuera a PUBLIC.
        expect(applyGrants(name).status).toBe(0);
        expect(await sqlstate(asRole(extra, extraPassword, name), 'SELECT purge_audit_events(now(), 10)')).toBe('42501');
        const result = await runCleanup(client, new Date(), { auditRetentionDays: 90 });
        expect(result.errors).toEqual([]);
      } finally {
        const cleanup = new pg.Client({ connectionString: adminUrl() });
        await cleanup.connect();
        await cleanup.query(`DROP OWNED BY ${extra}`).catch(() => undefined);
        await cleanup.query(`DROP ROLE IF EXISTS ${extra}`).catch(() => undefined);
        await cleanup.end();
      }
    } finally {
      await client.end();
    }
  });

  it('AUT-HARD-B2: upgrade de una base con el grants.sql viejo (sin EXECUTE de funciones): la migración le da EXECUTE a la app y la limpieza anda', async () => {
    // El grants.sql anterior al hardening: sin la línea de default privileges de funciones ni el bloque condicional.
    const oldGrants = GRANTS_SQL.slice(0, GRANTS_SQL.indexOf('-- Hardening (hallazgos'))
      .split('\n')
      .filter((line) => !line.includes('ON FUNCTIONS') && !line.includes('purge_audit_events'))
      .join('\n');
    expect(oldGrants).not.toContain('purge_audit_events');
    const name = `auth_roles_${randomBytes(5).toString('hex')}`;
    await createDatabase(name, false);
    const granted = psql(container, oldGrants, name, { db: name, owner, app });
    expect(granted.status, granted.stderr).toBe(0);
    await migrateAs(asRole(owner, ownerPassword, name));
    const appUrl = asRole(app, appPassword, name);
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    const extra = 'nexo_hard_noinsert';
    const extraPassword = randomBytes(12).toString('hex');
    const admin = new pg.Client({ connectionString: adminUrl() });
    await admin.connect();
    try {
      await admin.query(`DROP ROLE IF EXISTS ${extra}`);
      await admin.query(`CREATE ROLE ${extra} LOGIN PASSWORD '${extraPassword}'`);
      await admin.query(`GRANT CONNECT ON DATABASE ${name} TO ${extra}`);
      const result = await runCleanup(client, new Date(), { auditRetentionDays: 90 });
      expect(result.errors).toEqual([]);
      expect(await sqlstate(appUrl, 'SELECT purge_audit_events(now(), 10)')).toBeUndefined();
      expect(await sqlstate(asRole(extra, extraPassword, name), 'SELECT purge_audit_events(now(), 10)')).toBe('42501');
    } finally {
      await client.end();
      await admin.query(`DROP OWNED BY ${extra}`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${extra}`).catch(() => undefined);
      await admin.end();
    }
  });
});
