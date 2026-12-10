import { createHash, randomBytes } from 'node:crypto';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';

import type { Oidc } from '../oidc/index.ts';
import { requirePortalOrigin, sendError, sendRateLimited } from '../portal/routes.ts';
import { auditIp } from '../security/client-ip.ts';
import { consume } from '../security/throttle.ts';
import type { Db } from '../shared/db.ts';
import type { AuthConfig } from '../shared/config.ts';
import { createOwnedApp, deleteOwnedApp, getOwnedApp, rotateOwnedAppSecret, setOwnedAppPaused, updateOwnedApp } from './apps.ts';
import { MAX_OWNED_APPS } from './limits.ts';
import { listAppPeople, setPersonAccess } from './people.ts';
import { getProfile, listOwnedApps, listUsedApps } from './queries.ts';
import { createRequireAccount } from './session.ts';
import { strictValidatorCompiler } from './strict-validator.ts';
import { validateAppInput } from './validation.ts';

export type AccountDeps = {
  db: Db;
  oidc: Oidc;
  issuer: string;
  accountClientId: string;
  // AUT-24 D7: frenos de las mutaciones de la consola.
  limits: AuthConfig['account'];
};

// AUT-24 D1/D6: las rutas de la consola validan con `strictValidatorCompiler` (sin coerción ni `removeAdditional`), así que
// un tipo incorrecto o un campo extra es un 400 `VALIDATION_FAILED` sin `details` (con el ajv por defecto de Fastify se
// convertían o se descartaban). El schema NO lleva `required`: un campo ausente es un `REQUIRED` con detalle, no un 400
// genérico. `validateAppInput` repite el chequeo de extras como defensa en profundidad (AUT-25 usa `validateAppPatch`, que
// comparte `parseConsoleUrl`).
const createAppBody = Type.Object({
  name: Type.Optional(Type.String({ maxLength: 200 })),
  homeUrl: Type.Optional(Type.String({ maxLength: 4096 })),
  redirectUri: Type.Optional(Type.String({ maxLength: 4096 })),
  postLogoutRedirectUri: Type.Optional(Type.Union([Type.String({ maxLength: 4096 }), Type.Null()])),
  acceptsNewPeople: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
const clientIdParams = Type.Object({ clientId: Type.String({ pattern: '^[a-z0-9-]{3,64}$' }) });
// AUT-25: PATCH = subconjunto NO vacío de los 4 campos editables (`name` no se edita; un extra es 400). `homeUrl` y
// `redirectUri` no aceptan `null`; solo la post-logout (null = la homeUrl resultante). Sin `required`, como el alta.
const updateAppBody = Type.Object({
  homeUrl: Type.Optional(Type.String({ maxLength: 4096 })),
  redirectUri: Type.Optional(Type.String({ maxLength: 4096 })),
  postLogoutRedirectUri: Type.Optional(Type.Union([Type.String({ maxLength: 4096 }), Type.Null()])),
  acceptsNewPeople: Type.Optional(Type.Boolean()),
}, { additionalProperties: false, minProperties: 1 });
const emptyBody = Type.Object({}, { additionalProperties: false });
// Sin `Type.Optional`: sin `confirmName` (o sin body) es 400 de schema. La comparación con el nombre la hace la operación.
// AUT-26: personas de una app. `access` es obligatorio (sin él, 400 de schema); `q` de 1 a 100 caracteres.
const peopleParams = Type.Object({ clientId: clientIdParams.properties.clientId, userId: Type.String({ pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' }) });
const peopleQuery = Type.Object({
  filter: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('active'), Type.Literal('blocked')])),
  q: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
}, { additionalProperties: false });
const personAccessBody = Type.Object({ access: Type.Union([Type.Literal('active'), Type.Literal('blocked')]) }, { additionalProperties: false, required: ['access'] });
const deleteAppBody = Type.Object({ confirmName: Type.String({ maxLength: 200 }) }, { additionalProperties: false });

// AUT-23 D5/D6/D7: la sesión de la consola. Ninguna ruta toma un destino del request (ni `redirect`, ni `return_to`,
// ni `Referer`).
export const registerAccountRoutes = (app: FastifyInstance, deps: AccountDeps): void => {
  const { db, oidc, issuer, accountClientId, limits } = deps;
  const issuerUrl = new URL(issuer);
  const issuerOrigin = issuerUrl.origin;
  const { requireAccount, requireAccountSession } = createRequireAccount({ db, oidc, accountClientId });
  app.decorateRequest('account', null);

  // Entrar: 303 a `/oidc/auth` del client reservado. El `state` no se guarda ni se verifica: el callback no tiene
  // efectos y la sesión la deja la interacción en el mismo origen, no el callback. El `code_verifier` se descarta: la
  // librería exige PKCE, pero el code nunca se canjea.
  app.get('/v1/portal/account/login', async (request, reply) => {
    const crear = (request.query as Record<string, unknown>).crear === '1';
    const query = new URLSearchParams({
      client_id: accountClientId,
      response_type: 'code',
      scope: 'openid',
      redirect_uri: `${issuerOrigin}/v1/portal/account/callback`,
      state: randomBytes(16).toString('base64url'),
      code_challenge: createHash('sha256').update(randomBytes(32)).digest('base64url'),
      code_challenge_method: 'S256',
    });
    if (crear) query.set('prompt', 'create');
    return reply
      .code(303)
      .header('cache-control', 'no-store')
      .header('location', `${issuerUrl.pathname}/auth?${query.toString()}`)
      .send();
  });

  // Vuelta de la interacción: no lee ni canjea el `code` y no escribe nada.
  app.get('/v1/portal/account/callback', async (_request, reply) =>
    reply
      .code(303)
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .header('location', '/cuenta?entrada=1')
      .send(),
  );

  app.get('/v1/portal/account', { onRequest: requireAccount }, async (request, reply) => {
    const { userId } = request.account!;
    const [profile, ownedApps, usedApps] = await Promise.all([
      getProfile(db, userId),
      listOwnedApps(db, userId),
      listUsedApps(db, userId, accountClientId),
    ]);
    if (!profile) return sendError(request, reply, 401, 'authentication_error', 'UNAUTHENTICATED', 'Authentication required');
    return reply.header('cache-control', 'no-store').send({
      data: { user: profile, ownedApps, usedApps, limits: { maxOwnedApps: MAX_OWNED_APPS } },
    });
  });

  // AUT-24 D7: tercer `onRequest` de las mutaciones (después de Origin y sesión, antes del schema). Los dos frenos se
  // gastan siempre, aunque el body resulte inválido: no se puede sondear gratis. Por persona, no por IP.
  const throttleKey = (request: FastifyRequest) => createHash('sha256').update(`user:${request.account!.userId}`).digest();
  const consumeAppCreate = async (request: FastifyRequest, reply: FastifyReply) => {
    const key = throttleKey(request);
    const now = new Date();
    const write = await consume(db, 'account_write', key, limits.writeLimit, limits.writeWindowS, now);
    if (!write.allowed) return sendRateLimited(request, reply, write.retryAfterS);
    const create = await consume(db, 'app_create', key, limits.appCreateLimit, limits.appCreateWindowS, now);
    if (!create.allowed) return sendRateLimited(request, reply, create.retryAfterS);
    return undefined;
  };

  // AUT-25: tercer `onRequest` de las mutaciones sobre una app existente: solo `account_write` (el freno `app_create` es del alta).
  const consumeAccountWrite = async (request: FastifyRequest, reply: FastifyReply) => {
    const write = await consume(db, 'account_write', throttleKey(request), limits.writeLimit, limits.writeWindowS, new Date());
    return write.allowed ? undefined : sendRateLimited(request, reply, write.retryAfterS);
  };

  app.post(
    '/v1/portal/account/apps',
    { schema: { body: createAppBody }, validatorCompiler: strictValidatorCompiler, onRequest: [requirePortalOrigin(issuerOrigin), requireAccount, consumeAppCreate] },
    async (request, reply) => {
      const { userId } = request.account!;
      const input = validateAppInput(request.body);
      if (!input.ok) {
        return sendError(
          request, reply, 400, 'validation_error', 'VALIDATION_FAILED', 'Invalid request',
          input.details.length > 0 ? input.details : undefined,
        );
      }
      const result = await createOwnedApp(db, {
        userId, input: input.value, now: new Date(), requestId: request.id, ip: auditIp(request.ip),
      });
      if (!result.ok) {
        return result.reason === 'EMAIL_NOT_VERIFIED'
          ? sendError(request, reply, 403, 'authorization_error', 'EMAIL_NOT_VERIFIED', 'Email not verified')
          : sendError(request, reply, 409, 'conflict', 'APP_LIMIT_REACHED', 'App limit reached');
      }
      // El secreto sale solo acá: ningún log ni auditoría lo ve (Fastify no loguea bodies).
      return reply.code(201).header('cache-control', 'no-store').send({
        data: { app: { ...result.app, issuer }, clientSecret: result.secret },
      });
    },
  );

  app.get(
    '/v1/portal/account/apps/:clientId',
    { schema: { params: clientIdParams }, validatorCompiler: strictValidatorCompiler, onRequest: requireAccount },
    async (request, reply) => {
      const { clientId } = request.params as { clientId: string };
      const detail = await getOwnedApp(db, request.account!.userId, clientId);
      if (!detail) return sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found');
      return reply.header('cache-control', 'no-store').send({ data: { app: { ...detail, issuer } } });
    },
  );

  // AUT-25: administrar una app propia. Orden de errores: Origin -> sesión -> `account_write` -> schema (400) -> 404 -> 409
  // `APP_SUSPENDED` -> 400 `VALIDATION_FAILED` con `details` (lo valida la operación, con la app ya bloqueada).
  const manageOnRequest = [requirePortalOrigin(issuerOrigin), requireAccount, consumeAccountWrite];
  const manageFailure = (request: FastifyRequest, reply: FastifyReply, reason: 'NOT_FOUND' | 'APP_SUSPENDED') =>
    reason === 'NOT_FOUND'
      ? sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found')
      : sendError(request, reply, 409, 'conflict', 'APP_SUSPENDED', 'App suspended');
  const invalid = (request: FastifyRequest, reply: FastifyReply, details: { field: string; code: string }[]) =>
    sendError(request, reply, 400, 'validation_error', 'VALIDATION_FAILED', 'Invalid request', details);
  const actor = (request: FastifyRequest) => ({
    userId: request.account!.userId, clientId: (request.params as { clientId: string }).clientId,
    now: new Date(), requestId: request.id, ip: auditIp(request.ip),
  });

  app.patch(
    '/v1/portal/account/apps/:clientId',
    { schema: { params: clientIdParams, body: updateAppBody }, validatorCompiler: strictValidatorCompiler, onRequest: manageOnRequest },
    async (request, reply) => {
      const result = await updateOwnedApp(db, { ...actor(request), body: request.body });
      if (!result.ok) return result.reason === 'INVALID' ? invalid(request, reply, result.details) : manageFailure(request, reply, result.reason);
      return reply.header('cache-control', 'no-store').send({ data: { app: { ...result.app, issuer } } });
    },
  );

  app.post(
    '/v1/portal/account/apps/:clientId/secret',
    { schema: { params: clientIdParams, body: emptyBody }, validatorCompiler: strictValidatorCompiler, onRequest: manageOnRequest },
    async (request, reply) => {
      const result = await rotateOwnedAppSecret(db, actor(request));
      if (!result.ok) return manageFailure(request, reply, result.reason);
      // El secreto nuevo sale solo acá: ningún log ni auditoría lo ve.
      return reply.header('cache-control', 'no-store').send({ data: { clientSecret: result.secret } });
    },
  );

  for (const [path, paused] of [['pause', true], ['resume', false]] as const) {
    app.post(
      `/v1/portal/account/apps/:clientId/${path}`,
      { schema: { params: clientIdParams, body: emptyBody }, validatorCompiler: strictValidatorCompiler, onRequest: manageOnRequest },
      async (request, reply) => {
        const result = await setOwnedAppPaused(db, { ...actor(request), paused });
        if (!result.ok) return manageFailure(request, reply, result.reason);
        return reply.header('cache-control', 'no-store').send({ data: { app: { ...result.app, issuer } } });
      },
    );
  }

  app.delete(
    '/v1/portal/account/apps/:clientId',
    { schema: { params: clientIdParams, body: deleteAppBody }, validatorCompiler: strictValidatorCompiler, onRequest: manageOnRequest },
    async (request, reply) => {
      const { confirmName } = request.body as { confirmName: string };
      const result = await deleteOwnedApp(db, { ...actor(request), confirmName });
      if (!result.ok) return result.reason === 'INVALID' ? invalid(request, reply, result.details) : manageFailure(request, reply, result.reason);
      return reply.code(204).header('cache-control', 'no-store').send();
    },
  );

  // AUT-26: personas de una app. GET sin Origin ni freno. PATCH: Origin -> sesión -> `account_write` -> schema -> 404 -> 409.
  app.get(
    '/v1/portal/account/apps/:clientId/people',
    { schema: { params: clientIdParams, querystring: peopleQuery }, validatorCompiler: strictValidatorCompiler, onRequest: requireAccount },
    async (request, reply) => {
      const { clientId } = request.params as { clientId: string };
      const { filter, q } = request.query as { filter?: 'all' | 'active' | 'blocked'; q?: string };
      const result = await listAppPeople(db, request.account!.userId, clientId, { filter: filter ?? 'all', ...(q === undefined ? {} : { q }) });
      if (!result) return manageFailure(request, reply, 'NOT_FOUND');
      return reply.header('cache-control', 'no-store').send({ data: result });
    },
  );

  app.patch(
    '/v1/portal/account/apps/:clientId/people/:userId',
    { schema: { params: peopleParams, body: personAccessBody }, validatorCompiler: strictValidatorCompiler, onRequest: manageOnRequest },
    async (request, reply) => {
      const { userId: targetUserId } = request.params as { userId: string };
      const { access } = request.body as { access: 'active' | 'blocked' };
      const result = await setPersonAccess(db, { ...actor(request), targetUserId, access });
      if (!result.ok) {
        return result.reason === 'OWNER_NOT_BLOCKABLE'
          ? sendError(request, reply, 409, 'conflict', 'OWNER_NOT_BLOCKABLE', 'Owner cannot be blocked')
          : manageFailure(request, reply, result.reason);
      }
      return reply.header('cache-control', 'no-store').send({ data: { person: result.person } });
    },
  );

  // Salir de la consola = cerrar la sesión central. Valida solo la sesión (sin `authorizeClient`).
  app.post(
    '/v1/portal/account/logout',
    {
      schema: { body: Type.Object({}, { additionalProperties: false }) },
      validatorCompiler: strictValidatorCompiler,
      onRequest: [requirePortalOrigin(issuerOrigin), requireAccountSession],
    },
    async (request, reply) => {
      const { sessionUid } = request.account!;
      if (!(await oidc.endCentralSession(request.raw, reply.raw, 'account_logout', sessionUid))) {
        return sendError(request, reply, 401, 'authentication_error', 'UNAUTHENTICATED', 'Authentication required');
      }
      return reply.header('cache-control', 'no-store').send({ data: { redirectTo: '/sesion-cerrada' } });
    },
  );
};
