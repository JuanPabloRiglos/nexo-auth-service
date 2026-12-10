import { isIP } from 'node:net';

import { Ajv } from 'ajv';
import { Type } from 'typebox';

import { isPlainAddress, isReservedDomain } from '../mail/recipient-policy.ts';
import { parseTrustedProxies, type IsTrusted } from '../security/trusted-proxies.ts';

// Un error de config nombra el campo (path) y el motivo, NUNCA el valor: DATABASE_URL trae
// credenciales y estos errores terminan en stderr.
export type ConfigError = { path: string; reason: string };

export type Env = Record<string, string | undefined>;

export type AuthConfig = Readonly<{
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  // AUTH-013 d3: `proxied` si `HOST` no es loopback o `NODE_ENV=production`.
  exposure: 'loopback' | 'proxied';
  // AUTH-013 d2: la regla parseada de `TRUSTED_PROXIES` (la única fuente de verdad de "proxy confiable").
  trustedProxies: IsTrusted;
  port: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  databaseUrl: string;
  dbPoolMax: number;
  dbStatementTimeoutMs: number;
  oidc: Readonly<{
    issuer: string;
    jwks: { keys: Record<string, unknown>[] };
    cookieKeys: readonly string[];
    // AUT-17 D4: quién muestra el logout. `library` (páginas de la librería) o `portal` (AUT-20: `/salir` del Portal).
    logoutUi: 'library' | 'portal';
  }>;
  // AUT-8: límites del login (GCRA por email e IP), de los hashes Argon2 y del freno grueso.
  // AUT-23 D1: client OIDC reservado por el que la persona entra a su cuenta (la Consola). Default `nexo-cuenta`.
  accountClientId: string;
  login: Readonly<{ emailLimit: number; ipLimit: number; windowS: number }>;
  hash: Readonly<{ concurrency: number; queue: number }>;
  requestLimitPerMin: number;
  // AUT-14: correo saliente (SMTP) y clave HMAC para códigos de registro.
  // AUT-30 D6/D7: `sandbox` solo entrega a dominios reservados y a `allowedRecipients`; `live` solo en producción.
  mail: Readonly<{
    smtpUrl: string;
    from: string;
    delivery: 'sandbox' | 'live';
    allowedRecipients: readonly string[];
    timeoutMs: number;
  }>;
  signupCodeKey: string;
  // AUT-32: clave HMAC de los digests de email e IP; retención de auditoría y limpieza de filas vencidas.
  piiHashKey: string;
  auditRetentionDays: number;
  cleanupIntervalS: number;
  signup: Readonly<{
    ipLimit: number;
    emailLimit: number;
    verifyIpLimit: number;
    verifyEmailLimit: number;
    windowS: number;
  }>;
  // AUT-29 D9: frenos de la recuperación de contraseña.
  recovery: Readonly<{
    ipLimit: number;
    emailLimit: number;
    windowS: number;
    verifyIpLimit: number;
    verifyWindowS: number;
  }>;
  // AUT-24 D7: frenos de la consola (por persona): escrituras en general y altas de apps.
  account: Readonly<{
    writeLimit: number;
    writeWindowS: number;
    appCreateLimit: number;
    appCreateWindowS: number;
  }>;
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
  TRUSTED_PROXIES: Type.Optional(Type.String({ minLength: 1 })),
  PORT: Type.Optional(Type.String({ pattern: INT, default: '3100' })),
  LOG_LEVEL: Type.Optional(
    Type.Enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'], { default: 'info' }),
  ),
  DB_POOL_MAX: Type.Optional(Type.String({ pattern: INT, default: '10' })),
  DB_STATEMENT_TIMEOUT_MS: Type.Optional(Type.String({ pattern: INT, default: '2000' })),
  LOGIN_EMAIL_LIMIT: Type.Optional(Type.String({ pattern: INT, default: '5' })),
  LOGIN_IP_LIMIT: Type.Optional(Type.String({ pattern: INT, default: '30' })),
  LOGIN_WINDOW_S: Type.Optional(Type.String({ pattern: INT, default: '900' })),
  HASH_CONCURRENCY: Type.Optional(Type.String({ pattern: INT, default: '3' })),
  HASH_QUEUE: Type.Optional(Type.String({ pattern: INT, default: '16' })),
  REQUEST_LIMIT_PER_MIN: Type.Optional(Type.String({ pattern: INT, default: '300' })),
  OIDC_ISSUER: Type.String({ minLength: 1 }),
  OIDC_JWKS: Type.String({ minLength: 1 }),
  OIDC_COOKIE_KEYS: Type.String({ minLength: 1 }),
  OIDC_LOGOUT_UI: Type.Optional(Type.Enum(['library', 'portal'], { default: 'portal' })),
  ACCOUNT_CLIENT_ID: Type.Optional(Type.String({ pattern: '^[a-z0-9-]{3,64}$', default: 'nexo-cuenta' })),
  MAIL_SMTP_URL: Type.String({ minLength: 1 }),
  MAIL_FROM: Type.String({ minLength: 1 }),
  // AUT-30 D6: sin default a propósito: en producción el entorno tiene que decidir (se valida en `loadConfig`).
  MAIL_DELIVERY: Type.Optional(Type.Enum(['sandbox', 'live'])),
  MAIL_ALLOWED_RECIPIENTS: Type.Optional(Type.String()),
  MAIL_TIMEOUT_MS: Type.Optional(Type.String({ pattern: INT, default: '5000' })),
  SIGNUP_CODE_KEY: Type.String({ minLength: 1 }),
  PII_HASH_KEY: Type.String({ minLength: 1 }),
  AUDIT_RETENTION_DAYS: Type.Optional(Type.String({ pattern: INT, default: '90' })),
  CLEANUP_INTERVAL_S: Type.Optional(Type.String({ pattern: INT, default: '3600' })),
  SIGNUP_IP_LIMIT: Type.Optional(Type.String({ pattern: INT, default: '20' })),
  SIGNUP_EMAIL_LIMIT: Type.Optional(Type.String({ pattern: INT, default: '3' })),
  SIGNUP_VERIFY_IP_LIMIT: Type.Optional(Type.String({ pattern: INT, default: '30' })),
  SIGNUP_VERIFY_EMAIL_LIMIT: Type.Optional(Type.String({ pattern: INT, default: '10' })),
  SIGNUP_WINDOW_S: Type.Optional(Type.String({ pattern: INT, default: '900' })),
  ACCOUNT_WRITE_LIMIT: Type.Optional(Type.String({ pattern: INT, default: '60' })),
  ACCOUNT_WRITE_WINDOW_S: Type.Optional(Type.String({ pattern: INT, default: '900' })),
  APP_CREATE_LIMIT: Type.Optional(Type.String({ pattern: INT, default: '10' })),
  APP_CREATE_WINDOW_S: Type.Optional(Type.String({ pattern: INT, default: '86400' })),
  RECOVERY_IP_LIMIT: Type.Optional(Type.String({ pattern: INT, default: '3' })),
  RECOVERY_EMAIL_LIMIT: Type.Optional(Type.String({ pattern: INT, default: '1' })),
  RECOVERY_WINDOW_S: Type.Optional(Type.String({ pattern: INT, default: '3600' })),
  RECOVERY_VERIFY_IP_LIMIT: Type.Optional(Type.String({ pattern: INT, default: '30' })),
  RECOVERY_VERIFY_WINDOW_S: Type.Optional(Type.String({ pattern: INT, default: '900' })),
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

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
const LOOPBACK_BINDS = new Set(['127.0.0.1', '::1', 'localhost']);
const DEFAULT_TRUSTED_PROXIES = '127.0.0.1,::1';

// T10: https siempre, salvo http a loopback fuera de producción y fuera del modo expuesto (AUTH-013 d3);
// path /oidc, sin query ni fragment.
const checkIssuer = (
  value: string,
  nodeEnv: string | undefined,
  exposure: 'loopback' | 'proxied',
): string | undefined => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an absolute URL';
  }
  if (url.protocol === 'http:') {
    if (nodeEnv === 'production') return 'must use https in production';
    if (exposure === 'proxied') return 'must use https when exposed';
    if (!LOOPBACK_HOSTS.has(url.hostname)) return 'must use https unless the host is loopback';
  } else if (url.protocol !== 'https:') {
    return 'must use https';
  }
  if (url.username !== '' || url.password !== '') return 'must not carry credentials';
  if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) {
    return 'must not have query or fragment';
  }
  if (url.pathname !== '/oidc') return 'path must be /oidc';
  return undefined;
};

