import type { FastifyInstance } from 'fastify';

import type { Lifecycle } from './health.ts';
import { describeError } from './logger.ts';

export type ShutdownOptions = {
  app: FastifyInstance;
  lifecycle: Lifecycle;
  // Inyectable para los tests; en producción, `process.exit`.
  exit?: (code: number) => void;
};

// Apagado ordenado, para SIGTERM y SIGINT. Idempotente: una segunda señal recibe la misma
// promesa y no vuelve a cerrar ni a salir. `app.close()` dispara `onClose` -> `pool.end()`.
export const createShutdown = ({
  app,
  lifecycle,
  exit = (code) => process.exit(code),
}: ShutdownOptions): (() => Promise<void>) => {
  let running: Promise<void> | undefined;

  const run = async (): Promise<void> => {
    // Readiness cae primero: el orquestador deja de mandar tráfico nuevo.
    lifecycle.state = 'shutting_down';
    try {
      await app.close();
    } catch (err) {
      app.log.error({ shutdownError: describeError(err) }, 'shutdown failed');
      exit(1);
      return;
    }
    exit(0);
  };

  return () => (running ??= run());
};
