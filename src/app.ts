import { readdirSync } from 'node:fs';

import Fastify from 'fastify';
import middie from '@fastify/middie';

import { registerAccountRoutes } from './account/routes.ts';
import { configureAuditMirror } from './audit/audit-events.ts';
import { createAuthenticator } from './identity/authenticate.ts';
import { createHashLimiter } from './identity/hash-limiter.ts';
import { createPiiHasher } from './identity/pii-hash.ts';
import { createGuardedMailer } from './mail/guarded-mailer.ts';
import type { Mailer } from './mail/mailer.ts';
import { createSmtpMailer } from './mail/smtp-mailer.ts';
import { createCleanupScheduler } from './ops/cleanup-scheduler.ts';
import { ipKey } from './security/client-ip.ts';
import { createFloodLimiter } from './security/flood-limit.ts';
import { createProxyGuard } from './security/proxy-guard.ts';
import { createOidc, type OidcTestHooks } from './oidc/index.ts';
import {
  buildLoggerOptions,
  describeRequestError,
  RedactingLogController,
  type LogStream,
} from './observability/logger.ts';
import { createLifecycle, registerHealthRoutes, type Lifecycle } from './observability/health.ts';
import { registerPortalRoutes, sendError, sendRateLimited } from './portal/routes.ts';
import type { AuthConfig } from './shared/config.ts';
import { registerRecoveryRoutes } from './recovery/routes.ts';
import { createRecoveryService } from './recovery/service.ts';
import { registerSignupRoutes } from './signup/routes.ts';
import { createSignupService } from './signup/service.ts';
import { createPool, describeDbError, type Db } from './shared/db.ts';
import { generateRequestId } from './shared/request-id.ts';

const BODY_LIMIT_BYTES = 32768;

// AUT-30 D4: las migraciones que trae este código (nombres de `migrations/*.sql` sin extensión, como las guarda
// node-pg-migrate). `/readyz` da 503 hasta que todas estén aplicadas; el servicio nunca migra.
const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);
export const listMigrationNames = (): string[] =>
  readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .map((file) => file.slice(0, -'.sql'.length))
    .sort();

export type AppDeps = {
  logStream?: LogStream;
  // Inyectable para tests; por defecto un Pool nuevo creado desde la config.
  db?: Db;
  // Inyectable para tests; por defecto el adaptador SMTP con la config.
  mailer?: Mailer;
  // Solo tests: hooks del adapter/provider (Q6, Q9) y placeholder del secreto de los clients.
  oidc?: { hooks?: OidcTestHooks; clientSecretPlaceholder?: string };
  // Solo tests: retardo de la primera corrida de la limpieza (default 60 s) y tamaño del lote (default 1000).
  cleanup?: { firstRunDelayMs: number; batchSize?: number };
};

