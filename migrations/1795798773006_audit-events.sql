-- Up Migration
-- Auditoría append-only (AUT-8, D8, data-model-mvp.md). `occurred_at` lo pone la app. Los users
-- no se borran físicamente (se suspenden): la FK es RESTRICT. Nunca se guarda el password, el
-- email en claro, una cookie ni el interactionId; la metadata es chica y siempre un objeto.
-- `DELETE` queda abierto para la retención de AUT-13.

CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  occurred_at timestamptz NOT NULL,
  action text NOT NULL,
  actor_user_id uuid,
  tenant_id uuid,
  request_id text NOT NULL,
  ip inet,
  metadata jsonb NOT NULL,
  CONSTRAINT audit_events_action_check CHECK (action IN ('auth.login.succeeded', 'auth.login.failed')),
  CONSTRAINT audit_events_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT audit_events_metadata_object_check CHECK (jsonb_typeof(metadata) = 'object'),
  CONSTRAINT audit_events_metadata_size_check CHECK (octet_length(metadata::text) <= 2048)
);
CREATE INDEX audit_events_occurred_at_idx ON audit_events (occurred_at);
CREATE INDEX audit_events_actor_idx ON audit_events (actor_user_id, occurred_at);

CREATE FUNCTION audit_events_reject_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_reject_update();

-- Down Migration
DROP TABLE audit_events;
DROP FUNCTION audit_events_reject_update();
