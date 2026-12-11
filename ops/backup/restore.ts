// Restore AISLADO de un backup cifrado (AUT-31 D3). `pnpm ops:restore <archivo.dump.enc>`.
// 1) integridad antes que nada: manifiesto, keyId, sha256 y descifrado completo a un temporal CON el tag GCM verificado,
//    todo ANTES de crear ninguna base; 2) base nueva `nexo_auth_restore_<ts>` (nunca una existente ni la de origen);
// 3) permisos (`grants.sql`) ANTES de `pg_restore`; 4) verificación como `nexo_auth_app`; 5) migraciones; 6) revocación.
// El corte del servicio y el cambio de DATABASE_URL a la base restaurada son pasos del runbook.
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import pg from 'pg';
import { runner } from 'node-pg-migrate';

import { runPostRestore, type RestoreCounts } from '../../src/ops/post-restore.ts';
import { generateRequestId } from '../../src/shared/request-id.ts';
import { MANIFEST_FORMAT, type Manifest } from './backup.ts';
import { optional, required, type Env } from './config.ts';
import { decryptFile, INTEGRITY_MESSAGE, BackupIntegrityError, keyIdOf, KeyMismatchError, parseKey } from './crypto.ts';
import { compareMigrations, listCodeMigrations } from './migrations.ts';
import { createDockerPgTools, type PgTools } from './pg.ts';
import { compactTimestamp, manifestName } from './retention.ts';

const OWNER = 'nexo_auth_owner';
const APP = 'nexo_auth_app';
const RESTORE_PREFIX = 'nexo_auth_restore_';
const DB_NAME = /^nexo_auth_restore_[a-z0-9_]{1,40}$/;
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
const GRANTS_SQL = fileURLToPath(new URL('../db/grants.sql', import.meta.url));

export type NodeConn = { host: string; port: number; user: string; password: string; database: string };

// Pasos que van por Node (`pg` con configuración por objeto, nunca una URL): verificar como app, migrar y revocar.
export type NodeOps = {
  checkAppCanRead(conn: NodeConn): Promise<void>;
  listAppliedMigrations(conn: NodeConn): Promise<string[]>;
  migrate(conn: NodeConn): Promise<void>;
  revoke(conn: NodeConn, now: Date): Promise<RestoreCounts>;
};

export type RestoreStep = { step: string; ms: number };
export type RestoreReport = {
  status: 'ok' | 'no-apta';
  database: string;
  // true SOLO si este restore creó la base. Una base "no apta" se borra únicamente con created: true.
  created: boolean;
  snapshotAt: string;
  rpoSeconds: number;
  steps: RestoreStep[];
  totalMs: number;
  migrationsApplied: string[];
  revocation?: RestoreCounts;
  failedStep?: string;
  error?: string;
};

// Una base ya creada que no quedó apta: el informe viaja con el error (el runbook dice borrarla).
export class RestoreError extends Error {
  readonly report: RestoreReport;
  constructor(message: string, report: RestoreReport) {
    super(message);
    this.name = 'RestoreError';
    this.report = report;
  }
}

