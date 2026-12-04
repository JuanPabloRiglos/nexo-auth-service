import { Ajv } from 'ajv';
import { Type } from 'typebox';

import { parseHomeUrl } from '../access/home-url.ts';
import { normalizeEmail } from '../identity/email.ts';
import type { ConfigError, Env } from '../shared/config.ts';

// Igual que loadConfig: los errores nombran el path y el motivo, NUNCA el valor (password y
// email son datos sensibles y esto termina en stderr).
export type SeedConfig = Readonly<{
  tenantId: string;
  tenantName: string;
  appSlug: string;
  appName: string;
  selfSignup: boolean;
  homeUrl: string | null;
  clientId: string;
  redirectUris: readonly string[];
  postLogoutRedirectUris: readonly string[];
  userEmail: string;
  userPassword: string;
}>;

export type LoadSeedConfigResult =
  | { ok: true; config: SeedConfig }
  | { ok: false; errors: ConfigError[] };

const SeedEnvSchema = Type.Object({
  SEED_TENANT_ID: Type.String({
    pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
  }),
  SEED_TENANT_NAME: Type.String({ minLength: 1 }),
  SEED_APP_SLUG: Type.String({ pattern: '^[a-z0-9][a-z0-9-]*$' }),
  SEED_APP_NAME: Type.String({ minLength: 1 }),
  SEED_APP_SELF_SIGNUP: Type.Optional(Type.Enum(['true', 'false'], { default: 'true' })),
  // AUT-7 D4: opcional. Ausente = origen de la primera redirect URI; vacía = NULL.
  SEED_APP_HOME_URL: Type.Optional(Type.String()),
  SEED_CLIENT_ID: Type.String({ pattern: '^[A-Za-z0-9._~-]+$' }),
  SEED_CLIENT_REDIRECT_URIS: Type.String({ minLength: 1 }),
  // AUT-17 D3: opcional. Ausente = origen de la primera redirect URI + "/"; vacía = ninguna.
  SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS: Type.Optional(Type.String()),
  SEED_USER_EMAIL: Type.String({ minLength: 1 }),
  // minLength/maxLength de ajv cuentan code points; FR-04 no recorta (sin trim).
  SEED_USER_PASSWORD: Type.String({ minLength: 15, maxLength: 128 }),
});

const ajv = new Ajv({ strict: true, allErrors: true, useDefaults: true });
const validateSeedEnv = ajv.compile(SeedEnvSchema);
const KEYS = Object.keys(SeedEnvSchema.properties);

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

// https, o http solo a loopback; absoluta, sin fragment ni comodín (comparación exacta).
const checkRedirectUri = (value: string): boolean => {
  if (value.includes('#') || value.includes('*')) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
};

export const loadSeedConfig = (env: Env): LoadSeedConfigResult => {
  const input: Record<string, string> = {};
  for (const key of KEYS) {
    const value = env[key];
    if (value !== undefined) input[key] = value;
  }

  const errors: ConfigError[] = [];
  if (!validateSeedEnv(input)) {
    for (const error of validateSeedEnv.errors ?? []) {
      const missing = error.keyword === 'required' ? `/${String(error.params.missingProperty)}` : '';
      errors.push({ path: missing || error.instancePath, reason: error.message ?? 'invalid' });
    }
  }

  const redirectUris = (input.SEED_CLIENT_REDIRECT_URIS ?? '')
    .split(',')
    .map((uri) => uri.trim())
    .filter((uri) => uri !== '');
  if (input.SEED_CLIENT_REDIRECT_URIS !== undefined && input.SEED_CLIENT_REDIRECT_URIS !== '') {
    if (redirectUris.length === 0 || !redirectUris.every(checkRedirectUri)) {
      errors.push({
        path: '/SEED_CLIENT_REDIRECT_URIS',
        reason: 'must be absolute https (or http on localhost) URIs without fragment or wildcard',
      });
    }
  }

  // AUT-7 D4: ausente -> origen de la primera redirect URI (ya validada); vacía -> NULL.
  let homeUrl: string | null = null;
  if (input.SEED_APP_HOME_URL === undefined) {
    const first = redirectUris[0];
    if (first !== undefined && checkRedirectUri(first)) homeUrl = parseHomeUrl(`${new URL(first).origin}/`);
  } else if (input.SEED_APP_HOME_URL !== '') {
    homeUrl = parseHomeUrl(input.SEED_APP_HOME_URL);
    if (homeUrl === null) {
      errors.push({
        path: '/SEED_APP_HOME_URL',
        reason: 'must be an https URL (or http on localhost) without credentials, fragment or whitespace, up to 2048 chars',
      });
    }
  }

  // AUT-17 D3: ausente -> origen de la primera redirect URI (ya validada) + "/"; vacía -> ninguna.
  let postLogoutRedirectUris: string[] = [];
  if (input.SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS === undefined) {
    const first = redirectUris[0];
    if (first !== undefined && checkRedirectUri(first)) postLogoutRedirectUris = [`${new URL(first).origin}/`];
  } else {
    postLogoutRedirectUris = input.SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS.split(',')
      .map((uri) => uri.trim())
      .filter((uri) => uri !== '');
    if (!postLogoutRedirectUris.every(checkRedirectUri)) {
      errors.push({
        path: '/SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS',
        reason: 'must be absolute https (or http on localhost) URIs without fragment or wildcard',
      });
    }
  }

  const userEmail = normalizeEmail(input.SEED_USER_EMAIL ?? '');
  if (input.SEED_USER_EMAIL !== undefined && input.SEED_USER_EMAIL !== '' && !userEmail.includes('@')) {
    errors.push({ path: '/SEED_USER_EMAIL', reason: 'must be an email address' });
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    config: Object.freeze({
      tenantId: (input.SEED_TENANT_ID as string).toLowerCase(),
      tenantName: input.SEED_TENANT_NAME as string,
      appSlug: input.SEED_APP_SLUG as string,
      appName: input.SEED_APP_NAME as string,
      selfSignup: input.SEED_APP_SELF_SIGNUP === 'true',
      homeUrl,
      clientId: input.SEED_CLIENT_ID as string,
      redirectUris: Object.freeze([...new Set(redirectUris)]),
      postLogoutRedirectUris: Object.freeze([...new Set(postLogoutRedirectUris)]),
      userEmail,
      userPassword: input.SEED_USER_PASSWORD as string,
    }),
  };
};
