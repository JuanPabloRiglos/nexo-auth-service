import { configureAuditMirror, jsonLineAuditLogger } from '../audit/audit-events.ts';
import { runPostRestore } from '../ops/post-restore.ts';
import { generateRequestId } from '../shared/request-id.ts';
import { loadConfig, type AuthConfig, type Env } from '../shared/config.ts';
import { createPool, describeDbError, type Db } from '../shared/db.ts';

// AUT-31 D4: `node src/cli/post-restore.ts` (está en la imagen). Revoca todo contra DATABASE_URL; idempotente.
export type RunPostRestoreOptions = {
  env: Env;
  createPool: (config: AuthConfig) => Db;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  now?: () => Date;
};

export const runPostRestoreCli = async (options: RunPostRestoreOptions): Promise<number> => {
  const { env, stdout, stderr } = options;
  const config = loadConfig(env);
  if (!config.ok) {
    stderr.write(`post-restore refused: invalid config: ${config.errors.map((e) => `${e.path} ${e.reason}`).join('; ')}\n`);
    return 1;
  }
  const pool = options.createPool(config.config);
  try {
    const counts = await runPostRestore(pool, { now: (options.now ?? (() => new Date()))(), requestId: generateRequestId() });
    stdout.write(`${JSON.stringify({ restore: counts })}\n`);
    return 0;
  } catch (err) {
    stderr.write(`post-restore failed: ${JSON.stringify(describeDbError(err))}\n`);
    return 1;
  } finally {
    await pool.end();
  }
};

if (import.meta.main) {
  configureAuditMirror(jsonLineAuditLogger((line) => process.stderr.write(line)));
  process.exitCode = await runPostRestoreCli({ env: process.env, createPool, stdout: process.stdout, stderr: process.stderr });
}
