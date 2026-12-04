-- Up Migration
-- AUT-17 D1: URIs a las que la persona vuelve después del logout (post_logout_redirect_uri).
-- Espejo de oauth_redirect_uris: salen de la base, no de config. Comparación exacta (la hace la librería).

CREATE TABLE oauth_post_logout_redirect_uris (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  oauth_client_id uuid NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
  post_logout_redirect_uri text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT oauth_post_logout_redirect_uris_client_uri_key UNIQUE (oauth_client_id, post_logout_redirect_uri)
);

-- Down Migration
DROP TABLE oauth_post_logout_redirect_uris;
