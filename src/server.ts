import type { EventEmitter } from 'node:events';

import { buildApp } from './app.ts';
import { describeError } from './observability/logger.ts';
import { createShutdown } from './observability/shutdown.ts';
import { loadConfig } from './shared/config.ts';

// Único entrypoint del proceso (`pnpm start` = `node src/server.ts`).

export const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

// `on` y no `once`: el apagado es idempotente, así que una segunda señal recibe la misma
// promesa. Con `once`, la segunda señal mataría el proceso en medio de `app.close()`.
export const registerShutdownSignals = (
  target: EventEmitter = process,
  shutdown: () => Promise<void>,
): void => {
  for (const signal of SHUTDOWN_SIGNALS) {
    target.on(signal, () => void shutdown());
  }
};

const main = async (): Promise<void> => {
  const result = loadConfig(process.env);
  if (!result.ok) {
    // Sin logger todavía (el nivel sale de la config). Path y motivo, nunca el valor.
    // `exitCode` y no `process.exit()`: deja que stderr se vacíe.
    const lines = result.errors.map((error) => `  ${error.path}: ${error.reason}\n`).join('');
    process.stderr.write(`invalid config, the service will not start:\n${lines}`);
    process.exitCode = 1;
    return;
  }

  const { config } = result;
  const app = buildApp(config);
  try {
    // `app.listen()` y no `app.server.listen()`: solo así corre `onListen` y readiness pasa
    // a `ready`.
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    app.log.error({ listenError: describeError(err) }, 'listen failed');
    process.exitCode = 1;
    await app.close().catch(() => undefined);
    return;
  }

  registerShutdownSignals(process, createShutdown({ app, lifecycle: app.lifecycle }));
};

// Solo cuando se ejecuta como entrypoint.
if (import.meta.main) await main();
