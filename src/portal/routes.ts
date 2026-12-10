
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';

import { authorizeClient, findApplicationSignupInfo } from '../access/authorize-client.ts';
import { accessDenialReason } from '../access/denial-reason.ts';
import { parseHomeUrl } from '../access/home-url.ts';
import { ensureOpenAccess } from '../access/open-access.ts';
import { recordAuditEvent } from '../audit/audit-events.ts';
import type { Authenticator } from '../identity/authenticate.ts';
import type { PiiHasher } from '../identity/pii-hash.ts';
import { HashCapacityError } from '../identity/hash-limiter.ts';
import type { Oidc } from '../oidc/index.ts';
import { auditIp } from '../security/client-ip.ts';
import { consume } from '../security/throttle.ts';
import { ssoSessionExpired } from '../sessions/sso-sessions.ts';
import type { Db } from '../shared/db.ts';

// Envelope de errores de mvp-contracts.md. Nunca incluye valores del request.
type ErrorType =
  | 'validation_error'
  | 'authentication_error'
  | 'authorization_error'
  | 'internal_error'
  | 'rate_limit'
  | 'conflict';

// D6: el 429 es siempre el mismo (IP, email, cuenta existente o no, cola de hashes llena y freno
// grueso). `Retry-After` en segundos enteros >= 1: es lo que consume el Portal.
export const sendRateLimited = (request: FastifyRequest, reply: FastifyReply, retryAfterS: number): FastifyReply =>
  reply
    .code(429)
    .header('retry-after', String(Math.max(1, Math.ceil(retryAfterS))))
    .header('cache-control', 'no-store')
    .send({ error: { type: 'rate_limit', code: 'RATE_LIMITED', message: 'Too many attempts', requestId: request.id } });

export const sendError = (
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  type: ErrorType | 'not_found',
  code: string,
  message: string,
  details?: readonly { field: string; code: string; attemptsLeft?: number }[],
): FastifyReply =>
  reply
    .code(status)
    .header('cache-control', 'no-store')
    .send({ error: { type, code, message, requestId: request.id, ...(details ? { details } : {}) } });

// Origin estricto antes de leer el body en las mutaciones del Portal.
export const requirePortalOrigin = (issuerOrigin: string) =>
  async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers.origin !== issuerOrigin) {
      return sendError(request, reply, 403, 'authorization_error', 'ACCESS_DENIED', 'Access denied');
    }
    return undefined;
  };

export type PortalDeps = {
  db: Db;
  oidc: Oidc;
  authenticate: Authenticator;
  issuerOrigin: string;
  // AUT-20 D1: con `library` las rutas de logout del Portal dan siempre 404.
  logoutUi: 'library' | 'portal';
  login: { emailLimit: number; ipLimit: number; windowS: number };
  // AUT-32: digests con clave de email e IP para los frenos y la auditoría.
  pii: PiiHasher;
};

// Espera sugerida cuando la cola de hashes está llena (D7).
export const HASH_QUEUE_RETRY_AFTER_S = 5;

// AUT-20 D4: el pedido de logout pendiente vence a los 300 s.
const LOGOUT_REQUEST_TTL_S = 300;

const InteractionParams = Type.Object({ interactionId: Type.String({ minLength: 1, maxLength: 128 }) });

// FR-04: email <= 254, password 1-128 code points (ajv cuenta code points).
const SessionBody = Type.Object(
  {
    interactionId: Type.String({ minLength: 1, maxLength: 128 }),
    email: Type.String({ minLength: 1, maxLength: 254 }),
    password: Type.String({ minLength: 1, maxLength: 128 }),
  },
  { additionalProperties: false },
);

