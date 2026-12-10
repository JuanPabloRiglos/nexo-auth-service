import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';

// Claves de firma y de cookies para desarrollo y tests (T9). Las claves reales de producción
// viven en el secret manager; esta función solo existe para no hardcodear nada en el repo.
export type DevKeys = { jwks: string; cookieKeys: string; signupCodeKey: string; piiHashKey: string };

export const generateDevKeys = (): DevKeys => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  const keys = [{ ...jwk, kid: `dev-${randomUUID()}`, use: 'sig', alg: 'ES256' }];
  return {
    jwks: JSON.stringify({ keys }),
    cookieKeys: randomBytes(32).toString('base64url'),
    signupCodeKey: randomBytes(32).toString('base64url'),
    piiHashKey: randomBytes(32).toString('base64url'),
  };
};

// `pnpm keys:dev` imprime las líneas para pegar en el archivo de entorno local.
if (import.meta.main) {
  const keys = generateDevKeys();
  process.stdout.write(
    `OIDC_JWKS=${keys.jwks}\nOIDC_COOKIE_KEYS=${keys.cookieKeys}\nSIGNUP_CODE_KEY=${keys.signupCodeKey}\nPII_HASH_KEY=${keys.piiHashKey}\n`,
  );
}
