import { createHash, randomBytes } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { Type } from 'typebox';

import type { Oidc } from '../oidc/index.ts';
import { requirePortalOrigin, sendError } from '../portal/routes.ts';
import type { Db } from '../shared/db.ts';
import { MAX_OWNED_APPS } from './limits.ts';
import { getProfile, listOwnedApps, listUsedApps } from './queries.ts';
import { createRequireAccount } from './session.ts';

export type AccountDeps = {
  db: Db;
  oidc: Oidc;
  issuer: string;
  accountClientId: string;
};

// AUT-23 D5/D6/D7: la sesión de la consola. Ninguna ruta toma un destino del request (ni `redirect`, ni `return_to`,
// ni `Referer`).
export const registerAccountRoutes = (app: FastifyInstance, deps: AccountDeps): void => {
  const { db, oidc, issuer, accountClientId } = deps;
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

  // Salir de la consola = cerrar la sesión central. Valida solo la sesión (sin `authorizeClient`).
  app.post(
    '/v1/portal/account/logout',
    {
      schema: { body: Type.Object({}, { additionalProperties: false }) },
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