declare module 'fastify' {
  interface FastifyInstance {
    lifecycle: Lifecycle;
    db: Db;
    mailer: Mailer;
    // AUT-29: espera los envíos de mail diferidos de la recuperación (los tests lo usan antes de limpiar).
    drainRecoveryMail: () => Promise<void>;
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
    // AUTH-013 d1/d2: la misma regla que usa el guard; `request.ip` es la dirección más a la derecha de
    // X-Forwarded-For que no es un proxy confiable.
    trustProxy: (address: string) => config.trustedProxies(address),
  });

  // `connect` no corre al crear el Pool (es lazy): con la DB caída el proceso arranca y
  // readyz da 503 (D1). Sin este handler, un error de un cliente idle tumbaría el proceso.
  const db = deps.db ?? createPool(config);
  db.on('error', (err) => app.log.warn({ dbError: describeDbError(err) }, 'idle pg client error'));
  app.decorate('db', db);
  // La limpieza en proceso (AUT-32) se cancela antes de cerrar el Pool.
  let stopCleanup: (() => Promise<void>) | undefined;
  app.addHook('onClose', async () => {
    await stopCleanup?.();
    await db.end();
  });

  // T11: los `onRequest` globales van ANTES de registrar middie (corren en orden de registro).
  // AUTH-013 d4: el guard de proxy va primero: borra los encabezados de peers no confiables y, expuesto, valida.
  app.addHook(
    'onRequest',
    createProxyGuard({
      isTrusted: config.trustedProxies,
      exposure: config.exposure,
      issuerHost: new URL(config.oidc.issuer).host.toLowerCase(),
    }),
  );
  app.addHook('onRequest', async (request, reply) => {
    // Los logs del provider (Q13c) y las respuestas de /oidc/* llevan el request ID.
    (request.raw as { reqId?: string }).reqId = request.id;
    // AUT-16 (revisión): la IP que vale para auditar dentro de oidc-provider es la de Fastify (confía solo en
    // TRUSTED_PROXIES). `ctx.ip` de Koa, con `provider.proxy = true`, toma el primer X-Forwarded-For, que pone el cliente.
    (request.raw as { clientIp?: string }).clientIp = request.ip;
    reply.raw.setHeader('x-request-id', request.id);
  });
  // D5 de AUT-8: freno grueso por IP en todas las rutas salvo /livez y /readyz (incluye /oidc/*).
  const floodLimit = createFloodLimiter(config.requestLimitPerMin);
  app.addHook('onRequest', async (request, reply) => {
    const path = request.raw.url?.split('?', 1)[0] ?? '';
    if (path === '/livez' || path === '/readyz') return undefined;
    const decision = floodLimit(ipKey(request.ip));
    if (decision.allowed) return undefined;
    request.log.warn({ scope: 'flood' }, 'login.throttled');
    return sendRateLimited(request, reply, decision.retryAfterS);
  });
  app.addHook('onRequest', async (request, reply) => {
    // Body con Content-Length > 32 KiB hacia /oidc/*: 413 sin leerlo. Un body chunked lo corta
    // la librería (56 KiB) y el proxy (32 KiB, AUT-4).
    const path = request.raw.url?.split('?', 1)[0] ?? '';
    if (path === '/oidc' || path.startsWith('/oidc/')) {
      const length = Number(request.headers['content-length'] ?? 0);
      if (length > BODY_LIMIT_BYTES) {
        return reply.code(413).send({
          error: {
            type: 'validation_error',
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Payload too large',
            requestId: request.id,
          },
        });
      }
    }
    return undefined;
  });

  // Todas las respuestas devuelven el id de correlación.
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  // Errores propios con el envelope de mvp-contracts.md; nunca el valor inválido ni el stack.
  app.setErrorHandler((err, request, reply) => {
    if ((err as { validation?: unknown }).validation) {
      return sendError(request, reply, 400, 'validation_error', 'VALIDATION_FAILED', 'Invalid request');
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 413) {
      return sendError(request, reply, 413, 'validation_error', 'PAYLOAD_TOO_LARGE', 'Payload too large');
    }
    if (status !== undefined && status >= 400 && status < 500) {
      return sendError(request, reply, status, 'validation_error', 'BAD_REQUEST', 'Bad request');
    }
    request.log.error({ err: describeRequestError(err) }, 'unhandled error');
    return sendError(request, reply, 500, 'internal_error', 'INTERNAL_ERROR', 'Internal error');
  });

  // AUT-31 D6: espejo de la auditoría en el log (registro externo para reconciliar después de un restore).
  configureAuditMirror(app.log);
  const lifecycle = createLifecycle();
  app.decorate('lifecycle', lifecycle);
  // AUT-30 D6: el guard envuelve a cualquier Mailer (el de SMTP o el inyectado): en `sandbox` no sale mail a personas reales.
  const mailer = createGuardedMailer(
    deps.mailer ??
      createSmtpMailer({
        url: config.mail.smtpUrl,
        from: config.mail.from,
        delivery: config.mail.delivery,
        timeoutMs: config.mail.timeoutMs,
      }),
    { delivery: config.mail.delivery, allowed: config.mail.allowedRecipients },
    app.log,
  );
  app.decorate('mailer', mailer);
  registerHealthRoutes(app, lifecycle, db, listMigrationNames());

  const oidc = createOidc({
    config,
    db,
    log: app.log,
    ...(deps.oidc?.hooks ? { hooks: deps.oidc.hooks } : {}),
    ...(deps.oidc?.clientSecretPlaceholder ? { clientSecretPlaceholder: deps.oidc.clientSecretPlaceholder } : {}),
  });
  const hashLimiter = createHashLimiter(config.hash);
  const pii = createPiiHasher(config.piiHashKey);
  const recoveryService = createRecoveryService({
    db, mailer, hashLimiter, pii, recovery: config.recovery, log: app.log, clock: () => new Date(),
    issuerOrigin: new URL(config.oidc.issuer).origin,
  });
  app.decorate('drainRecoveryMail', () => recoveryService.drain());
  // D4: `app.close()` espera los envíos de mail en curso; registrado después del hook de la base, corre antes (LIFO).
  app.addHook('onClose', async () => {
    await recoveryService.drain();
  });
  registerPortalRoutes(app, {
    db,
    oidc,
    authenticate: createAuthenticator(db, hashLimiter),
    issuerOrigin: new URL(config.oidc.issuer).origin,
    logoutUi: config.oidc.logoutUi,
    login: config.login,
    pii,
  });
  registerAccountRoutes(app, {
    db, oidc, issuer: config.oidc.issuer, accountClientId: config.accountClientId, limits: config.account,
  });
  registerSignupRoutes(app, {
    db, oidc, config, pii,
    service: createSignupService({ db, mailer, hashLimiter, pii, codeKey: config.signupCodeKey, clock: () => new Date() }),
  });

  // AUT-32 D5: limpieza de filas vencidas en proceso; arranca después del `listen`. `0` la apaga.
  if (config.cleanupIntervalS > 0) {
    const scheduler = createCleanupScheduler({
      db,
      log: app.log,
      intervalS: config.cleanupIntervalS,
      limits: {
        auditRetentionDays: config.auditRetentionDays,
        ...(deps.cleanup?.batchSize ? { batchSize: deps.cleanup.batchSize } : {}),
      },
      ...(deps.cleanup ? { firstRunDelayMs: deps.cleanup.firstRunDelayMs } : {}),
    });
    stopCleanup = scheduler.stop;
    app.addHook('onListen', async () => {
      scheduler.start();
    });
  }
  registerRecoveryRoutes(app, { db, config, pii, service: recoveryService });

  // `app.use` existe cuando middie terminó de cargar (registro diferido de Fastify).
  void app.register(middie).after(() => {
    app.use('/oidc', oidc.callback());
  });

  return app;
};