type ParsedJwks = { keys: Record<string, unknown>[] } | { error: string };

// T9: 1-3 JWK privadas EC P-256 ES256 con kid único. Nunca devuelve ni cita el contenido.
const parseJwks = (value: string): ParsedJwks => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { error: 'must be valid JSON' };
  }
  const keys = (parsed as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 3) {
    return { error: 'must be a JWKS with 1 to 3 keys' };
  }
  const kids = new Set<string>();
  for (const key of keys as unknown[]) {
    const jwk = key as Record<string, unknown> | null;
    if (jwk === null || typeof jwk !== 'object') return { error: 'keys must be objects' };
    if (jwk.kty === 'oct') return { error: 'symmetric keys (oct) are not allowed' };
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || jwk.alg !== 'ES256') {
      return { error: 'keys must be EC P-256 with alg ES256' };
    }
    if (typeof jwk.kid !== 'string' || jwk.kid === '') return { error: 'every key needs a kid' };
    if (kids.has(jwk.kid)) return { error: 'kid values must be unique' };
    kids.add(jwk.kid);
    if (typeof jwk.d !== 'string' || jwk.d === '') return { error: 'keys must be private (with d)' };
  }
  return { keys: keys as Record<string, unknown>[] };
};

const parseCookieKeys = (value: string): string[] | { error: string } => {
  const keys = value.split(',').map((k) => k.trim());
  if (keys.length < 1 || keys.length > 3) return { error: 'must hold 1 to 3 keys' };
  if (!keys.every((k) => /^[A-Za-z0-9_-]{43,}$/.test(k))) {
    return { error: 'each key must be at least 43 base64url characters' };
  }
  return keys;
};