const withClient = async <T>(conn: NodeConn, run: (client: pg.Client) => Promise<T>): Promise<T> => {
  const client = new pg.Client({ ...conn, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
};

export const pgNodeOps: NodeOps = {
  async checkAppCanRead(conn) {
    try {
      await withClient(conn, (client) => client.query('SELECT 1 FROM users LIMIT 1'));
    } catch (error) {
      if ((error as { code?: string }).code === '42501') throw new Error('la app no puede leer la base restaurada');
      throw error;
    }
  },
  listAppliedMigrations: (conn) =>
    withClient(conn, async (client) => (await client.query<{ name: string }>('SELECT name FROM pgmigrations ORDER BY name')).rows.map((r) => r.name)),
  migrate: (conn) =>
    withClient(conn, async (client) => {
      await runner({
        dbClient: client, dir: MIGRATIONS_DIR, direction: 'up', migrationsTable: 'pgmigrations', count: Infinity,
        singleTransaction: true, log: () => undefined,
      });
    }),
  async revoke(conn, now) {
    const pool = new pg.Pool({ ...conn, max: 1, connectionTimeoutMillis: 5000 });
    try {
      return await runPostRestore(pool, { now, requestId: generateRequestId() });
    } finally {
      await pool.end();
    }
  },
};

const sha256File = async (path: string): Promise<string> => {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
};

const insideOf = (parent: string, child: string): boolean => {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

export const runRestore = async (options: {
  env: Env;
  archive: string;
  tools?: PgTools;
  nodeOps?: NodeOps;
  signal?: AbortSignal;
  now?: () => Date;
}): Promise<RestoreReport> => {
  const { env, archive, signal } = options;
  const now = options.now ?? (() => new Date());
  const startedAt = Date.now();

  // ---- Validación barata, antes de tocar el archivo ----
  const key = parseKey(env.BACKUP_ENCRYPTION_KEY);
  const admin = required(env, 'RESTORE_ADMIN_USER');
  const adminPassword = required(env, 'RESTORE_ADMIN_PGPASSWORD');
  const ownerPassword = required(env, 'RESTORE_OWNER_PGPASSWORD');
  const appPassword = required(env, 'RESTORE_APP_PGPASSWORD');
  const tools = options.tools ?? createDockerPgTools({ container: required(env, 'BACKUP_PG_CONTAINER') });
  const nodeOps = options.nodeOps ?? pgNodeOps;
  const host = optional(env, 'BACKUP_PG_HOST', '127.0.0.1');
  const port = Number(optional(env, 'BACKUP_PG_PORT', '5432'));
  const database = env.RESTORE_DB_NAME || `${RESTORE_PREFIX}${compactTimestamp(now()).toLowerCase()}`;
  if (!database.startsWith(RESTORE_PREFIX) || !DB_NAME.test(database)) {
    throw new Error(`el nombre de la base de restore debe empezar con ${RESTORE_PREFIX} (a-z, 0-9 y _)`);
  }
  const tmpRoot = env.BACKUP_TMP_DIR || tmpdir();
  if (env.BACKUP_DIR && insideOf(env.BACKUP_DIR, tmpRoot)) {
    throw new Error('BACKUP_TMP_DIR no puede estar dentro de BACKUP_DIR (esa carpeta suele sincronizarse fuera del host)');
  }

  // ---- Integridad antes que nada ----
  const manifest = JSON.parse(await readFile(join(dirname(resolve(archive)), manifestName(basename(archive))), 'utf8')) as Manifest;
  if (manifest.format !== MANIFEST_FORMAT) throw new Error('manifiesto desconocido');
  if (manifest.keyId !== keyIdOf(key)) throw new KeyMismatchError();
  if ((await sha256File(archive)) !== manifest.sha256) throw new BackupIntegrityError();
  signal?.throwIfAborted();

  const snapshotAt = new Date(manifest.createdAt);
  const steps: RestoreStep[] = [];
  let created = false;
  const report = (extra: Partial<RestoreReport> = {}): RestoreReport => ({
    status: 'ok',
    database,
    created,
    snapshotAt: snapshotAt.toISOString(),
    rpoSeconds: Math.round((now().getTime() - snapshotAt.getTime()) / 1000),
    steps,
    totalMs: Date.now() - startedAt,
    migrationsApplied: [],
    ...extra,
  });
  const timed = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
    signal?.throwIfAborted();
    const t0 = Date.now();
    try {
      return await run();
    } finally {
      steps.push({ step, ms: Date.now() - t0 });
    }
  };

  await mkdir(tmpRoot, { recursive: true });
  const tmpDir = await mkdtemp(join(tmpRoot, 'nexo-restore-'));
  try {
    // 0700 en el directorio y 0600 en el archivo; en Windows/NTFS el chmod no hace nada.
    await chmod(tmpDir, 0o700).catch(() => undefined);
    const dumpFile = join(tmpDir, 'restore.dump');
    await timed('descifrar', () => decryptFile(archive, dumpFile, key, signal));

    // De acá en adelante existe (o va a existir) la base destino: un fallo la deja marcada como no apta.
    let applied: string[] = [];
    let current = 'crear base';
    let revocation: RestoreCounts | undefined;
    const psql = (args: string[], extra: { stdin?: Readable } = {}) =>
      tools.run({
        user: admin, password: adminPassword, command: ['psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', admin, ...args],
        ...extra, ...(signal ? { signal } : {}),
      });
    const must = async (promise: ReturnType<typeof psql>, what: string): Promise<string> => {
      const r = await promise;
      if (r.code !== 0) throw new Error(`${what} falló (código ${r.code}): ${r.stderr}`);
      return r.stdout;
    };
    const conn = (user: string, password: string): NodeConn => ({ host, port, user, password, database });
    // Una base que ya existe (o un CREATE que falla) es un error común: NO es una base "no apta" nuestra y nunca se la
    // ofrece para borrar. Solo lo que este restore creó (created: true) puede quedar marcado como no apta.
    await timed('crear base', async () => {
      const exists = await must(psql(['-t', '-A', '-d', 'postgres', '-c', `SELECT 1 FROM pg_database WHERE datname = '${database}'`]), 'consulta de bases');
      if (exists.trim() !== '') throw new Error('la base de restore ya existe: el restore nunca escribe sobre una base existente');
      await must(psql(['-d', 'postgres', '-c', `CREATE DATABASE "${database}" OWNER ${OWNER}`]), 'CREATE DATABASE');
      created = true;
    });
    try {
      current = 'permisos';
      await timed('permisos (grants.sql)', async () => {
        await must(psql(['-d', database, '-v', `db=${database}`, '-v', `owner=${OWNER}`, '-v', `app=${APP}`, '-f', '-'], { stdin: Readable.from([readFileSync(GRANTS_SQL)]) }), 'grants.sql');
      });
      current = 'pg_restore';
      await timed('pg_restore', async () => {
        const r = await tools.run({
          user: admin, password: adminPassword, stdin: createReadStream(dumpFile),
          command: ['pg_restore', '--exit-on-error', '--single-transaction', '--no-owner', '--no-privileges', `--role=${OWNER}`, '-U', admin, '-d', database],
          ...(signal ? { signal } : {}),
        });
        if (r.code !== 0) throw new Error(`pg_restore falló (código ${r.code}): ${r.stderr}`);
        // `--no-privileges` descarta los GRANT/REVOKE del dump y las tablas restauradas heredan los default privileges: se
        // reaplica grants.sql (idempotente) para que el app no tenga DELETE en audit_events ni DML en pgmigrations.
        await must(psql(['-d', database, '-v', `db=${database}`, '-v', `owner=${OWNER}`, '-v', `app=${APP}`, '-f', '-'], { stdin: Readable.from([readFileSync(GRANTS_SQL)]) }), 'grants.sql tras pg_restore');
      });
      current = 'verificar como app';
      await timed('verificar como app', () => nodeOps.checkAppCanRead(conn(APP, appPassword)));
      current = 'migraciones';
      await timed('migraciones', async () => {
        const inDatabase = await nodeOps.listAppliedMigrations(conn(OWNER, ownerPassword));
        const diff = compareMigrations(inDatabase, listCodeMigrations(MIGRATIONS_DIR));
        if (diff.unknown.length > 0) {
          throw new Error(`la base tiene ${diff.unknown.length} migración(es) que este código no conoce (backup de un código más nuevo)`);
        }
        if (diff.missing.length > 0) {
          await nodeOps.migrate(conn(OWNER, ownerPassword));
          applied = diff.missing;
        }
      });
      current = 'revocación';
      revocation = await timed('revocación post-restore', () => nodeOps.revoke(conn(OWNER, ownerPassword), now()));
    } catch (error) {
      if (signal?.aborted) {
        throw new RestoreError(
          `restore abortado en el paso "${current}": la base ${database} quedó creada (created: true); borrarla`,
          report({ status: 'no-apta', failedStep: current, error: 'abortado', migrationsApplied: applied }),
        );
      }
      const message = error instanceof Error ? error.message : 'error desconocido';
      throw new RestoreError(
        `restore falló en el paso "${current}": ${message}`,
        report({ status: 'no-apta', failedStep: current, error: message, migrationsApplied: applied }),
      );
    }
    return report({ migrationsApplied: applied, ...(revocation ? { revocation } : {}) });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
};

export { INTEGRITY_MESSAGE };

if (import.meta.main) {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());
  const archive = process.argv[2];
  if (!archive) {
    process.stderr.write('uso: pnpm ops:restore <archivo.dump.enc>\n');
    process.exitCode = 2;
  } else {
    try {
      const report = await runRestore({ env: process.env, archive, signal: controller.signal });
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } catch (error) {
      // El informe (database y created) sale siempre que el restore llegó a crear una base.
      if (error instanceof RestoreError) process.stdout.write(`${JSON.stringify(error.report, null, 2)}\n`);
      process.stderr.write(`restore falló: ${error instanceof Error ? error.message : 'error desconocido'}\n`);
      process.exitCode = 1;
    }
  }
}