export const registerPortalRoutes = (app: FastifyInstance, deps: PortalDeps): void => {
  const { db, oidc, authenticate, issuerOrigin, login, logoutUi, pii } = deps;

  // T13: la interacción se resuelve por la cookie `_interaction` (path /v1/portal) y el uid
  // tiene que coincidir; todo lo demás es el mismo 404 genérico.
  app.get('/v1/portal/interactions/:interactionId', { schema: { params: InteractionParams } }, async (request, reply) => {
    const { interactionId } = request.params as { interactionId: string };
    const interaction = await oidc.getInteraction(request.raw, reply.raw);
    if (!interaction || interaction.uid !== interactionId) {
      return sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found');
    }
    const appInfo = await findApplicationSignupInfo(db, interaction.clientId);
    if (appInfo === undefined) return sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found');
    const mode = interaction.prompt === 'create' ? 'signup' : 'login';
    // AUT-19 D6: booleano; solo si la interacción nació con una sesión con cuenta y esa sesión venció por tiempo.
    const sessionExpired =
      interaction.sessionUid !== undefined && interaction.sessionAccountId !== undefined
        ? await ssoSessionExpired(db, { uid: interaction.sessionUid, userId: interaction.sessionAccountId, now: new Date() })
        : false;
    return reply.header('cache-control', 'no-store').send({
      data: {
        interactionId: interaction.uid,
        clientName: appInfo.name,
        mode,
        signupAllowed: appInfo.selfSignup,
        // AUT-7 D3: la columna se revalida; nunca se arma con datos del request.
        homeUrl: parseHomeUrl(appInfo.homeUrl),
        sessionExpired,
        // AUT-22 D6: la app está en pausa (el Portal muestra L2).
        appPaused: appInfo.appPaused,
      },
    });
  });

  // AUT-19: "Entrar con otra cuenta". Orden (D1): leer interacción y params, armar la continuation, y recién
  // después cerrar la sesión central (que invalida la interacción) y destruir la interacción.
  app.post(
    '/v1/portal/interactions/:interactionId/switch-account',
    { schema: { params: InteractionParams, body: Type.Object({}) }, onRequest: requirePortalOrigin(issuerOrigin) },
    async (request, reply) => {
      const { interactionId } = request.params as { interactionId: string };
      const interaction = await oidc.getInteraction(request.raw, reply.raw);
      if (!interaction || interaction.uid !== interactionId) {
        return sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found');
      }
      // Solo con los params guardados en la interacción: nada del body, Referer, Origin ni query.
      const continuation = await oidc.restartAuthorization(request.raw, reply.raw);
      if (continuation === undefined) return sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found');
      // Solo si la interacción nació con sesión, y solo esa: una Session distinta en la cookie no se toca.
      // `false` (otro cierre ya la destruyó) no frena: la persona igual quiere cambiar de cuenta.
      if (interaction.sessionUid !== undefined) {
        await oidc.endCentralSession(request.raw, reply.raw, 'switch_account', interaction.sessionUid);
      }
      await oidc.destroyInteraction(interaction.uid);
      return reply.header('cache-control', 'no-store').send({ data: { continuation } });
    },
  );

  app.post(
    '/v1/portal/sessions',
    {
      schema: { body: SessionBody },
      onRequest: requirePortalOrigin(issuerOrigin),
      // D3/D5: IP primero y después email, ANTES de cualquier hash y de buscar la interacción
      // (un intento que luego da 404 también gastó sus tokens). Si la IP rechaza no se toca el
      // email. Un error de la base propaga a 500: falla cerrado.
      preHandler: async (request, reply) => {
        const body = request.body as { email: string };
        const now = new Date();
        const ip = await consume(
          db,
          'login_ip',
          pii.ip(request.ip),
          login.ipLimit,
          login.windowS,
          now,
        );
        if (!ip.allowed) {
          request.log.warn({ scope: 'login_ip' }, 'login.throttled');
          return sendRateLimited(request, reply, ip.retryAfterS);
        }
        const email = await consume(db, 'login_email', pii.email(body.email), login.emailLimit, login.windowS, now);
        if (!email.allowed) {
          request.log.warn({ scope: 'login_email' }, 'login.throttled');
          return sendRateLimited(request, reply, email.retryAfterS);
        }
        return undefined;
      },
    },
    async (request, reply) => {
      const body = request.body as { interactionId: string; email: string; password: string };
      const interaction = await oidc.getInteraction(request.raw, reply.raw);
      if (!interaction || interaction.uid !== body.interactionId) {
        return sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found');
      }

      const audit = {
        requestId: request.id,
        ip: auditIp(request.ip),
        emailHash: pii.auditEmail(body.email),
        clientId: interaction.clientId,
      };

      // Credencial inválida, email inexistente, user suspendido y sin credencial: mismo código,
      // mismo mensaje. Cola de hashes llena: el mismo 429 (sin auditar; ya gastó sus tokens).
      let result;
      try {
        result = await authenticate(body.email, body.password);
      } catch (err) {
        if (err instanceof HashCapacityError) {
          request.log.warn({ scope: 'hash_queue' }, 'login.throttled');
          return sendRateLimited(request, reply, HASH_QUEUE_RETRY_AFTER_S);
        }
        throw err;
      }
      if (!result.ok) {
        await recordAuditEvent(db, {
          action: 'auth.login.failed',
          actorUserId: result.userId ?? null,
          tenantId: null,
          requestId: audit.requestId,
          ip: audit.ip,
          metadata: { emailHash: audit.emailHash, clientId: audit.clientId, reason: result.reason },
        });
        return sendError(request, reply, 401, 'authentication_error', 'INVALID_CREDENTIALS', 'Invalid credentials');
      }

      // AUT-21 D2: credenciales correctas y ANTES de decidir el acceso; en una app abierta suma Membership y acceso.
      await ensureOpenAccess(db, result.userId, interaction.clientId, {
        requestId: audit.requestId, ip: audit.ip, via: 'password',
      });
      // Sin auditoría no hay login: si el insert falla es 500 y la interacción queda sin resultado.
      const access = await authorizeClient(db, result.userId, interaction.clientId);
      await recordAuditEvent(db, {
        action: 'auth.login.succeeded',
        actorUserId: result.userId,
        tenantId: access?.tenantId ?? null,
        requestId: audit.requestId,
        ip: audit.ip,
        metadata: { emailHash: audit.emailHash, clientId: audit.clientId, access: access ? 'granted' : 'denied' },
      });
      // AUT-7 D1: sin acceso se avisa al Portal y NO se resuelve la interacción: ni denyInteraction,
      // ni finishLogin, ni sesión central nueva. La interacción vence sola (ttl.Interaction).
      // AUT-22 D5 (AUTH-012 d16): el motivo sale solo acá, después de autenticar; sin motivo, el body es el de siempre.
      if (!access) {
        const reason = await accessDenialReason(db, result.userId, interaction.clientId);
        return reply.header('cache-control', 'no-store').send({ data: reason === null ? { access: 'denied' } : { access: 'denied', reason } });
      }
      const continuation = await oidc.finishLogin(request.raw, reply.raw, result.userId);
      return reply.header('cache-control', 'no-store').send({ data: { access: 'granted', continuation } });
    },
  );

  // AUT-20: logout central. El pedido lo deja `logoutSource` (en `OIDC_LOGOUT_UI=portal`); acá solo se confirma.
  const pendingLogout = async (request: FastifyRequest, reply: FastifyReply) => {
    if (logoutUi !== 'portal') return undefined;
    const pending = await oidc.getLogoutRequest(request.raw, reply.raw);
    if (!pending || pending.requestedAt === null) return undefined;
    if (Math.floor(Date.now() / 1000) - pending.requestedAt > LOGOUT_REQUEST_TTL_S) return undefined;
    return pending;
  };

  app.get('/v1/portal/logout', async (request, reply) => {
    const pending = await pendingLogout(request, reply);
    if (!pending) return sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found');
    const appInfo = pending.clientId === null ? undefined : await findApplicationSignupInfo(db, pending.clientId);
    return reply.header('cache-control', 'no-store').send({
      data: {
        clientName: appInfo?.name ?? null,
        homeUrl: appInfo ? parseHomeUrl(appInfo.homeUrl) : null,
        confirm: !pending.hinted,
      },
    });
  });

  app.post(
    '/v1/portal/logout',
    { schema: { body: Type.Object({}, { additionalProperties: false }) }, onRequest: requirePortalOrigin(issuerOrigin) },
    async (request, reply) => {
      const pending = await pendingLogout(request, reply);
      if (!pending || !(await oidc.endCentralSession(request.raw, reply.raw, 'rp_logout'))) {
        return sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found');
      }
      // D9: la URI registrada (la validó la librería) más `state`; nada del body ni de headers.
      let redirectTo = '/sesion-cerrada';
      if (pending.postLogoutRedirectUri !== null) {
        const url = new URL(pending.postLogoutRedirectUri);
        if (pending.state !== null) url.searchParams.set('state', pending.state);
        redirectTo = url.toString();
      }
      return reply.header('cache-control', 'no-store').send({ data: { redirectTo } });
    },
  );
};
