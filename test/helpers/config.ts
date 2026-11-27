import { loadConfig, type AuthConfig, type Env } from '../../src/shared/config.ts';

export const BASE_ENV: Env = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://u:p@127.0.0.1:5437/db',
};

// Arma una config válida o falla fuerte: los tests de config usan `loadConfig` directo.
export const buildTestConfig = (env: Env = {}): AuthConfig => {
  const result = loadConfig({ ...BASE_ENV, ...env });
  if (!result.ok) throw new Error(`config de test inválida: ${JSON.stringify(result.errors)}`);
  return result.config;
};
