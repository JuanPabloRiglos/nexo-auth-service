-- Up Migration
-- Base del registro abierto desde la app (AUT-14 D1): marca por app, nombre de usuario,
-- tabla de desafíos de 6 dígitos y ampliación de scopes/actions de throttle y auditoría.

ALTER TABLE applications
  ADD COLUMN self_signup boolean NOT NULL DEFAULT false;

ALTER TABLE users
  ADD COLUMN display_name text,
  ADD CONSTRAINT users_display_name_check CHECK (
    display_name IS NULL OR char_length(btrim(display_name)) BETWEEN 1 AND 80
  );

CREATE TABLE signup_challenges (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  interaction_uid text NOT NULL,
  client_id text NOT NULL,
  application_id uuid NOT NULL REFERENCES applications (id),
  email_normalized text COLLATE "C" NOT NULL,
  code_hmac bytea NOT NULL,
  attempts smallint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  consumed_at timestamptz,
  superseded_at timestamptz,
  CONSTRAINT signup_challenges_interaction_uid_check CHECK (char_length(interaction_uid) BETWEEN 1 AND 128),
  CONSTRAINT signup_challenges_attempts_check CHECK (attempts BETWEEN 0 AND 5),
  CONSTRAINT signup_challenges_code_hmac_check CHECK (octet_length(code_hmac) = 32),
  CONSTRAINT signup_challenges_email_check CHECK (
    email_normalized = lower(email_normalized) AND char_length(email_normalized) <= 254
  ),
  CONSTRAINT signup_challenges_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT signup_challenges_consumed_check CHECK (consumed_at IS NULL OR verified_at IS NOT NULL)
);

CREATE UNIQUE INDEX signup_challenges_one_live_per_interaction_idx
  ON signup_challenges (interaction_uid)
  WHERE consumed_at IS NULL AND superseded_at IS NULL;

ALTER TABLE login_throttle DROP CONSTRAINT login_throttle_scope_check;
ALTER TABLE login_throttle ADD CONSTRAINT login_throttle_scope_check CHECK (
  scope IN (
    'login_email',
    'login_ip',
    'signup_email',
    'signup_ip',
    'signup_verify_ip',
    'signup_verify_email'
  )
);

ALTER TABLE audit_events DROP CONSTRAINT audit_events_action_check;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_action_check CHECK (
  action IN (
    'auth.login.succeeded',
    'auth.login.failed',
    'auth.signup.code_requested',
    'auth.signup.code_failed',
    'auth.signup.account_created',
    'auth.signup.app_linked'
  )
);

-- Down Migration
ALTER TABLE audit_events DROP CONSTRAINT audit_events_action_check;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_action_check CHECK (
  action IN ('auth.login.succeeded', 'auth.login.failed')
);

ALTER TABLE login_throttle DROP CONSTRAINT login_throttle_scope_check;
ALTER TABLE login_throttle ADD CONSTRAINT login_throttle_scope_check CHECK (
  scope IN ('login_email', 'login_ip')
);

DROP TABLE signup_challenges;

ALTER TABLE users DROP CONSTRAINT users_display_name_check;
ALTER TABLE users DROP COLUMN display_name;

ALTER TABLE applications DROP COLUMN self_signup;
