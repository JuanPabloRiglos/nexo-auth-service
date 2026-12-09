import type { FastifyReply, FastifyRequest } from 'fastify';

import { authorizeClient, type Queryable } from '../access/authorize-client.ts';
import type { Oidc } from '../oidc/index.ts';
import { sendError } from '../portal/routes.ts';
import { isSsoSessionValid } from '../sessions/sso-sessions.ts';
import type { Db } from '../shared/db.ts';

// AUT-23 D4: la persona y la sesión central que autentican un pedido de la consola.
export type AccountContext = Readonly<{ userId: string; sessionUid: string }>;

declare module 'fastify' {
  interface FastifyRequest {
    // `null` hasta que `requireAccount` lo completa. Lo decora `registerAccountRoutes`.
    account: AccountContext | null;
  }
}

export type RequireAccountDeps = { db: Db; oidc: Oidc; accountClientId: string };

// ¿La persona ya tuvo algo en la consola (Membership en el Tenant de `nexo-cuenta` o acceso a esa app, en cualquier
// estado)? Distingue "bloqueada en la consola" (403) de "nunca entró" (401: el login le suma el acceso por SSO).
// Supone que `nexo-cuenta` es la única Application de su Tenant (AUT-23, Riesgos).
const hasConsoleFootprint = async (db: Queryable, userId: string, clientId: string): Promise<boolean> => {
  const { rows } = await db.query(
    `SELECT 1
       FROM oauth_clients c
       JOIN applications a ON a.id = c.application_id
      WHERE c.client_id = $2
        AND (EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id = a.tenant_id AND m.user_id = $1)
          OR EXISTS (SELECT 1 FROM application_accesses aa JOIN memberships m ON m.id = aa.membership_id
                      WHERE aa.application_id = a.id AND m.user_id = $1))`,
    [userId, clientId],
  );
  return rows.length > 0;
};

const unauthenticated = (request: FastifyRequest, reply: FastifyReply) =>
  sendError(request, reply, 401, 'authentication_error', 'UNAUTHENTICATED', 'Authentication required');

// Hooks `onRequest` (NO `preHandler`): Fastify valida el body después de `onRequest`, así que un pedido sin sesión da
// 401 y no 400. En las mutaciones van segundos, después de `requirePortalOrigin`.
export const createRequireAccount = (deps: RequireAccountDeps) => {
  const { db, oidc, accountClientId } = deps;

  // Sesión central válida (idle, absoluta, security_version y user activo). Usar la consola cuenta como actividad.
  const validSession = async (request: FastifyRequest, reply: FastifyReply): Promise<AccountContext | undefined> => {
    const central = await oidc.getCentralAccount(request.raw, reply.raw);
    if (!central) return undefined;
    const valid = await isSsoSessionValid(db, { uid: central.sessionUid, userId: central.userId, now: new Date(), touch: true });
    return valid ? { userId: central.userId, sessionUid: central.sessionUid } : undefined;
  };

  const requireAccount = async (request: FastifyRequest, reply: FastifyReply) => {
    const account = await validSession(request, reply);
    if (!account) return unauthenticated(request, reply);
    if (!(await authorizeClient(db, account.userId, accountClientId))) {
      if (await hasConsoleFootprint(db, account.userId, accountClientId)) {
        return sendError(request, reply, 403, 'authorization_error', 'ACCESS_DENIED', 'Access denied');
      }
      return unauthenticated(request, reply);
    }
    request.account = account;
    return undefined;
  };

  // El logout valida solo la sesión: una persona bloqueada en la consola tiene que poder cerrarla.
  const requireAccountSession = async (request: FastifyRequest, reply: FastifyReply) => {
    const account = await validSession(request, reply);
    if (!account) return unauthenticated(request, reply);
    request.account = account;
    return undefined;
  };

  return { requireAccount, requireAccountSession };
};
