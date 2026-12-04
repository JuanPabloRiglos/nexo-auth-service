-- Up Migration
-- AUT-18 D2: la cuenta pasa a una columna de `oidc_payloads` para poder revocar todo lo de una persona al suspenderla.
-- Session, Grant, AuthorizationCode, AccessToken y RefreshToken llevan `accountId` en la raíz del payload; la Interaction
-- lo lleva en `session` (había sesión) o en `result.login` (el login ya se resolvió). ReplayDetection y similares: NULL.
ALTER TABLE oidc_payloads ADD COLUMN account_id text;

UPDATE oidc_payloads
SET account_id = COALESCE(
  payload->>'accountId',
  payload->'result'->'login'->>'accountId',
  payload->'session'->>'accountId'
);

CREATE INDEX oidc_payloads_account_id_idx ON oidc_payloads (account_id) WHERE account_id IS NOT NULL;

-- Down Migration
DROP INDEX oidc_payloads_account_id_idx;
ALTER TABLE oidc_payloads DROP COLUMN account_id;
