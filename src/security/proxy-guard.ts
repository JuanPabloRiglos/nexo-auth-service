import type { FastifyReply, FastifyRequest } from 'fastify';

import type { IsTrusted } from './trusted-proxies.ts';

// AUTH-013 d4. Encabezados de proxy que un peer no confiable no puede poner.
const PROXY_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-prefix',
  'x-real-ip',
] as const;

export type ProxyGuardOptions = {
  isTrusted: IsTrusted;
  // `proxied` activa las tres validaciones; `loopback` solo borra encabezados de peers no confiables.
  exposure: 'loopback' | 'proxied';
  // `new URL(issuer).host`: con puerto si no es el default, en minúsculas.
  issuerHost: string;
};

// Envelope de mvp-contracts.md. Nunca incluye valores recibidos.
const reject = (
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  type: string,
  code: string,
  message: string,
): FastifyReply =>
  reply.code(status).header('cache-control', 'no-store').send({ error: { type, code, message, requestId: request.id } });

// Primer `onRequest` de `buildApp`: corre antes de middie (Koa) y de todo lo que lee la IP o los encabezados.
export const createProxyGuard = ({ isTrusted, exposure, issuerHost }: ProxyGuardOptions) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
    const headers = request.raw.headers;
    const trusted = isTrusted(request.raw.socket.remoteAddress);
    if (!trusted) {
      for (const name of PROXY_HEADERS) delete headers[name];
    }
    if (exposure !== 'proxied') return undefined;
    const path = request.raw.url?.split('?', 1)[0] ?? '';
    if (path === '/livez' || path === '/readyz') return undefined;

    if (!trusted) return reject(request, reply, 403, 'authorization_error', 'UNTRUSTED_PEER', 'Forbidden');
    if (headers['x-forwarded-proto'] !== 'https') {
      return reject(request, reply, 400, 'validation_error', 'INSECURE_TRANSPORT', 'HTTPS required');
    }
    // Koa arma `ctx.href` con X-Forwarded-Host primero: ese es el que se valida.
    const raw = headers['x-forwarded-host'] ?? headers.host ?? '';
    const host = (Array.isArray(raw) ? raw.join(', ') : raw).toLowerCase();
    // Un request-target en forma absoluta (`GET http://otro/...`) hace que Koa arme `ctx.href` desde esa URL, no desde el host validado.
    const originForm = (request.raw.url ?? '').startsWith('/');
    if (!originForm || host !== issuerHost) {
      return reject(request, reply, 421, 'validation_error', 'MISDIRECTED_REQUEST', 'Misdirected request');
    }
    return undefined;
  };
