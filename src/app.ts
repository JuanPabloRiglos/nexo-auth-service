import Fastify from 'fastify';

import {
  buildLoggerOptions,
  RedactingLogController,
  type LogStream,
} from './observability/logger.ts';
import { createLifecycle, registerHealthRoutes, type Lifecycle } from './observability/health.ts';
import type { AuthConfig } from './shared/config.ts';
import { createPool, describeDbError, type Db } from './shared/db.ts';
import { generateRequestId } from './shared/request-id.ts';

const BODY_LIMIT_BYTES = 32768;

export type AppDeps = {
  logStream?: LogStream;
  // Inyectable para tests; por defecto un Pool nuevo creado desde la config.
  db?: Db;
};

declare module 'fastify' {
  interface FastifyInstance {
    lifecycle: Lifecycle;
    db: Db;
  }
}

// Recibe la config ya validada por `loadConfig` y no la re-valida.
export const buildApp = (config: AuthConfig, deps: AppDeps = {}) => {
  const app = Fastify({
    logger: buildLoggerOptions(config, deps.logStream),
    logController: new RedactingLogController(),
    // El requestId lo genera siempre el servicio; nunca se toma del header del cliente.
    genReqId: generateRequestId,
    requestIdHeader: false,
    bodyLimit: BODY_LIMIT_BYTES,
  });

  // `connect` no corre al crear el Pool (es lazy): con la DB caída el proceso arranca y
  // readyz da 503 (D1). Sin este handler, un error de un cliente idle tumbaría el proceso.
  const db = deps.db ?? createPool(config);
  db.on('error', (err) => app.log.warn({ dbError: describeDbError(err) }, 'idle pg client error'));
  app.decorate('db', db);
  app.addHook('onClose', async () => {
    await db.end();
  });

  // Todas las respuestas devuelven el id de correlación.
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  const lifecycle = createLifecycle();
  app.decorate('lifecycle', lifecycle);
  registerHealthRoutes(app, lifecycle, db);

  return app;
};
