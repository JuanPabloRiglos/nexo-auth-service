-- Up Migration
-- AUT-29 D1 (FR-09): recuperación de contraseña por email. Tabla de tokens (solo el SHA-256, nunca el token), scopes de
-- freno nuevos y acciones de auditoría nuevas. Es la ÚNICA reescritura de ambos CHECK de la tanda "Auth listo para
-- producción": suma también `ops.restore.revoked` y `auth.credential.locked`, que usa AUT-31 (sin migración propia).
-- El down falla con 23514 si hay filas de auditoría o de freno con lo nuevo (append-only): es esperable, como AUT-22 D1.
CREATE TABLE password_recovery_tokens (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id uuid NOT NULL REFERENCES users (id),
  token_hash bytea NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  invalidated_at timestamptz,
  CONSTRAINT password_recovery_tokens_token_hash_key UNIQUE (token_hash),
  CONSTRAINT password_recovery_tokens_token_hash_check CHECK (octet_length(token_hash) = 32),
  CONSTRAINT password_recovery_tokens_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT password_recovery_tokens_one_end_check CHECK (NOT (consumed_at IS NOT NULL AND invalidated_at IS NOT NULL))
);

-- "Vivo" = sin consumir ni invalidar (no mira expires_at: un índice no puede usar now()). Un solo token vivo por persona.
CREATE UNIQUE INDEX password_recovery_tokens_one_live_per_user_idx
  ON password_recovery_tokens (user_id)
  WHERE consumed_at IS NULL AND invalidated_at IS NULL;

-- Limpieza por vencimiento (AUT-32).
CREATE INDEX password_recovery_tokens_expires_at_idx ON password_recovery_tokens (expires_at);

ALTER TABLE login_throttle DROP CONSTRAINT login_throttle_scope_check;
ALTER TABLE login_throttle ADD CONSTRAINT login_throttle_scope_check CHECK (
  scope IN (
    'login_email',
    'login_ip',
    'signup_email',
    'signup_ip',
    'signup_verify_ip',
    'signup_verify_email',
    'account_write',
    'app_create',
    'recovery_ip',
    'recovery_email',
    'recovery_verify_ip'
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
    'auth.signup.app_linked',
    'auth.refresh.reuse_detected',
    'auth.logout',
    'auth.user.suspended',
    'auth.user.reactivated',
    'auth.access.self_granted',
    'app.created',
    'app.updated',
    'app.secret_rotated',
    'app.paused',
    'app.resumed',
    'app.deleted',
    'app.suspended',
    'app.unsuspended',
    'app.owner_assigned',
    'app.person.blocked',
    'app.person.reactivated',
    'auth.recovery.requested',
    'auth.recovery.completed',
    'auth.recovery.failed',
    'ops.restore.revoked',
    'auth.credential.locked'
  )
);

-- Down Migration
ALTER TABLE audit_events DROP CONSTRAINT audit_events_action_check;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_action_check CHECK (
  action IN (
    'auth.login.succeeded',
    'auth.login.failed',
    'auth.signup.code_requested',
    'auth.signup.code_failed',
    'auth.signup.account_created',
    'auth.signup.app_linked',
    'auth.refresh.reuse_detected',
    'auth.logout',
    'auth.user.suspended',
    'auth.user.reactivated',
    'auth.access.self_granted',
    'app.created',
    'app.updated',
    'app.secret_rotated',
    'app.paused',
    'app.resumed',
    'app.deleted',
    'app.suspended',
    'app.unsuspended',
    'app.owner_assigned',
    'app.person.blocked',
    'app.person.reactivated'
  )
);

ALTER TABLE login_throttle DROP CONSTRAINT login_throttle_scope_check;
ALTER TABLE login_throttle ADD CONSTRAINT login_throttle_scope_check CHECK (
  scope IN (
    'login_email',
    'login_ip',
    'signup_email',
    'signup_ip',
    'signup_verify_ip',
    'signup_verify_email',
    'account_write',
    'app_create'
  )
);

DROP TABLE password_recovery_tokens;
