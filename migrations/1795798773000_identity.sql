-- Up Migration
-- Identidad global (AUTH-009, data-model-mvp.md): usuarios, emails y credenciales.
-- Los IDs son uuidv7 (nativo en PostgreSQL 18).

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  status text NOT NULL DEFAULT 'active',
  security_version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  CONSTRAINT users_status_check CHECK (status IN ('active', 'suspended'))
);

-- email_normalized: COLLATE "C" compara por bytes (sin depender del locale). Con "C", lower()
-- solo baja ASCII: el CHECK garantiza minúsculas ASCII y la baja Unicode la hace la
-- aplicación (normalizeEmail).
CREATE TABLE user_emails (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id uuid NOT NULL REFERENCES users (id),
  email_normalized text COLLATE "C" NOT NULL,
  verified_at timestamptz,
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_emails_email_normalized_key UNIQUE (email_normalized),
  CONSTRAINT user_emails_email_lowercase_check CHECK (email_normalized = lower(email_normalized))
);
CREATE INDEX user_emails_user_id_idx ON user_emails (user_id);
CREATE UNIQUE INDEX user_emails_one_primary_per_user_idx ON user_emails (user_id) WHERE is_primary;

CREATE TABLE credentials (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id uuid NOT NULL REFERENCES users (id),
  kind text NOT NULL,
  secret_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  CONSTRAINT credentials_kind_check CHECK (kind IN ('password'))
);
CREATE UNIQUE INDEX credentials_one_active_password_per_user_idx
  ON credentials (user_id) WHERE kind = 'password' AND disabled_at IS NULL;

-- Down Migration
DROP TABLE credentials;
DROP TABLE user_emails;
DROP TABLE users;
