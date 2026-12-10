import { configureAuditMirror, jsonLineAuditLogger } from '../audit/audit-events.ts';
import { assignOwner, reactivateApp, suspendApp, type AppAdminResult } from '../account/app-admin.ts';
import { normalizeEmail } from '../identity/email.ts';
import { generateRequestId } from '../shared/request-id.ts';
import { loadConfig, type AuthConfig, type Env } from '../shared/config.ts';
import { createPool, describeDbError, type Db } from '../shared/db.ts';

// AUT-27 D1: `pnpm app:suspend|app:reactivate <clientId>` y `pnpm app:owner <clientId> <email>`. Nunca imprime ni loguea el email.
export type RunAppAdminOptions = {
  env: Env;
  argv: readonly string[];
  createPool: (config: AuthConfig) => Db;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  now?: () => Date;
};

const USAGE = 'usage: app-admin <suspend|reactivate> <clientId> | app-admin owner <clientId> <email>\n';

// Devuelve el código de salida; nunca lee `process.env` ni `process.argv`.
export const runAppAdmin = async (options: RunAppAdminOptions): Promise<number> => {
  const { env, argv, stdout, stderr } = options;
  const [action, clientId, email, ...rest] = argv;
  const isOwner = action === 'owner';
  const valid =
    (action === 'suspend' || action === 'reactivate' ? email === undefined : isOwner && !!email) &&
    !!clientId &&
    rest.length === 0;
  if (!valid || !clientId) {
    stderr.write(USAGE);
    return 2;
  }
  const config = loadConfig(env);
  if (!config.ok) {
    stderr.write(`app-admin refused: invalid config: ${config.errors.map((e) => `${e.path} ${e.reason}`).join('; ')}\n`);
    return 1;
  }
  const fail = (message: string): number => {
    stderr.write(`${message}\n`);
    return 1;
  };
  const pool = options.createPool(config.config);
  try {
    const base = { clientId, now: (options.now ?? (() => new Date()))(), requestId: generateRequestId() };
    if (isOwner) {
      const found = await pool.query<{ user_id: string }>('SELECT user_id FROM user_emails WHERE email_normalized = $1', [
        normalizeEmail(email as string),
      ]);
      const userId = found.rows[0]?.user_id;
      if (!userId) return fail('user not found');
      const result = await assignOwner(pool, { ...base, userId, accountClientId: config.config.accountClientId });
      switch (result.outcome) {
        case 'not_found':
          return fail('app not found');
        case 'user_not_found':
          return fail('user not found');
        case 'redirect_uris':
          return fail(`app has ${result.count} redirect uris`);
        case 'post_logout_uris':
          return fail(`app has ${result.count} post-logout uris`);
        case 'user_not_active':
          return fail('user is not active');
        case 'assigned':
          stdout.write(
            `owner set app ${clientId} user ${userId}` +
              (result.previousOwnerUserId ? ` (replaced owner ${result.previousOwnerUserId})` : '') +
              '\n',
          );
          return 0;
      }
    }
    const result: AppAdminResult = await (action === 'suspend' ? suspendApp(pool, base) : reactivateApp(pool, base));
    if (result.outcome === 'not_found') return fail('app not found');
    if (result.outcome === 'paused_by_owner') return fail('app is paused by its owner');
    stdout.write(
      result.outcome === 'unchanged'
        ? `unchanged app ${clientId} (already ${result.status})\n`
        : `${result.outcome} app ${clientId}\n`,
    );
    return 0;
  } catch (err) {
    stderr.write(`app-admin failed: ${JSON.stringify(describeDbError(err))}\n`);
    return 1;
  } finally {
    await pool.end();
  }
};

if (import.meta.main) {
  configureAuditMirror(jsonLineAuditLogger((line) => process.stderr.write(line)));
  process.exitCode = await runAppAdmin({
    env: process.env,
    argv: process.argv.slice(2),
    createPool,
    stdout: process.stdout,
    stderr: process.stderr,
  });
}
