import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runBackup } from '../../ops/backup/backup.ts';
import { listCodeMigrations } from '../../ops/backup/migrations.ts';
import { createDockerPgTools } from '../../ops/backup/pg.ts';
import { RestoreError, runRestore, type NodeConn, type NodeOps } from '../../ops/backup/restore.ts';
import { backupName } from '../../ops/backup/retention.ts';
import { CONTAINER, createFakeSpawn, type FakeReply } from '../helpers/fake-docker.ts';

const secret = () => randomBytes(9).toString('hex');
const PW = { backup: secret(), admin: secret(), owner: secret(), app: secret() };
const KEY = randomBytes(32).toString('base64url');
const CODE_MIGRATIONS = listCodeMigrations(new URL('../../migrations', import.meta.url));

let dir: string;
let tmp: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bk-flow-')); tmp = mkdtempSync(join(tmpdir(), 'bk-tmp-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); rmSync(tmp, { recursive: true, force: true }); });

const sqlOf = (inner: string[]): string => inner[inner.indexOf('-c') + 1] ?? '';

const respondOk = (inner: string[]): FakeReply => {
  if (inner[0] === 'pg_dump') return { stdout: 'PGDMP-contenido-fake usuario@example.com' };
  if (inner[0] === 'psql') {
    const sql = sqlOf(inner);
    if (sql.includes('server_version')) return { stdout: '18.1\n' };
    if (sql.includes('pgmigrations')) return { stdout: `${CODE_MIGRATIONS.at(-1)}\n` };
  }
  return {};
};

const env = (extra: Record<string, string> = {}) => ({
  BACKUP_DIR: dir, BACKUP_TMP_DIR: tmp, BACKUP_ENCRYPTION_KEY: KEY, BACKUP_PG_CONTAINER: CONTAINER, BACKUP_PG_USER: 'nexo_auth_owner',
  BACKUP_PGPASSWORD: PW.backup, RESTORE_ADMIN_USER: 'postgres_admin', RESTORE_ADMIN_PGPASSWORD: PW.admin,
  RESTORE_OWNER_PGPASSWORD: PW.owner, RESTORE_APP_PGPASSWORD: PW.app, ...extra,
});

const okOps = (conns: NodeConn[] = [], applied: string[] = CODE_MIGRATIONS): NodeOps => ({
  checkAppCanRead: async (c) => void conns.push(c),
  listAppliedMigrations: async (c) => { conns.push(c); return applied; },
  migrate: async (c) => void conns.push(c),
  revoke: async (c) => { conns.push(c); return { payloads: 0, sessions: 0, users: 0, challenges: 0, recoveryTokens: 0 }; },
});

describe('AUT-31 AC8: credenciales fuera de argv', () => {
  it('AUT-31-AC8: ningún spawn (backup ni restore) lleva contraseñas ni URLs con credenciales en argv; el entorno trae PGPASSWORD', async () => {
    const fake = createFakeSpawn(respondOk);
    const tools = createDockerPgTools({ container: CONTAINER, spawn: fake.spawn });
    const result = await runBackup({ env: env(), tools, now: new Date('2026-12-10T10:00:00Z') });
    const conns: NodeConn[] = [];
    const report = await runRestore({ env: env(), archive: result.file, tools, nodeOps: okOps(conns), now: () => new Date('2026-12-10T12:00:00Z') });
    expect(report.status).toBe('ok');
    expect(report.rpoSeconds).toBe(7200);

    const commands = fake.calls.map((c) => c.inner[0]);
    expect(commands).toEqual(expect.arrayContaining(['pg_dump', 'psql', 'pg_restore']));
    expect(fake.calls.length).toBeGreaterThanOrEqual(7);
    for (const call of fake.calls) {
      const argv = call.args.join(' ');
      for (const pw of Object.values(PW)) expect(argv).not.toContain(pw);
      expect(argv).not.toContain(KEY);
      expect(argv).not.toMatch(/postgres(ql)?:\/\/\S*@/);
      expect(call.command).toBe('docker');
      // `-e PGPASSWORD` sin valor y la contraseña en el entorno del hijo.
      const i = call.args.indexOf('-e');
      expect(call.args[i + 1]).toBe('PGPASSWORD');
      const expected = call.inner.includes('nexo_auth_owner') ? PW.backup : PW.admin;
      expect(call.env.PGPASSWORD).toBe(expected);
    }
    // Las conexiones de Node son objetos (host/puerto/usuario/contraseña), nunca una URL.
    expect(conns.length).toBe(3);
    for (const c of conns) {
      expect(Object.keys(c).sort()).toEqual(['database', 'host', 'password', 'port', 'user']);
      expect(c.database).toBe(report.database);
    }
    expect(conns.find((c) => c.user === 'nexo_auth_app')?.password).toBe(PW.app);
  });
});

