import pg from 'pg';

export const DATABASE_URL = process.env.SPIKE_DATABASE_URL ?? 'postgres://spike:spike@127.0.0.1:55432/spike';

// Schema del spike: descartable. El schema real es el de data-model-mvp.md (decision D2).
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS oidc_payloads (
  kind        text        NOT NULL,
  id          text        NOT NULL,
  payload     jsonb       NOT NULL,
  grant_id    text,
  uid         text,
  user_code   text,
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  PRIMARY KEY (kind, id)
);
CREATE INDEX IF NOT EXISTS oidc_payloads_grant_idx ON oidc_payloads (grant_id) WHERE grant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS oidc_payloads_uid_idx ON oidc_payloads (kind, uid) WHERE uid IS NOT NULL;
CREATE INDEX IF NOT EXISTS oidc_payloads_user_code_idx ON oidc_payloads (kind, user_code) WHERE user_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS spike_accounts (
  id        text PRIMARY KEY,
  email     text NOT NULL UNIQUE,
  suspended boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS spike_app_access (
  account_id text NOT NULL,
  client_id  text NOT NULL,
  PRIMARY KEY (account_id, client_id)
);
-- Sesion central (sso_sessions) del spike: idle 30 min vive en NUESTRO codigo (Q10b).
CREATE TABLE IF NOT EXISTS spike_sso_sessions (
  session_uid  text PRIMARY KEY,
  account_id   text NOT NULL,
  created_at   timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL
);
`;

export function createPool(): pg.Pool {
  return new pg.Pool({ connectionString: DATABASE_URL, max: 10 });
}