// AUT-14 D4: URL con protocolo smtp: o smtps:. Nunca propaga el error de new URL() (trae err.input).
const checkMailSmtpUrl = (value: string): string | undefined => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an smtp or smtps URL';
  }
  if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') return 'must be an smtp or smtps URL';
  return undefined;
};

const LOOPBACK_SMTP_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0', '[::]']);

// AUT-30 D6: reglas extra de `MAIL_SMTP_URL` en `live`. Nunca cita el valor ni el error de `new URL()` / `decodeURIComponent`.
const checkLiveSmtpUrl = (value: string): string | undefined => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an smtp or smtps URL';
  }
  let user: string;
  let pass: string;
  try {
    user = decodeURIComponent(url.username);
    pass = decodeURIComponent(url.password);
  } catch {
    return 'must carry a valid user and password in live';
  }
  if (user === '' || pass === '') return 'must carry a user and password in live';
  if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) {
    return 'must not have query or fragment';
  }
  const hostname = url.hostname.toLowerCase();
  if (LOOPBACK_SMTP_HOSTS.has(hostname) || hostname.startsWith('127.') || hostname.endsWith('.localhost')) {
    return 'must not point to a loopback host in live';
  }
  return undefined;
};

// Dominio de `MAIL_FROM` (`Nombre <a@dominio>` o `a@dominio`): lo que sigue a la última arroba, sin el `>`.
const mailFromDomain = (value: string): string => {
  const at = value.lastIndexOf('@');
  return at < 0 ? '' : value.slice(at + 1).replace(/>\s*$/, '').trim().toLowerCase();
};

