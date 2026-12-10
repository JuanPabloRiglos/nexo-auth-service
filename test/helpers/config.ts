import { generateDevKeys } from '../../src/cli/dev-keys.ts';
import { loadConfig, type AuthConfig, type Env } from '../../src/shared/config.ts';

const devKeys = generateDevKeys();

export const BASE_ENV: Env = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://u:p@127.0.0.1:5437/db',
  OIDC_ISSUER: 'http://127.0.0.1:3100/oidc',
  OIDC_JWKS: devKeys.jwks,
  OIDC_COOKIE_KEYS: devKeys.cookieKeys,
  MAIL_SMTP_URL: 'smtp://127.0.0.1:1025',
  MAIL_FROM: 'Nexo <no-reply@nexo.localhost>',
  SIGNUP_CODE_KEY: devKeys.signupCodeKey,
  PII_HASH_KEY: devKeys.piiHashKey,
};

// Arma una config válida o falla fuerte: los tests de config usan `loadConfig` directo.
export const buildTestConfig = (env: Env = {}): AuthConfig => {
  const result = loadConfig({ ...BASE_ENV, ...env });
  if (!result.ok) throw new Error(`config de test inválida: ${JSON.stringify(result.errors)}`);
  return result.config;
};
