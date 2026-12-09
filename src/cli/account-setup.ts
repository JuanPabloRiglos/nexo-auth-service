import { AccountClientConflictError, ensureAccountClient } from '../account/account-client.ts';
import { loadConfig, type AuthConfig, type Env } from '../shared/config.ts';
import { createPool, describeDbError, type Db } from '../shared/db.ts';

// AUT-23 D2: `pnpm account:setup` deja listo el client reservado de la consola. Imprime solo
// `account client <created|updated|unchanged>`: nunca el email, la config ni secretos (no existe un secreto que imprimir).
export type RunAccountSetupOptions = {
  env: Env;
  createPool: (config: AuthConfig) => Db;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
};

// Devuelve el código de salida; nunca lee `process.env`.
export const runAccountSetup = async (options: RunAccountSetupOptions): Promise<number> => {
  const { env, stdout, stderr } = options;
  const config = loadConfig(env);
  if (!config.ok) {
    stderr.write(`account:setup refused: invalid config: ${config.errors.map((e) => `${e.path} ${e.reason}`).join('; ')}\n`);
    return 1;
  }
  const pool = options.createPool(config.config);
  try {
    const result = await ensureAccountClient(pool, {
      clientId: config.config.accountClientId,
      issuerOrigin: new URL(config.config.oidc.issuer).origin,
    });
    stdout.write(`account client ${result}\n`);
    return 0;
  } catch (err) {
    if (err instanceof AccountClientConflictError) {
      stderr.write(`account:setup refused: ${err.message}
`);
      return 1;
    }
    stderr.write(`account:setup failed: ${JSON.stringify(describeDbError(err))}\n`);
    return 1;
  } finally {
    await pool.end();
  }
};

if (import.meta.main) {
  process.exitCode = await runAccountSetup({ env: process.env, createPool, stdout: process.stdout, stderr: process.stderr });
}
