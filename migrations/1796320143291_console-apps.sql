-- Up Migration
-- AUT-22 D1 (AUTH-012): base de la Consola. Dueño de la app, estado "en pausa", último ingreso por app, índice por
-- client en oidc_payloads y las listas ampliadas de scopes de freno y acciones de auditoría (la única reescritura de
-- ambos CHECK en toda la épica: AUT-23 a AUT-28 usan lo que deja esta).
-- El down de `paused` falla con 23514 si hay apps en pausa, y el de la auditoría si hay filas con acciones nuevas
-- (tabla append-only): es esperable, igual que en AUT-21 D0.
ALTER TABLE applications ADD COLUMN owner_user_id uuid NULL REFERENCES users (id);
CREATE INDEX applications_owner_user_id_idx ON applications (owner_user_id) WHERE owner_user_id IS NOT NULL;

ALTER TABLE applications DROP CONSTRAINT applications_status_check;
ALTER TABLE applications ADD CONSTRAINT applications_status_check CHECK (status IN ('active', 'paused', 'suspended'));

ALTER TABLE application_accesses ADD COLUMN last_login_at timestamptz NULL;

-- Búsqueda de Grants, codes y tokens de un client (revocación y tope de la consola) sin recorrer toda la tabla.
CREATE INDEX oidc_payloads_client_id_idx ON oidc_payloads ((payload->>'clientId'));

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
    'auth.access.self_granted'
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
    'signup_verify_email'
  )
);

DROP INDEX oidc_payloads_client_id_idx;
ALTER TABLE application_accesses DROP COLUMN last_login_at;

ALTER TABLE applications DROP CONSTRAINT applications_status_check;
ALTER TABLE applications ADD CONSTRAINT applications_status_check CHECK (status IN ('active', 'suspended'));

DROP INDEX applications_owner_user_id_idx;
ALTER TABLE applications DROP COLUMN owner_user_id;
