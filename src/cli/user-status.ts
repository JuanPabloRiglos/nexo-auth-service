import { normalizeEmail } from '../identity/email.ts';
import { reactivateUser, suspendUser } from '../identity/user-status.ts';
import { generateRequestId } from '../shared/request-id.ts';
import { loadConfig, type AuthConfig, type Env } from '../shared/config.ts';
import { createPool, describeDbError, type Db } from '../shared/db.ts';

// AUT-18 D1: `pnpm user:suspend <email>` / `pnpm user:reactivate <email>`. Nunca imprime ni loguea el email.
export type RunUserStatusOptions = {
  env: Env;
  argv: readonly string[];
  createPool: (config: AuthConfig) => Db;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  now?: () => Date;
};

const USAGE = 'usage: user-status <suspend|reactivate> <email>\n';

// Devuelve el código de salida; nunca lee `process.env` ni `process.argv`.
export const runUserStatus = async (options: RunUserStatusOptions): Promise<number> => {
  const { env, argv, stdout, stderr } = options;
  const [action, email, ...rest] = argv;
  if ((action !== 'suspend' && action !== 'reactivate') || !email || rest.length > 0) {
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
    const found = await pool.query<{ user_id: string }>('SELECT user_id FROM user_emails WHERE email_normalized = $1', [
      normalizeEmail(email),
    ]);
    const userId = found.rows[0]?.user_id;
    if (!userId) {
      stderr.write('user not found\n');
      return 1;
    }
    const params = { userId, now: (options.now ?? (() => new Date()))(), requestId: generateRequestId() };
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
  process.exitCode = await runUserStatus({
    env: process.env,
    argv: process.argv.slice(2),
    createPool,
    stdout: process.stdout,
    stderr: process.stderr,
  });
}
