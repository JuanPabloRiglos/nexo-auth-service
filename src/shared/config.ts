import { Ajv } from 'ajv';
import { Type } from 'typebox';

// Un error de config nombra el campo (path) y el motivo, NUNCA el valor: DATABASE_URL trae
// credenciales y estos errores terminan en stderr.
export type ConfigError = { path: string; reason: string };

export type Env = Record<string, string | undefined>;

export type AuthConfig = Readonly<{
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  port: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  databaseUrl: string;
  dbPoolMax: number;
  dbStatementTimeoutMs: number;
}>;

export type LoadConfigResult =
  | { ok: true; config: AuthConfig }
  | { ok: false; errors: ConfigError[] };

// Credencial del compose local (`.env.example`): no es secreta, pero en producción significa
// que alguien desplegó el ejemplo tal cual.
const LOCAL_COMPOSE_PASSWORD = 'nexo_auth_local';

const INT = '^[0-9]{1,9}$';

// Todo llega como string del entorno: el schema valida la forma y `loadConfig` convierte.
const EnvSchema = Type.Object({
  NODE_ENV: Type.Enum(['development', 'test', 'production']),
  DATABASE_URL: Type.String({ minLength: 1 }),
  HOST: Type.Optional(Type.String({ minLength: 1, default: '127.0.0.1' })),
  PORT: Type.Optional(Type.String({ pattern: INT, default: '3100' })),
  LOG_LEVEL: Type.Optional(
    Type.Enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'], { default: 'info' }),
  ),
  DB_POOL_MAX: Type.Optional(Type.String({ pattern: INT, default: '10' })),
  DB_STATEMENT_TIMEOUT_MS: Type.Optional(Type.String({ pattern: INT, default: '2000' })),
});

// allErrors: es input del operador, conviene reportar todo de una. strict: un schema mal
// armado rompe al importar este módulo.
const ajv = new Ajv({ strict: true, allErrors: true, useDefaults: true, coerceTypes: false });
const validateEnv = ajv.compile(EnvSchema);

const KEYS = Object.keys(EnvSchema.properties);

// Devuelve el motivo del rechazo, o undefined si la URL es aceptable. Nunca propaga el error
// de `new URL()`: trae `err.input` con el valor completo.
const checkDatabaseUrl = (value: string, nodeEnv: string | undefined): string | undefined => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be a postgres URL';
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return 'must be a postgres URL';
  if (nodeEnv === 'production') {
    // decodeURIComponent tira URIError ante `%zz`; el mensaje del error trae parte del valor.
    let password: string;
    try {
      password = decodeURIComponent(url.password);
    } catch {
      return 'must be a postgres URL';
    }
    if (password === LOCAL_COMPOSE_PASSWORD) {
      return 'must not use the local compose credential in production';
    }
  }
  return undefined;
};

export const loadConfig = (env: Env): LoadConfigResult => {
  // Copia solo las claves conocidas; las vacías cuentan como presentes (y fallan su regla).
  const input: Record<string, string> = {};
  for (const key of KEYS) {
    const value = env[key];
    if (value !== undefined) input[key] = value;
  }

  const errors: ConfigError[] = [];
  if (!validateEnv(input)) {
    for (const error of validateEnv.errors ?? []) {
      const missing = error.keyword === 'required' ? `/${String(error.params.missingProperty)}` : '';
      errors.push({ path: missing || error.instancePath, reason: error.message ?? 'invalid' });
    }
  }

  const databaseUrl = input.DATABASE_URL;
  if (databaseUrl !== undefined && databaseUrl !== '') {
    const reason = checkDatabaseUrl(databaseUrl, input.NODE_ENV);
    if (reason) errors.push({ path: '/DATABASE_URL', reason });
  }

  const poolMax = Number(input.DB_POOL_MAX);
  if (/^[0-9]+$/.test(input.DB_POOL_MAX ?? '') && (poolMax < 1 || poolMax > 50)) {
    errors.push({ path: '/DB_POOL_MAX', reason: 'must be between 1 and 50' });
  }
  const port = Number(input.PORT);
  if (/^[0-9]+$/.test(input.PORT ?? '') && (port < 1 || port > 65535)) {
    errors.push({ path: '/PORT', reason: 'must be between 1 and 65535' });
  }
  const statementTimeout = Number(input.DB_STATEMENT_TIMEOUT_MS);
  if (/^[0-9]+$/.test(input.DB_STATEMENT_TIMEOUT_MS ?? '') && statementTimeout < 1) {
    errors.push({ path: '/DB_STATEMENT_TIMEOUT_MS', reason: 'must be at least 1' });
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    config: Object.freeze({
      nodeEnv: input.NODE_ENV as AuthConfig['nodeEnv'],
      host: input.HOST as string,
      port,
      logLevel: input.LOG_LEVEL as AuthConfig['logLevel'],
      databaseUrl: input.DATABASE_URL as string,
      dbPoolMax: poolMax,
      dbStatementTimeoutMs: statementTimeout,
    }),
  };
};
