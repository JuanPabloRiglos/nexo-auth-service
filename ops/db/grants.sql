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
-- Funciones (purge_audit_events, creada por la migración): el app las ejecuta; PUBLIC no (la migración le revoca el EXECUTE).
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner" IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO :"app";

-- Lo que ya exista (base restaurada o migrada antes).
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app";

-- Hardening (hallazgos B2 y B3 de docs/seguridad/2026-12-10-pruebas-seguridad.md): lo anterior le dio DML a todo. La app no
-- borra auditoría (la retención pasa por purge_audit_events, SECURITY DEFINER del dueño) ni escribe el historial de migraciones
-- (solo lo lee, /readyz). Si las tablas aún no existen (base nueva: este script corre ANTES de migrar), la migración
-- 1796320143294 hace el mismo REVOKE; si ya existen (re-correrlo, base restaurada) se hace acá.
SELECT to_regclass('public.audit_events') IS NOT NULL AS has_audit, to_regclass('public.pgmigrations') IS NOT NULL AS has_migrations \gset
\if :has_audit
  REVOKE DELETE ON public.audit_events FROM :"app";
\endif
\if :has_migrations
  REVOKE INSERT, UPDATE, DELETE ON public.pgmigrations FROM :"app";
\endif
-- La función de purga: EXECUTE solo para el app (re-corridas y restore con --no-privileges, que descarta los GRANT/REVOKE).
SELECT to_regprocedure('public.purge_audit_events(timestamptz,integer)') IS NOT NULL AS has_purge \gset
\if :has_purge
  REVOKE EXECUTE ON FUNCTION public.purge_audit_events(timestamptz, integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION public.purge_audit_events(timestamptz, integer) TO :"app";
\endif
