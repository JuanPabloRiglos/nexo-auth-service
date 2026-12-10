import { configureAuditMirror, jsonLineAuditLogger } from '../audit/audit-events.ts';
import { normalizeEmail } from '../identity/email.ts';
import { lockPassword } from '../identity/password-lock.ts';
import { reactivateUser, suspendUser } from '../identity/user-status.ts';
import { generateRequestId } from '../shared/request-id.ts';
import { loadConfig, type AuthConfig, type Env } from '../shared/config.ts';
import { createPool, describeDbError, type Db } from '../shared/db.ts';

// AUT-18 D1: `pnpm user:suspend <email>` / `pnpm user:reactivate <email>`. AUT-31 D7c: ambos aceptan `email|userId` y suma
// `pnpm user:lock-password <email|userId>`. Nunca imprime ni loguea el email.
export type RunUserStatusOptions = {
  env: Env;
  argv: readonly string[];
  createPool: (config: AuthConfig) => Db;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  now?: () => Date;
};

const USAGE = 'usage: user-status <suspend|reactivate|lock-password> <email|userId>\n';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Un UUID se busca por `users.id`; todo lo demás es un email (así la reconciliación sale directo de los IDs del log).
export const classifyTarget = (arg: string): { by: 'id' | 'email'; value: string } =>
  UUID.test(arg.trim()) ? { by: 'id', value: arg.trim().toLowerCase() } : { by: 'email', value: normalizeEmail(arg) };

// Devuelve el código de salida; nunca lee `process.env` ni `process.argv`.
export const runUserStatus = async (options: RunUserStatusOptions): Promise<number> => {
  const { env, argv, stdout, stderr } = options;
  const [action, email, ...rest] = argv;
  if ((action !== 'suspend' && action !== 'reactivate' && action !== 'lock-password') || !email || rest.length > 0) {
    stderr.write(USAGE);
    return 2;
  }
  const config = loadConfig(env);
  if (!config.ok) {
    stderr.write(`user-status refused: invalid config: ${config.errors.map((e) => `${e.path} ${e.reason}`).join('; ')}\n`);
    return 1;
  }
  const pool = options.createPool(config.config);
  try {
    const target = classifyTarget(email);
    const found =
      target.by === 'id'
        ? await pool.query<{ user_id: string }>('SELECT id AS user_id FROM users WHERE id = $1', [target.value])
        : await pool.query<{ user_id: string }>('SELECT user_id FROM user_emails WHERE email_normalized = $1', [target.value]);
    const userId = found.rows[0]?.user_id;
    if (!userId) {
      stderr.write('user not found\n');
      return 1;
    }
    const params = { userId, now: (options.now ?? (() => new Date()))(), requestId: generateRequestId() };
    if (action === 'lock-password') {
      const locked = await lockPassword(pool, userId, params.now, params.requestId);
      if (locked.outcome === 'locked') {
        stdout.write(`locked user ${userId}\n`);
        return 0;
      }
      stderr.write(locked.outcome === 'no_credential' ? 'no password credential\n' : 'user not found\n');
      return 1;
    }
    const result = await (action === 'suspend' ? suspendUser(pool, params) : reactivateUser(pool, params));
    if (result.outcome === 'not_found') {
      stderr.write('user not found\n');
      return 1;
    }
    stdout.write(
      result.outcome === 'unchanged'
        ? `unchanged user ${userId} (already ${result.status})\n`
        : `${result.outcome} user ${userId}\n`,
    );
    return 0;
  } catch (err) {
    stderr.write(`user-status failed: ${JSON.stringify(describeDbError(err))}\n`);
    return 1;
  } finally {
    await pool.end();
  }
};

if (import.meta.main) {
  configureAuditMirror(jsonLineAuditLogger((line) => process.stderr.write(line)));
  process.exitCode = await runUserStatus({
    env: process.env,
    argv: process.argv.slice(2),
    createPool,
    stdout: process.stdout,
    stderr: process.stderr,
  });
}
