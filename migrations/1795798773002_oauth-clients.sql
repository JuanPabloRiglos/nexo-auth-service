-- Up Migration
-- Clients OAuth (D1 de AUT-5): el secreto se guarda como SHA-256 (bytea de 32 bytes), nunca en
-- claro. Un client confidencial exige hash.

CREATE TABLE oauth_clients (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  application_id uuid NOT NULL REFERENCES applications (id),
  client_id text NOT NULL,
  client_type text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  secret_hash bytea,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT oauth_clients_client_id_key UNIQUE (client_id),
  CONSTRAINT oauth_clients_status_check CHECK (status IN ('active', 'suspended')),
  CONSTRAINT oauth_clients_client_type_check CHECK (client_type IN ('confidential', 'public')),
  CONSTRAINT oauth_clients_confidential_secret_check
    CHECK (client_type <> 'confidential' OR secret_hash IS NOT NULL),
  CONSTRAINT oauth_clients_secret_hash_length_check
    CHECK (secret_hash IS NULL OR octet_length(secret_hash) = 32)
);
CREATE INDEX oauth_clients_application_id_idx ON oauth_clients (application_id);

CREATE TABLE oauth_redirect_uris (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  oauth_client_id uuid NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT oauth_redirect_uris_client_uri_key UNIQUE (oauth_client_id, redirect_uri)
);

-- Down Migration
DROP TABLE oauth_redirect_uris;
DROP TABLE oauth_clients;
