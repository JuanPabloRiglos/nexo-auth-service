import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';

import { strictValidatorCompiler } from '../account/strict-validator.ts';
import { HashCapacityError } from '../identity/hash-limiter.ts';
import { HASH_QUEUE_RETRY_AFTER_S, requirePortalOrigin, sendError, sendRateLimited } from '../portal/routes.ts';
import { auditIp, ipKey } from '../security/client-ip.ts';
import { consume } from '../security/throttle.ts';
import type { AuthConfig } from '../shared/config.ts';
import type { Db } from '../shared/db.ts';
import { signupEmail } from '../signup/policy.ts';
import { RecoveryError } from './errors.ts';
import { RECOVERY_RESPONSE_FLOOR_MS, type RecoveryContext, type RecoveryService } from './service.ts';
import { TOKEN_PATTERN, TOKEN_TTL_S } from './tokens.ts';

type RouteDeps = { db: Db; config: AuthConfig; service: RecoveryService };

// Body estricto como la consola (AUT-24): sin coerción de tipos ni descarte silencioso de campos extra.
const RequestBody = Type.Object({ email: Type.String({ maxLength: 320 }) }, { additionalProperties: false });
const CheckBody = Type.Object({ token: Type.String({ pattern: TOKEN_PATTERN }) }, { additionalProperties: false });
const CompleteBody = Type.Object(
  { token: Type.String({ pattern: TOKEN_PATTERN }), newPassword: Type.String({ maxLength: 1024 }) },
  { additionalProperties: false },
);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const registerRecoveryRoutes = (app: FastifyInstance, { db, config, service }: RouteDeps): void => {
  const onRequest = requirePortalOrigin(new URL(config.oidc.issuer).origin);
  const ipDigest = (request: FastifyRequest) => createHash('sha256').update(ipKey(request.ip)).digest();
  const context = (request: FastifyRequest): RecoveryContext => ({
    requestId: request.id, ip: auditIp(request.ip), log: request.log,
  });

  const domainError = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
    if (error instanceof HashCapacityError) return sendRateLimited(request, reply, HASH_QUEUE_RETRY_AFTER_S);
    if (error instanceof RecoveryError) {
      if (error.code === 'VALIDATION_FAILED') {
        return sendError(request, reply, 400, 'validation_error', 'VALIDATION_FAILED', 'Invalid request', error.details);
      }
      return sendError(request, reply, 400, 'validation_error', 'RECOVERY_TOKEN_INVALID', 'Invalid recovery link');
    }
    throw error;
  };

  const limitVerify = (request: FastifyRequest) =>
    consume(db, 'recovery_verify_ip', ipDigest(request), config.recovery.verifyIpLimit, config.recovery.verifyWindowS);

  // D3: IP (siempre, exista o no la cuenta) -> forma del email (400) -> el resto en el servicio. Toda 202 sale no antes
  // del piso, desde que empezó el handler.
  app.post<{ Body: { email: string } }>(
    '/v1/portal/password-recovery-requests', { onRequest, schema: { body: RequestBody }, validatorCompiler: strictValidatorCompiler },
    async (request, reply) => {
      const startedAt = performance.now();
      try {
        const ip = await consume(db, 'recovery_ip', ipDigest(request), config.recovery.ipLimit, config.recovery.windowS);
        if (!ip.allowed) return sendRateLimited(request, reply, ip.retryAfterS);
        const email = signupEmail(request.body.email);
        if (!email) throw new RecoveryError('VALIDATION_FAILED', [{ field: 'email', code: 'EMAIL_INVALID' }]);
        await service.requestRecovery(context(request), email);
        // Bucle y no un solo sleep: un timer puede despertar un poco antes de tiempo.
        for (let wait = RECOVERY_RESPONSE_FLOOR_MS - (performance.now() - startedAt); wait > 0;
          wait = RECOVERY_RESPONSE_FLOOR_MS - (performance.now() - startedAt)) {
          await sleep(Math.ceil(wait));
        }
        return reply.code(202).header('cache-control', 'no-store').send({ data: { expiresInS: TOKEN_TTL_S } });
      } catch (error) {
        return domainError(request, reply, error);
      }
    },
  );

  app.post<{ Body: { token: string } }>(
    '/v1/portal/password-recoveries/check', { onRequest, schema: { body: CheckBody }, validatorCompiler: strictValidatorCompiler },
    async (request, reply) => {
      try {
        const ip = await limitVerify(request);
        if (!ip.allowed) return sendRateLimited(request, reply, ip.retryAfterS);
        await service.checkToken(context(request), request.body.token);
        return reply.header('cache-control', 'no-store').send({ data: { valid: true } });
      } catch (error) {
        return domainError(request, reply, error);
      }
    },
  );

  app.post<{ Body: { token: string; newPassword: string } }>(
    '/v1/portal/password-recoveries', { onRequest, schema: { body: CompleteBody }, validatorCompiler: strictValidatorCompiler },
    async (request, reply) => {
      try {
        const ip = await limitVerify(request);
        if (!ip.allowed) return sendRateLimited(request, reply, ip.retryAfterS);
        await service.completeRecovery(context(request), request.body.token, request.body.newPassword);
        return reply.code(204).header('cache-control', 'no-store').send();
      } catch (error) {
        return domainError(request, reply, error);
      }
    },
  );
};
