import { LogController, type FastifyRequest, type FastifyServerOptions } from 'fastify';

import type { AuthConfig } from '../shared/config.ts';

// Destino del logger. pino escribe una línea JSON por llamada; default stdout.
export type LogStream = { write(line: string): void };

export const SERVICE_NAME = 'nexo-auth-service';

// Defensa en profundidad, no garantía: Fastify no loguea headers ni body por defecto, y esto
// censura SOLO estas rutas exactas. En pino `*` es un único nivel y las claves distinguen
// mayúsculas. NO cubre: dos o más niveles, elementos de arrays, otra capitalización ni texto
// libre (`msg`, `err.message`, `err.stack`).
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'headers.cookie',
  '*.headers.authorization',
  '*.headers.cookie',
  'password',
  '*.password',
  'token',
  '*.token',
  'code',
  '*.code',
  'secret',
  '*.secret',
  'connectionString',
  '*.connectionString',
];

// La URL se loguea sin query: en Auth la query trae `code`, `state` y tokens de invitación o
// recovery.
export const stripQuery = (url: string): string => {
  const index = url.indexOf('?');
  return index === -1 ? url : url.slice(0, index);
};

// Igual al serializer `req` de Fastify, salvo la URL y sin headers.
const serializeReq = (req: FastifyRequest) => ({
  method: req.method,
  url: typeof req.url === 'string' ? stripQuery(req.url) : undefined,
  version: req.headers?.['accept-version'] as string | undefined,
  host: req.host,
  remoteAddress: req.ip,
  remotePort: req.socket?.remotePort,
});

// `PinoLoggerOptions` no se re-exporta desde `fastify`: se deriva de la opción `logger`.
export type LoggerOptions = Exclude<NonNullable<FastifyServerOptions['logger']>, boolean>;

export const buildLoggerOptions = (config: AuthConfig, stream?: LogStream): LoggerOptions => ({
  level: config.logLevel,
  // Reemplaza los bindings por defecto (pid, hostname) por el nombre del servicio.
  base: { service: SERVICE_NAME },
  redact: REDACT_PATHS,
  serializers: { req: serializeReq },
  ...(stream ? { stream } : {}),
});

// El `routeNotFound` de Fastify loguea `Route GET:<url> not found` con la URL cruda, query
// incluida. Esta subclase solo cambia esa línea.
export class RedactingLogController extends LogController {
  override routeNotFound(request: FastifyRequest): void {
    if (this.isLogDisabled(request)) return;
    const { method, url = '' } = request.raw;
    request.log.info(`Route ${method}:${stripQuery(url)} not found`);
  }
}

// Subconjunto de un error para loguear sin pasar por la redacción de `code`. La clave es
// `errorCode` porque `code`/`*.code` se censuran (son los de OIDC) y no se toca esa regla.
export const describeError = (err: unknown): { name: string; message: string; errorCode?: string } => {
  if (!(err instanceof Error)) return { name: 'UnknownError', message: 'non-error thrown' };
  const code = (err as { code?: unknown }).code;
  return { name: err.name, message: err.message, ...(typeof code === 'string' ? { errorCode: code } : {}) };
};

// Para errores que pasan por requests (handler global, `server_error` del provider): un error de
// pg puede traer valores de entrada en el `message` (p. ej. 22P02 cita el valor inválido), así
// que de esos solo salen `name` y el SQLSTATE (`pgCode`). El resto conserva el `message`.
export const describeRequestError = (
  err: unknown,
): { name: string; message?: string; errorCode?: string; pgCode?: string } => {
  const base = describeError(err);
  const isPg = err instanceof Error && 'severity' in err && typeof (err as { code?: unknown }).code === 'string';
  if (!isPg) return base;
  return { name: base.name, ...(base.errorCode ? { pgCode: base.errorCode } : {}) };
};
