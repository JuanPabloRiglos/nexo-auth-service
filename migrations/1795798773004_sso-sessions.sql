-- Up Migration
-- Sesión central (T5 de AUT-6, data-model-mvp.md). `oidc_session_uid` es el `Session.uid` de la
-- librería (estable a través del login). Las 8 h absolutas y los 30 min de inactividad son
-- constantes de la aplicación, no del schema; los tiempos los pone la app, no `now()` de SQL.

CREATE TABLE sso_sessions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id uuid NOT NULL REFERENCES users (id),
  oidc_session_uid text NOT NULL,
  auth_time timestamptz NOT NULL,
  security_version integer NOT NULL,
  created_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoke_reason text,
  CONSTRAINT sso_sessions_absolute_after_created_check CHECK (absolute_expires_at > created_at),
  CONSTRAINT sso_sessions_revoke_reason_check CHECK (
    revoke_reason IS NULL OR revoke_reason IN ('expired', 'reauthenticated', 'logout', 'security_version')
  )
);
CREATE UNIQUE INDEX sso_sessions_active_uid_key ON sso_sessions (oidc_session_uid) WHERE revoked_at IS NULL;
CREATE INDEX sso_sessions_active_user_idx ON sso_sessions (user_id) WHERE revoked_at IS NULL;

-- Down Migration
DROP TABLE sso_sessions;
