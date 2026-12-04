-- Up Migration
-- AUT-21 D0: acción de auditoría `auth.access.self_granted` (alta silenciosa en una app abierta).
-- Sin esto el INSERT da 23514, la transacción hace rollback y la persona recibe 500 en vez de entrar.
-- El down falla con 23514 si ya hay filas con la acción nueva (tabla append-only): es esperable.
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
    'auth.access.self_granted'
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
    'auth.user.reactivated'
  )
);
