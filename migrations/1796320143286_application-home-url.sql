-- Up Migration
-- AUT-7 D3: URL pública de la portada de cada app ("Volver a {App}" en el Portal). Nullable: la
-- carga quien administra (hoy el seed). El CHECK es la primera barrera; la regla fina (https, o
-- http solo a loopback, sin credenciales ni fragment) vive en src/access/home-url.ts.

ALTER TABLE applications
  ADD COLUMN home_url text,
  ADD CONSTRAINT applications_home_url_check CHECK (
    home_url IS NULL OR (char_length(home_url) <= 2048 AND home_url ~ '^https?://[^[:space:]]+$')
  );

-- Down Migration
ALTER TABLE applications
  DROP CONSTRAINT applications_home_url_check,
  DROP COLUMN home_url;
