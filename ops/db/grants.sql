-- Permisos de UNA base de NEXO Auth (AUT-30 D5). Idempotente. Se aplica a cada base nueva, también a una restaurada:
-- los default privileges son por base y `pg_restore --no-privileges` descarta los GRANT.
--
--   psql -v ON_ERROR_STOP=1 -d <db> -v db=<db> -v owner=nexo_auth_owner -v app=nexo_auth_app -f ops/db/grants.sql
--
-- Lo corre un superusuario (o el dueño actual de la base) conectado a <db>. Antes de migrar: las tablas que cree el
-- owner heredan los permisos del app por ALTER DEFAULT PRIVILEGES.
\set ON_ERROR_STOP on

ALTER DATABASE :"db" OWNER TO :"owner";
ALTER SCHEMA public OWNER TO :"owner";
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

GRANT CONNECT ON DATABASE :"db" TO :"app";
GRANT USAGE ON SCHEMA public TO :"app";

-- Lo que el owner cree de acá en adelante (migraciones).
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner" IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app";
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner" IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO :"app";

-- Lo que ya exista (base restaurada o migrada antes).
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app";
