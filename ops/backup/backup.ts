// Backup cifrado de la base de Auth (AUT-31 D1/D2). `pnpm ops:backup`.
// pg_dump (por docker exec) en streaming -> AES-256-GCM -> `.partial` -> rename -> manifiesto. La retención corre SOLO
// después de un backup nuevo exitoso. Nunca imprime la clave ni las credenciales.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { optional, positiveInt, required, type Env } from './config.ts';
import { createEncryptStream, keyIdOf, parseKey } from './crypto.ts';
import { createDockerPgTools, type PgTools } from './pg.ts';
import { applyRetention, backupName, manifestName } from './retention.ts';

export const MANIFEST_FORMAT = 'nexo-backup-v1';

export type Manifest = {
  format: typeof MANIFEST_FORMAT;
  createdAt: string;
  pgServerVersion: string;
  lastMigration: string | null;
  keyId: string;
  sha256: string;
  size: number;
};

export type BackupResult = { file: string; manifest: Manifest; removed: string[] };

class HashAndCount extends Transform {
  readonly hash = createHash('sha256');
  size = 0;
  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.hash.update(chunk);
    this.size += chunk.length;
    callback(null, chunk);
  }
}

export const runBackup = async (options: {
  env: Env;
  tools?: PgTools;
  now?: Date;
  signal?: AbortSignal;
}): Promise<BackupResult> => {
  const { env } = options;
  const dir = required(env, 'BACKUP_DIR');
  const key = parseKey(env.BACKUP_ENCRYPTION_KEY);
  const days = positiveInt(env, 'BACKUP_RETENTION_DAYS', 7);
  const user = required(env, 'BACKUP_PG_USER');
  const password = required(env, 'BACKUP_PGPASSWORD');
  const database = optional(env, 'BACKUP_PG_DATABASE', 'nexo_auth');
  const tools = options.tools ?? createDockerPgTools({ container: required(env, 'BACKUP_PG_CONTAINER') });
  const signal = options.signal;
  const now = options.now ?? new Date();

  const query = async (sql: string): Promise<string> => {
    const r = await tools.run({
      user, password, command: ['psql', '-X', '-tA', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', database, '-c', sql],
      ...(signal ? { signal } : {}),
    });
    if (r.code !== 0) throw new Error(`psql falló (código ${r.code}): ${r.stderr}`);
    return r.stdout.trim();
  };

  await mkdir(dir, { recursive: true });
  const pgServerVersion = await query('SHOW server_version');
  const lastMigration = (await query('SELECT name FROM pgmigrations ORDER BY name DESC LIMIT 1')) || null;

  const name = backupName(now);
  const final = join(dir, name);
  const partial = `${final}.partial`;
  const encrypt = createEncryptStream(key);
  const counter = new HashAndCount();
  // Se observa YA (catch defensivo): si el archivo falla antes del await, no hay unhandledRejection.
  let sinkError: unknown;
  const sink = pipeline(encrypt, counter, createWriteStream(partial, { mode: 0o600 })).catch((error: unknown) => { sinkError = error ?? new Error('falló la escritura del backup'); });
  let dump: Awaited<ReturnType<PgTools['run']>>;
  try {
    // El stream de pg_dump termina el cifrador al cerrar su stdout; si pg_dump falla, el archivo parcial se descarta.
    dump = await tools.run({
      user, password, stdout: encrypt,
      command: ['pg_dump', '--format=custom', '--no-owner', '--no-privileges', '-U', user, '-d', database],
      ...(signal ? { signal } : {}),
    });
    await sink;
    if (sinkError) throw sinkError;
  } catch (error) {
    encrypt.destroy();
    await sink;
    await rm(partial, { force: true });
    throw error;
  }
  if (dump.code !== 0) {
    await rm(partial, { force: true });
    throw new Error(`pg_dump falló (código ${dump.code}): ${dump.stderr}`);
  }
  await rename(partial, final);

  const manifest: Manifest = {
    format: MANIFEST_FORMAT,
    createdAt: now.toISOString(),
    pgServerVersion,
    lastMigration,
    keyId: keyIdOf(key),
    sha256: counter.hash.digest('hex'),
    size: counter.size,
  };
  await writeFile(join(dir, manifestName(name)), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  const removed = await applyRetention(dir, now, days, name);
  return { file: final, manifest, removed };
};

if (import.meta.main) {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());
  try {
    const result = await runBackup({ env: process.env, signal: controller.signal });
    process.stdout.write(
      `${JSON.stringify({ file: result.file, createdAt: result.manifest.createdAt, size: result.manifest.size, keyId: result.manifest.keyId, removed: result.removed }, null, 2)}\n`,
    );
  } catch (error) {
    process.stderr.write(`backup falló: ${error instanceof Error ? error.message : 'error desconocido'}\n`);
    process.exitCode = 1;
  }
}