describe('AUT-31 AC1: backup y retención', () => {
  it('AUT-31-AC1: produce .dump.enc y .json con los campos de D1, sin el email en claro', async () => {
    const fake = createFakeSpawn(respondOk);
    const now = new Date('2026-12-10T10:00:00Z');
    const r = await runBackup({ env: env(), tools: createDockerPgTools({ container: CONTAINER, spawn: fake.spawn }), now });
    expect(r.file.endsWith('nexo-auth-20261210T100000Z.dump.enc')).toBe(true);
    expect(r.manifest).toMatchObject({ format: 'nexo-backup-v1', createdAt: now.toISOString(), pgServerVersion: '18.1', lastMigration: CODE_MIGRATIONS.at(-1) });
    expect(r.manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.manifest.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(existsSync(r.file.replace('.dump.enc', '.json'))).toBe(true);
    expect(readdirSync(dir).some((f) => f.endsWith('.partial'))).toBe(false);
  });

  it('AUT-31-AC1: si falla la escritura del archivo el backup rechaza (sin unhandledRejection) y no borra los viejos', async () => {
    const now = new Date('2026-12-10T10:00:00Z');
    mkdirSync(join(dir, `${backupName(now)}.partial`));
    const old = backupName(new Date(now.getTime() - 9 * 86_400_000));
    writeFileSync(join(dir, old), 'x');
    const fake = createFakeSpawn(respondOk);
    await expect(runBackup({ env: env(), tools: createDockerPgTools({ container: CONTAINER, spawn: fake.spawn }), now })).rejects.toThrow();
    expect(existsSync(join(dir, old))).toBe(true);
  });

  it('AUT-31-AC1: si el backup nuevo falla no se borra ninguno y no queda .partial; con éxito se aplica la retención', async () => {
    const now = new Date('2026-12-10T10:00:00Z');
    const old = backupName(new Date(now.getTime() - 9 * 86_400_000));
    writeFileSync(join(dir, old), 'x');
    writeFileSync(join(dir, old.replace('.dump.enc', '.json')), '{}');
    const failing = createFakeSpawn((inner) => (inner[0] === 'pg_dump' ? { stdout: 'parcial', code: 1, stderr: 'boom' } : respondOk(inner)));
    await expect(runBackup({ env: env(), tools: createDockerPgTools({ container: CONTAINER, spawn: failing.spawn }), now })).rejects.toThrow('pg_dump falló');
    expect(readdirSync(dir).sort()).toEqual([old, old.replace('.dump.enc', '.json')].sort());

    const ok = createFakeSpawn(respondOk);
    const r = await runBackup({ env: env(), tools: createDockerPgTools({ container: CONTAINER, spawn: ok.spawn }), now });
    expect(r.removed).toEqual([old]);
    expect(existsSync(join(dir, old))).toBe(false);
  });
});

describe('AUT-31 AC2/AC3: restore', () => {
  const makeBackup = async () => {
    const fake = createFakeSpawn(respondOk);
    const tools = createDockerPgTools({ container: CONTAINER, spawn: fake.spawn });
    const r = await runBackup({ env: env(), tools, now: new Date('2026-12-10T10:00:00Z') });
    return { file: r.file };
  };
  const leftovers = () => readdirSync(tmp).filter((n) => n.startsWith('nexo-restore-'));

  it('AUT-31-AC2: con un byte alterado aborta, no se llama a docker (ninguna base nueva) y no queda temporal', async () => {
    const { file } = await makeBackup();
    const { readFileSync } = await import('node:fs');
    const bytes = readFileSync(file);
    bytes[40] = (bytes[40] ?? 0) ^ 0xff;
    writeFileSync(file, bytes);
    const fake = createFakeSpawn(respondOk);
    await expect(runRestore({ env: env(), archive: file, tools: createDockerPgTools({ container: CONTAINER, spawn: fake.spawn }), nodeOps: okOps() })).rejects.toThrow('backup alterado o incompleto');
    expect(fake.calls).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  it('AUT-31-AC2: con el sha256 del manifiesto recalculado, el que falla es el tag GCM: sin docker, sin base y sin temporal', async () => {
    const { file } = await makeBackup();
    const { readFileSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    const bytes = readFileSync(file);
    bytes[60] = (bytes[60] ?? 0) ^ 0x01;
    writeFileSync(file, bytes);
    const manifestPath = file.replace('.dump.enc', '.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.sha256 = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const fake = createFakeSpawn(respondOk);
    await expect(runRestore({ env: env(), archive: file, tools: createDockerPgTools({ container: CONTAINER, spawn: fake.spawn }), nodeOps: okOps() })).rejects.toThrow('backup alterado o incompleto');
    expect(fake.calls).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  it('AUT-31-AC2: con una clave distinta aborta por keyId antes de descifrar', async () => {
    const { file } = await makeBackup();
    const fake = createFakeSpawn(respondOk);
    await expect(
      runRestore({ env: env({ BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('base64url') }), archive: file, tools: createDockerPgTools({ container: CONTAINER, spawn: fake.spawn }), nodeOps: okOps() }),
    ).rejects.toThrow('keyId');
    expect(fake.calls).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  it('AUT-31-AC2: un BACKUP_TMP_DIR dentro de BACKUP_DIR se rechaza antes de descifrar', async () => {
    const { file } = await makeBackup();
    const fake = createFakeSpawn(respondOk);
    await expect(
      runRestore({ env: env({ BACKUP_TMP_DIR: join(dir, 'tmp') }), archive: file, tools: createDockerPgTools({ container: CONTAINER, spawn: fake.spawn }), nodeOps: okOps() }),
    ).rejects.toThrow('BACKUP_TMP_DIR');
    expect(fake.calls).toHaveLength(0);
  });

  it('AUT-31-AC2: al abortar en medio de pg_restore el temporal desaparece', async () => {
    const { file } = await makeBackup();
    const controller = new AbortController();
    const fake = createFakeSpawn((inner) => {
      if (inner[0] === 'pg_restore') { setImmediate(() => controller.abort()); return { hang: true }; }
      return respondOk(inner);
    });
    await expect(
      runRestore({ env: env(), archive: file, tools: createDockerPgTools({ container: CONTAINER, spawn: fake.spawn }), nodeOps: okOps(), signal: controller.signal }),
    ).rejects.toThrow();
    expect(leftovers()).toEqual([]);
  });

  it('AUT-31-AC3: rechaza RESTORE_DB_NAME=nexo_auth y una base de restore que ya existe', async () => {
    const { file } = await makeBackup();
    const fake = createFakeSpawn(respondOk);
    const tools = createDockerPgTools({ container: CONTAINER, spawn: fake.spawn });
    await expect(runRestore({ env: env({ RESTORE_DB_NAME: 'nexo_auth' }), archive: file, tools, nodeOps: okOps() })).rejects.toThrow('nexo_auth_restore_');
    expect(fake.calls).toHaveLength(0);
    const exists = createFakeSpawn((inner) => (sqlOf(inner).includes('pg_database') ? { stdout: '1\n' } : respondOk(inner)));
    const err = await runRestore({ env: env({ RESTORE_DB_NAME: 'nexo_auth_restore_x' }), archive: file, tools: createDockerPgTools({ container: CONTAINER, spawn: exists.spawn }), nodeOps: okOps() }).catch((e) => e);
    // Una base existente NO es una base "no apta" nuestra (el runbook manda borrar las no aptas): error común, sin CREATE ni restore.
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RestoreError);
    expect(err.message).toContain('ya existe');
    expect(exists.calls.some((c) => sqlOf(c.inner).includes('CREATE DATABASE'))).toBe(false);
    expect(exists.calls.some((c) => c.inner[0] === 'pg_restore')).toBe(false);
  });

  it('AUT-31-AC3: grants.sql corre antes de pg_restore y nunca se usa --clean', async () => {
    const { file } = await makeBackup();
    const fake = createFakeSpawn(respondOk);
    await runRestore({ env: env(), archive: file, tools: createDockerPgTools({ container: CONTAINER, spawn: fake.spawn }), nodeOps: okOps() });
    const idx = (pred: (i: string[]) => boolean) => fake.calls.findIndex((c) => pred(c.inner));
    const grants = idx((i) => i.includes('-f'));
    const restore = idx((i) => i[0] === 'pg_restore');
    expect(grants).toBeGreaterThan(-1);
    expect(grants).toBeLessThan(restore);
    expect(fake.calls[grants]!.stdin.toString()).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES');
    expect(fake.calls[restore]!.inner).toEqual(expect.arrayContaining(['--exit-on-error', '--single-transaction', '--no-owner', '--no-privileges', '--role=nexo_auth_owner']));
    expect(fake.calls.some((c) => c.inner.includes('--clean'))).toBe(false);
    // Hardening B2/B3: grants.sql se reaplica DESPUÉS de pg_restore (--no-privileges deja los default privileges completos).
    const regrants = fake.calls.findIndex((c, i) => i > restore && c.inner.includes('-f') && c.stdin.toString().includes('REVOKE'));
    expect(regrants).toBeGreaterThan(restore);
  });

  it('AUT-31-AC3: una migración que el código no tiene aborta como no apta; una de menos migra y sigue', async () => {
    const { file } = await makeBackup();
    const tools = (f: ReturnType<typeof createFakeSpawn>) => createDockerPgTools({ container: CONTAINER, spawn: f.spawn });
    const err = await runRestore({ env: env(), archive: file, tools: tools(createFakeSpawn(respondOk)), nodeOps: okOps([], [...CODE_MIGRATIONS, '9999999999999_futura']) }).catch((e) => e);
    expect(err).toBeInstanceOf(RestoreError);
    expect(err.report).toMatchObject({ status: 'no-apta', failedStep: 'migraciones' });
    let migrated = false;
    const ops = { ...okOps([], CODE_MIGRATIONS.slice(0, -1)), migrate: async () => void (migrated = true) };
    const ok = await runRestore({ env: env(), archive: file, tools: tools(createFakeSpawn(respondOk)), nodeOps: ops });
    expect(migrated).toBe(true);
    expect(ok.migrationsApplied).toEqual([CODE_MIGRATIONS.at(-1)]);
  });

  it('AUT-31-AC3: si la app no puede leer la base restaurada, queda no apta (saltear grants.sql lo rompe)', async () => {
    const { file } = await makeBackup();
    const ops = { ...okOps(), checkAppCanRead: async () => { throw new Error('la app no puede leer la base restaurada'); } };
    const err = await runRestore({ env: env(), archive: file, tools: createDockerPgTools({ container: CONTAINER, spawn: createFakeSpawn(respondOk).spawn }), nodeOps: ops }).catch((e) => e);
    expect(err.report).toMatchObject({ status: 'no-apta', failedStep: 'verificar como app' });
  });
});
