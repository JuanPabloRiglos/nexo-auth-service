import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';

import { authorizeClient, findApplicationName } from '../access/authorize-client.ts';
import type { Authenticator } from '../identity/authenticate.ts';
import type { Oidc } from '../oidc/index.ts';
import type { Db } from '../shared/db.ts';

// Envelope de errores de mvp-contracts.md. Nunca incluye valores del request.
type ErrorType = 'validation_error' | 'authentication_error' | 'authorization_error' | 'internal_error';

export const sendError = (
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  type: ErrorType | 'not_found',
  code: string,
  message: string,
): FastifyReply =>
  reply
    .code(status)
    .header('cache-control', 'no-store')
    .send({ error: { type, code, message, requestId: request.id } });

export type PortalDeps = { db: Db; oidc: Oidc; authenticate: Authenticator; issuerOrigin: string };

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
  const { db, oidc, authenticate, issuerOrigin } = deps;

  // T13: la interacción se resuelve por la cookie `_interaction` (path /v1/portal) y el uid
  // tiene que coincidir; todo lo demás es el mismo 404 genérico.
  app.get('/v1/portal/interactions/:interactionId', { schema: { params: InteractionParams } }, async (request, reply) => {
    const { interactionId } = request.params as { interactionId: string };
    const interaction = await oidc.getInteraction(request.raw, reply.raw);
    if (!interaction || interaction.uid !== interactionId) {
      return sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found');
    }
    const clientName = await findApplicationName(db, interaction.clientId);
    if (clientName === undefined) return sendError(request, reply, 404, 'not_found', 'NOT_FOUND', 'Not found');
    return reply.header('cache-control', 'no-store').send({ data: { interactionId: interaction.uid, clientName, mode: 'login' } });
  });

  app.post(
    '/v1/portal/sessions',
    {
      schema: { body: SessionBody },
      // Origin estricto antes de leer el body (T13): si falta o difiere, 403.
      onRequest: async (request, reply) => {
        if (request.headers.origin !== issuerOrigin) {
          return sendError(request, reply, 403, 'authorization_error', 'ACCESS_DENIED', 'Access denied');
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

      // Credencial inválida, email inexistente y user suspendido: mismo código, mismo mensaje.
      const user = await authenticate(body.email, body.password);
      if (!user) {
        return sendError(request, reply, 401, 'authentication_error', 'INVALID_CREDENTIALS', 'Invalid credentials');
      }

      const access = await authorizeClient(db, user.userId, interaction.clientId);
      const continuation = access
        ? await oidc.finishLogin(request.raw, reply.raw, user.userId)
        : await oidc.denyInteraction(request.raw, reply.raw, 'access_denied');
      return reply.header('cache-control', 'no-store').send({ data: { continuation } });
    },
  );
};
