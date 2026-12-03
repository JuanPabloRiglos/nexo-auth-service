-- Up Migration
-- Rate limit del login (AUT-8, D1/D2): GCRA con una fila por clave. `tat` es el "theoretical
-- arrival time" (lo pone la app, no now() de SQL). `key_hash` es el SHA-256 del email
-- normalizado o de la IP (nunca el valor en claro). Sin índice de `tat`: entra con el job de
-- limpieza de S2.

CREATE TABLE login_throttle (
  scope text NOT NULL,
  key_hash bytea NOT NULL,
  tat timestamptz NOT NULL,
  CONSTRAINT login_throttle_pkey PRIMARY KEY (scope, key_hash),
  CONSTRAINT login_throttle_scope_check CHECK (scope IN ('login_email', 'login_ip')),
  CONSTRAINT login_throttle_key_hash_check CHECK (octet_length(key_hash) = 32)
);

-- Down Migration
DROP TABLE login_throttle;
