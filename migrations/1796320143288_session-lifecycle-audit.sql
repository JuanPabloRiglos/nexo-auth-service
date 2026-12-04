-- Up Migration
-- AUT-16 D10: acciones de auditoría de toda la épica "Sesión que dura y se cierra bien" (AUT-16, AUT-18, AUT-20).
-- Se reescribe el CHECK una sola vez con la lista vigente más las cuatro nuevas, para que cada issue no pise al otro.
-- El down falla con 23514 si ya hay filas con las acciones nuevas (tabla append-only): es esperable.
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

-- Down Migration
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