// AUT-30 D6: `persona@dominio` exacta o `@dominio`; separadas por coma, sin vacías. Devuelve la lista normalizada.
const parseAllowedRecipients = (value: string): string[] | undefined => {
  if (value.trim() === '') return [];
  const entries = value.split(',').map((e) => e.trim().toLowerCase());
  for (const entry of entries) {
    const at = entry.indexOf('@');
    if (at < 0) return undefined;
    const local = entry.slice(0, at);
    const domain = entry.slice(at + 1);
    // Con parte local es una dirección llana; sin ella (`@dominio`) solo se mira el dominio.
    const valid = local === '' ? isPlainAddress(`x@${domain}`) : isPlainAddress(entry);
    if (!valid || !domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) return undefined;
  }
  return entries;
};

// AUT-14 D4: 3-254 chars, sin ningún carácter de control (\u0000-\u001F, \u007F) por header injection.
const checkMailFrom = (value: string): string | undefined => {
  if (value.length < 3 || value.length > 254) return 'must be between 3 and 254 characters';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return 'must not contain control characters';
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

  // AUT-8: enteros > 0. W <= 900 porque con L = 1 el Retry-After llega a T = W y el Portal topa
  // la espera en 900 s. HASH_QUEUE puede ser 0 (sin cola).
  const positive = (name: keyof typeof EnvSchema.properties): number => {
    const value = Number(input[name]);
    if (/^[0-9]+$/.test(input[name] ?? '') && value < 1) errors.push({ path: `/${name}`, reason: 'must be at least 1' });
    return value;
  };
  const emailLimit = positive('LOGIN_EMAIL_LIMIT');
  const ipLimit = positive('LOGIN_IP_LIMIT');
  const windowS = positive('LOGIN_WINDOW_S');
  const hashConcurrency = positive('HASH_CONCURRENCY');
  const requestLimitPerMin = positive('REQUEST_LIMIT_PER_MIN');
  if (windowS > 900) errors.push({ path: '/LOGIN_WINDOW_S', reason: 'must be at most 900' });
  const hashQueue = Number(input.HASH_QUEUE);
  const signup = Object.freeze({
    ipLimit: positive('SIGNUP_IP_LIMIT'),
    emailLimit: positive('SIGNUP_EMAIL_LIMIT'),
    verifyIpLimit: positive('SIGNUP_VERIFY_IP_LIMIT'),
    verifyEmailLimit: positive('SIGNUP_VERIFY_EMAIL_LIMIT'),
    windowS: positive('SIGNUP_WINDOW_S'),
  });
  if (signup.windowS > 900) errors.push({ path: '/SIGNUP_WINDOW_S', reason: 'must be at most 900' });
  const account = Object.freeze({
    writeLimit: positive('ACCOUNT_WRITE_LIMIT'),
    writeWindowS: positive('ACCOUNT_WRITE_WINDOW_S'),
    appCreateLimit: positive('APP_CREATE_LIMIT'),
    appCreateWindowS: positive('APP_CREATE_WINDOW_S'),
  });
  const recovery = Object.freeze({
    ipLimit: positive('RECOVERY_IP_LIMIT'),
    emailLimit: positive('RECOVERY_EMAIL_LIMIT'),
    windowS: positive('RECOVERY_WINDOW_S'),
    verifyIpLimit: positive('RECOVERY_VERIFY_IP_LIMIT'),
    verifyWindowS: positive('RECOVERY_VERIFY_WINDOW_S'),
  });
  if (recovery.windowS > 86_400) errors.push({ path: '/RECOVERY_WINDOW_S', reason: 'must be at most 86400' });
  if (recovery.verifyWindowS > 900) errors.push({ path: '/RECOVERY_VERIFY_WINDOW_S', reason: 'must be at most 900' });

  // AUTH-013 d3: `HOST` es una IP literal (incluidas 0.0.0.0 y ::) o `localhost`; un nombre de host no.
  const host = input.HOST;
  const hostValid = host === undefined || host === '' || isIP(host) !== 0 || host === 'localhost';
  if (!hostValid) errors.push({ path: '/HOST', reason: 'must be an IP address or localhost' });
  const loopbackHost = host === undefined || host === '' || LOOPBACK_BINDS.has(host);
  const exposure: 'loopback' | 'proxied' = loopbackHost && input.NODE_ENV !== 'production' ? 'loopback' : 'proxied';

  // AUTH-013 d2/d3: lista de proxies confiables; obligatoria a mano si `HOST` no es loopback.
  let trustedProxies: IsTrusted = () => false;
  if (input.TRUSTED_PROXIES !== undefined) {
    if (input.TRUSTED_PROXIES !== '') {
      const parsed = parseTrustedProxies(input.TRUSTED_PROXIES);
      if ('error' in parsed) errors.push({ path: '/TRUSTED_PROXIES', reason: parsed.error });
      else trustedProxies = parsed.matcher;
    }
  } else if (hostValid && !loopbackHost) {
    errors.push({ path: '/TRUSTED_PROXIES', reason: 'required when HOST is not loopback' });
  } else {
    const parsed = parseTrustedProxies(DEFAULT_TRUSTED_PROXIES);
    if ('matcher' in parsed) trustedProxies = parsed.matcher;
  }

  if (input.OIDC_ISSUER) {
    const reason = checkIssuer(input.OIDC_ISSUER, input.NODE_ENV, exposure);
    if (reason) errors.push({ path: '/OIDC_ISSUER', reason });
  }
  let jwks: { keys: Record<string, unknown>[] } = { keys: [] };
  if (input.OIDC_JWKS) {
    const parsed = parseJwks(input.OIDC_JWKS);
    if ('error' in parsed) errors.push({ path: '/OIDC_JWKS', reason: parsed.error });
    else jwks = parsed;
  }
  let cookieKeys: string[] = [];
  if (input.OIDC_COOKIE_KEYS) {
    const parsed = parseCookieKeys(input.OIDC_COOKIE_KEYS);
    if ('error' in parsed) errors.push({ path: '/OIDC_COOKIE_KEYS', reason: parsed.error });
    else cookieKeys = parsed;
  }

  if (input.MAIL_SMTP_URL) {
    const reason = checkMailSmtpUrl(input.MAIL_SMTP_URL);
    if (reason) errors.push({ path: '/MAIL_SMTP_URL', reason });
  }
  if (input.MAIL_FROM) {
    const reason = checkMailFrom(input.MAIL_FROM);
    if (reason) errors.push({ path: '/MAIL_FROM', reason });
  }
  // AUT-30 D6: entrega de correo. En producción el entorno decide (sin default); fuera de producción es `sandbox`.
  if (input.NODE_ENV === 'production' && input.MAIL_DELIVERY === undefined) {
    errors.push({ path: '/MAIL_DELIVERY', reason: 'is required when NODE_ENV is production' });
  }
  const delivery: 'sandbox' | 'live' = input.MAIL_DELIVERY === 'live' ? 'live' : 'sandbox';
  if (delivery === 'live') {
    if (input.NODE_ENV !== 'production') {
      errors.push({ path: '/MAIL_DELIVERY', reason: 'live requires NODE_ENV=production' });
    }
    if (input.MAIL_SMTP_URL && !errors.some((e) => e.path === '/MAIL_SMTP_URL')) {
      const reason = checkLiveSmtpUrl(input.MAIL_SMTP_URL);
      if (reason) errors.push({ path: '/MAIL_SMTP_URL', reason });
    }
    if (input.MAIL_FROM && isReservedDomain(mailFromDomain(input.MAIL_FROM))) {
      errors.push({ path: '/MAIL_FROM', reason: 'must not use a reserved domain in live' });
    }
    if ((input.MAIL_ALLOWED_RECIPIENTS ?? '').trim() !== '') {
      errors.push({ path: '/MAIL_ALLOWED_RECIPIENTS', reason: 'only applies to sandbox delivery' });
    }
  }
  let allowedRecipients: string[] = [];
  if (delivery === 'sandbox' && input.MAIL_ALLOWED_RECIPIENTS !== undefined) {
    const parsed = parseAllowedRecipients(input.MAIL_ALLOWED_RECIPIENTS);
    if (parsed === undefined) {
      errors.push({ path: '/MAIL_ALLOWED_RECIPIENTS', reason: 'must be comma separated user@domain or @domain entries' });
    } else allowedRecipients = parsed;
  }
  const mailTimeoutMs = Number(input.MAIL_TIMEOUT_MS);
  if (/^[0-9]+$/.test(input.MAIL_TIMEOUT_MS ?? '') && (mailTimeoutMs < 1000 || mailTimeoutMs > 30000)) {
    errors.push({ path: '/MAIL_TIMEOUT_MS', reason: 'must be between 1000 and 30000' });
  }
  if (input.SIGNUP_CODE_KEY && !/^[A-Za-z0-9_-]{43,}$/.test(input.SIGNUP_CODE_KEY)) {
    errors.push({ path: '/SIGNUP_CODE_KEY', reason: 'must be at least 43 base64url characters' });
  }

  if (input.PII_HASH_KEY && !/^[A-Za-z0-9_-]{43,}$/.test(input.PII_HASH_KEY)) {
    errors.push({ path: '/PII_HASH_KEY', reason: 'must be at least 43 base64url characters' });
  }
  const auditRetentionDays = Number(input.AUDIT_RETENTION_DAYS);
  if (/^[0-9]+$/.test(input.AUDIT_RETENTION_DAYS ?? '') && (auditRetentionDays < 7 || auditRetentionDays > 730)) {
    errors.push({ path: '/AUDIT_RETENTION_DAYS', reason: 'must be between 7 and 730' });
  }
  const cleanupIntervalS = Number(input.CLEANUP_INTERVAL_S);
  if (/^[0-9]+$/.test(input.CLEANUP_INTERVAL_S ?? '') && cleanupIntervalS > 86400) {
    errors.push({ path: '/CLEANUP_INTERVAL_S', reason: 'must be between 0 and 86400' });
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    config: Object.freeze({
      nodeEnv: input.NODE_ENV as AuthConfig['nodeEnv'],
      host: input.HOST as string,
      exposure,
      trustedProxies,
      port,
      logLevel: input.LOG_LEVEL as AuthConfig['logLevel'],
      databaseUrl: input.DATABASE_URL as string,
      dbPoolMax: poolMax,
      dbStatementTimeoutMs: statementTimeout,
      oidc: Object.freeze({
        issuer: input.OIDC_ISSUER as string,
        jwks,
        cookieKeys: Object.freeze(cookieKeys),
        logoutUi: input.OIDC_LOGOUT_UI as 'library' | 'portal',
      }),
      accountClientId: input.ACCOUNT_CLIENT_ID as string,
      login: Object.freeze({ emailLimit, ipLimit, windowS }),
      hash: Object.freeze({ concurrency: hashConcurrency, queue: hashQueue }),
      requestLimitPerMin,
      mail: Object.freeze({
        smtpUrl: input.MAIL_SMTP_URL as string,
        from: input.MAIL_FROM as string,
        delivery,
        allowedRecipients: Object.freeze(allowedRecipients),
        timeoutMs: mailTimeoutMs,
      }),
      signupCodeKey: input.SIGNUP_CODE_KEY as string,
      piiHashKey: input.PII_HASH_KEY as string,
      auditRetentionDays,
      cleanupIntervalS,
      signup,
      account,
      recovery,
    }),
  };
};
