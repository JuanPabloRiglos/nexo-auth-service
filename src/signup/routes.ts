import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';

import { emailDigest } from '../identity/email.ts';
import { HashCapacityError } from '../identity/hash-limiter.ts';
import type { Oidc } from '../oidc/index.ts';
import { HASH_QUEUE_RETRY_AFTER_S, requirePortalOrigin, sendError, sendRateLimited } from '../portal/routes.ts';
import { auditIp, ipKey } from '../security/client-ip.ts';
import { consume } from '../security/throttle.ts';
import type { AuthConfig } from '../shared/config.ts';
import type { Db } from '../shared/db.ts';
import { EXPIRY_S, RESEND_S } from './challenges.ts';
import { SignupError, SignupRateLimitError, type SignupErrorCode } from './errors.ts';
import type { SignupContext, SignupService } from './service.ts';

type RouteDeps = { db: Db; config: AuthConfig; oidc: Oidc; service: SignupService };

const errors = {
  VALIDATION_FAILED: [400, 'validation_error', 'Invalid request'],
  SIGNUP_CLOSED: [403, 'authorization_error', 'Signup closed'],
  CODE_INVALID: [400, 'validation_error', 'Invalid code'],
  CODE_EXPIRED: [400, 'validation_error', 'Code expired'],
  ACCOUNT_UNAVAILABLE: [403, 'authorization_error', 'Account unavailable'],
  ACCOUNT_EXISTS: [409, 'validation_error', 'Account exists'],
} as const satisfies Record<SignupErrorCode, readonly [number, 'authorization_error' | 'validation_error', string]>;

const domainError = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
  if (error instanceof HashCapacityError) return sendRateLimited(request, reply, HASH_QUEUE_RETRY_AFTER_S);
  if (error instanceof SignupRateLimitError) return sendRateLimited(request, reply, error.retryAfterS);
  if (error instanceof SignupError) {
    const [status, type, message] = errors[error.code];
    return sendError(request, reply, status, type, error.code, message, error.details);
  }
  throw error;
};

const InteractionId = Type.String({ minLength: 1, maxLength: 128 });
const EmailBody = Type.Object(
  { interactionId: InteractionId, email: Type.String({ maxLength: 320 }) }, { additionalProperties: false },
);
const VerifyBody = Type.Object(
  { interactionId: InteractionId, code: Type.String({ maxLength: 16 }) }, { additionalProperties: false },
);
const CompleteBody = Type.Object(
  { interactionId: InteractionId, name: Type.String({ maxLength: 400 }), password: Type.String({ maxLength: 1024 }) },
  { additionalProperties: false },
);
const VERIFY_EMAIL_WINDOW_S = 86_400;

export const registerSignupRoutes = (app: FastifyInstance, { db, config, oidc, service }: RouteDeps): void => {
  const onRequest = requirePortalOrigin(new URL(config.oidc.issuer).origin);
  const limitIp = (request: FastifyRequest, scope: 'signup_ip' | 'signup_verify_ip', limit: number) =>
    consume(db, scope, createHash('sha256').update(ipKey(request.ip)).digest(), limit, config.signup.windowS);

  const context = async (
    request: FastifyRequest, reply: FastifyReply, interactionId: string,
  ): Promise<SignupContext | undefined> => {
    const interaction = await oidc.getInteraction(request.raw, reply.raw);
    if (interaction?.uid !== interactionId) {
      sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found');
      return undefined;
    }
    return { ...interaction, requestId: request.id, ip: auditIp(request.ip) };
  };

  app.post<{ Body: { interactionId: string; email: string } }>(
    '/v1/portal/signups', { onRequest, schema: { body: EmailBody } },
    async (request, reply) => {
      try {
        const ip = await limitIp(request, 'signup_ip', config.signup.ipLimit);
        if (!ip.allowed) return sendRateLimited(request, reply, ip.retryAfterS);

        const ctx = await context(request, reply, request.body.interactionId);
        if (!ctx) return reply;
        const email = service.requestEmail(request.body.email);
        const limit = await consume(db, 'signup_email', emailDigest(email), config.signup.emailLimit, config.signup.windowS);
        if (!limit.allowed) return sendRateLimited(request, reply, limit.retryAfterS);

        const issued = await service.requestCode(ctx, email);
        if (issued.mailFailed) request.log.warn('signup.mail_failed');
        return reply.code(202).header('cache-control', 'no-store').send({
          data: { expiresInS: EXPIRY_S, resendAfterS: RESEND_S },
        });
      } catch (error) {
        return domainError(request, reply, error);
      }
    },
  );

  app.post<{ Body: { interactionId: string; code: string } }>(
    '/v1/portal/signups/verify', { onRequest, schema: { body: VerifyBody } },
    async (request, reply) => {
      try {
        const ip = await limitIp(request, 'signup_verify_ip', config.signup.verifyIpLimit);
        if (!ip.allowed) return sendRateLimited(request, reply, ip.retryAfterS);
        const ctx = await context(request, reply, request.body.interactionId);
        if (!ctx) return reply;
        const { code } = request.body;
        const candidate = await service.prepareVerification(ctx, code);
        if (candidate.challenge) {
          const limit = await consume(db, 'signup_verify_email', emailDigest(candidate.challenge.email_normalized),
            config.signup.verifyEmailLimit, VERIFY_EMAIL_WINDOW_S);
          if (!limit.allowed) return sendRateLimited(request, reply, limit.retryAfterS);
        }
        const result = await service.verify(ctx, candidate, code);
        void reply.header('cache-control', 'no-store');
        if (result.next === 'profile') return reply.send({ data: { next: result.next } });
        const continuation = result.account.access === 'granted'
          ? await oidc.finishLogin(request.raw, reply.raw, result.userId)
          : await oidc.denyInteraction(request.raw, reply.raw, 'access_denied');
        return reply.send({ data: { next: result.next, account: result.account, continuation } });
      } catch (error) {
        return domainError(request, reply, error);
      }
    },
  );

  app.post<{ Body: { interactionId: string; name: string; password: string } }>(
    '/v1/portal/signups/complete', { onRequest, schema: { body: CompleteBody } },
    async (request, reply) => {
      try {
        const ip = await limitIp(request, 'signup_verify_ip', config.signup.verifyIpLimit);
        if (!ip.allowed) return sendRateLimited(request, reply, ip.retryAfterS);
        const ctx = await context(request, reply, request.body.interactionId);
        if (!ctx) return reply;
        const userId = await service.complete(ctx, request.body.name, request.body.password);
        const continuation = await oidc.finishLogin(request.raw, reply.raw, userId);
        return reply.header('cache-control', 'no-store').send({ data: { continuation } });
      } catch (error) {
        return domainError(request, reply, error);
      }
    },
  );
};
