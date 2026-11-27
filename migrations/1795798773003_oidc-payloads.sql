-- Up Migration
-- Adapter de oidc-provider (T4 de AUT-6, D2 del spike): una tabla única JSONB.
-- El id que da la librería (code, cookie de sesión, token) NUNCA se guarda en claro: solo su
-- SHA-256 (invariante 5). El adapter además saca `jti` del payload. `Client` no vive acá: sale
-- de oauth_clients. `expires_at` solo sirve para limpieza; la expiración la juzga la librería.

CREATE TABLE oidc_payloads (
  kind text NOT NULL,
  id_hash bytea NOT NULL,
  payload jsonb NOT NULL,
  grant_id text,
  uid text,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CONSTRAINT oidc_payloads_pkey PRIMARY KEY (kind, id_hash),
  CONSTRAINT oidc_payloads_id_hash_length_check CHECK (octet_length(id_hash) = 32),
  CONSTRAINT oidc_payloads_kind_check CHECK (
    kind IN ('Session', 'Interaction', 'Grant', 'AuthorizationCode', 'AccessToken', 'RefreshToken', 'ReplayDetection')
  )
);
CREATE UNIQUE INDEX oidc_payloads_kind_uid_key ON oidc_payloads (kind, uid) WHERE uid IS NOT NULL;
CREATE INDEX oidc_payloads_grant_id_idx ON oidc_payloads (grant_id) WHERE grant_id IS NOT NULL;
CREATE INDEX oidc_payloads_expires_at_idx ON oidc_payloads (expires_at);

-- Down Migration
DROP TABLE oidc_payloads;
