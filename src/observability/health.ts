import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { QueryConfig } from 'pg';

import { describeDbError, type Db } from '../shared/db.ts';

// `starting` al construir la app, `ready` cuando `listen` terminó (hook `onListen`),
// `shutting_down` lo pone la función de apagado.
export type LifecycleState = 'starting' | 'ready' | 'shutting_down';
export type Lifecycle = { state: LifecycleState };

export const createLifecycle = (): Lifecycle => ({ state: 'starting' });

const OK = { data: { status: 'ok' } } as const;

// Tope de la consulta de readiness, independiente del `statement_timeout` del pool.
const READY_QUERY_TIMEOUT_MS = 1000;

// `query_timeout` lo soporta pg por query pero @types/pg no lo declara en QueryConfig.
const READY_QUERY: QueryConfig = { text: 'SELECT 1', ...{ query_timeout: READY_QUERY_TIMEOUT_MS } };

// AUT-30 D4: ¿están aplicadas todas las migraciones que trae este código? Migraciones de más en la base (código anterior
// tras un rollback) no frenan. Sin la tabla `pgmigrations`, la consulta falla y cuenta como esquema atrasado.
const SCHEMA_QUERY = (names: readonly string[]): QueryConfig => ({
  text: 'SELECT count(*)::int AS applied FROM pgmigrations WHERE name = ANY($1)',
  values: [names],
  ...{ query_timeout: READY_QUERY_TIMEOUT_MS },
});

// Mensaje fijo: el body no lleva host, usuario ni el error de `pg`.
const replyNotReady = (request: FastifyRequest, reply: FastifyReply) =>
  reply.code(503).send({
    error: {
      type: 'internal_error',
      code: 'SERVICE_UNAVAILABLE',
      message: 'El servicio no está listo para recibir tráfico.',
      requestId: request.id,
    },
  });

// En la raíz, fuera de `/v1`, sin credencial.
export const registerHealthRoutes = (
  app: FastifyInstance,
  lifecycle: Lifecycle,
  db: Db,
  expectedMigrations: readonly string[] = [],
): void => {
  // Solo pasa a `ready` desde `starting`: si el apagado ya empezó, no vuelve atrás.
  app.addHook('onListen', async () => {
    if (lifecycle.state === 'starting') lifecycle.state = 'ready';
  });

  // Liveness: 200 mientras el proceso responda; no toca la DB.
  app.get('/livez', async () => OK);

  // Readiness: lifecycle `ready`, `SELECT 1` dentro del timeout y el esquema al día (AUT-30 D4).
  app.get('/readyz', async (request, reply) => {
    if (lifecycle.state !== 'ready') return replyNotReady(request, reply);
    try {
      await db.query(READY_QUERY);
    } catch (err) {
      // El error de pg (host, usuario) va al log ya redactado, nunca al body.
      request.log.warn({ dbError: describeDbError(err) }, 'readiness check failed');
      return replyNotReady(request, reply);
    }
    if (expectedMigrations.length > 0) {
      let applied = -1;
      try {
        const result = await db.query<{ applied: number }>(SCHEMA_QUERY(expectedMigrations));
        applied = result.rows[0]?.applied ?? -1;
      } catch {
        // Tabla inexistente o consulta fallida: el esquema no está listo. Sin el error de pg ni nombres en el log.
      }
      if (applied < expectedMigrations.length) {
        request.log.warn('readiness: schema behind');
        return replyNotReady(request, reply);
      }
    }
    return OK;
  });
};
