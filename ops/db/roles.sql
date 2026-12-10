-- Roles de base de NEXO Auth (AUT-30 D5). Nivel CLUSTER, idempotente: crea los roles si faltan y SIEMPRE fija sus
-- contraseñas, así que volver a correrlo las rota.
--
--   nexo_auth_owner  dueño de la base y del esquema: el único que migra (db:migrate:deploy). Nunca lo usa el servicio.
--   nexo_auth_app    el que usa el servicio: solo SELECT/INSERT/UPDATE/DELETE (los permisos van en grants.sql).
--
-- Las contraseñas llegan por el ENTORNO de psql (\getenv), nunca por `-v` (quedarían en argv y en la lista de procesos):
--   NEXO_AUTH_OWNER_PASSWORD=... NEXO_AUTH_APP_PASSWORD=... psql -v ON_ERROR_STOP=1 -d postgres -f ops/db/roles.sql
-- Requiere psql 15+ (\getenv) y un rol que pueda CREATE ROLE. Solo contra un Postgres LOCAL (el compose de desarrollo, el
-- de staging o el drill de restauración): quien lo corre en un test o en un script verifica que el host sea loopback.
\set ON_ERROR_STOP on

\getenv owner_password NEXO_AUTH_OWNER_PASSWORD
\getenv app_password NEXO_AUTH_APP_PASSWORD

-- Sin contraseña (variable ausente o vacía) no se sigue: un `PASSWORD ''` dejaría el rol sin contraseña. Primero se mira
-- si están definidas (si no, `:'x'` rompería con un error que cita el SQL) y recién después si están vacías.
\if :{?owner_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'roles.sql: falta NEXO_AUTH_OWNER_PASSWORD en el entorno'; END $$;
\endif
\if :{?app_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'roles.sql: falta NEXO_AUTH_APP_PASSWORD en el entorno'; END $$;
\endif
SELECT (:'owner_password' = '' OR :'app_password' = '') AS faltan_contrasenas \gset
\if :faltan_contrasenas
  DO $$ BEGIN RAISE EXCEPTION 'roles.sql: NEXO_AUTH_OWNER_PASSWORD y NEXO_AUTH_APP_PASSWORD no pueden estar vacías'; END $$;
\endif

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'nexo_auth_owner') THEN
    CREATE ROLE nexo_auth_owner LOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'nexo_auth_app') THEN
    CREATE ROLE nexo_auth_app LOGIN;
  END IF;
END
$$;

-- Fuera del DO: dentro de un bloque $$ psql no interpola variables.
ALTER ROLE nexo_auth_owner PASSWORD :'owner_password';
ALTER ROLE nexo_auth_app PASSWORD :'app_password';
