-- Up Migration
-- Hardening de seguridad (hallazgos B2 y B3 de docs/seguridad/2026-12-10-pruebas-seguridad.md).
--
-- B2: el rol de la app ya no borra `audit_events` directamente. La retención (AUT-32) pasa por esta función del dueño:
-- SECURITY DEFINER, `search_path` fijo y piso FIJO de 7 días (el mínimo de AUDIT_RETENTION_DAYS) calculado con el reloj de la
-- base: el llamador puede pedir un corte más viejo, nunca uno más nuevo. La retención real (90 por defecto) la decide el
-- llamador: con la credencial de la app se pueden borrar los días 8 a 90, pero no el rastro de los últimos 7 días.
-- EXECUTE: fuera de PUBLIC; grants.sql se lo da al rol de la app (default privileges y re-corridas).
CREATE FUNCTION purge_audit_events(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  v_cutoff timestamptz;
  v_deleted integer;
BEGIN
  IF p_before IS NULL OR p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'purge_audit_events: p_before y p_limit son obligatorios (p_limit >= 1)' USING ERRCODE = '22023';
  END IF;
  v_cutoff := least(p_before, now() - interval '7 days');
  WITH doomed AS (
    SELECT ctid FROM public.audit_events WHERE occurred_at < v_cutoff LIMIT least(p_limit, 10000)
  )
  DELETE FROM public.audit_events a USING doomed d WHERE a.ctid = d.ctid;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
REVOKE EXECUTE ON FUNCTION purge_audit_events(timestamptz, integer) FROM PUBLIC;

-- Quita los permisos que los default privileges de grants.sql le dieron al rol de la app (u otro) antes de que existieran las
-- tablas: grants.sql corre ANTES de migrar, así que su REVOKE no las alcanza en una base nueva. No nombra al rol: revoca a todo
-- grantee que no sea el dueño de la tabla.
--   audit_events: DELETE (B2).   pgmigrations: INSERT/UPDATE/DELETE (B3; el servicio solo la lee, /readyz).
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT c.relname, a.privilege_type, g.rolname
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    JOIN pg_roles g ON g.oid = a.grantee
    WHERE c.relnamespace = 'public'::regnamespace
      AND a.grantee <> c.relowner
      AND ((c.relname = 'audit_events' AND a.privilege_type = 'DELETE')
        OR (c.relname = 'pgmigrations' AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE')))
  LOOP
    EXECUTE format('REVOKE %s ON public.%I FROM %I', r.privilege_type, r.relname, r.rolname);
  END LOOP;

  -- EXECUTE de la función de purga para el rol (o roles) de la app, sin nombrarlo: todo grantee distinto del dueño que tenga
  -- INSERT sobre audit_events. Así un upgrade con un grants.sql viejo (sin la línea de default privileges de funciones) no deja
  -- la retención rota; las bases nuevas lo reciben también por grants.sql. Excluye PUBLIC (grantee 0: no está en pg_roles).
  FOR r IN
    SELECT DISTINCT g.rolname
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    JOIN pg_roles g ON g.oid = a.grantee
    WHERE c.oid = 'public.audit_events'::regclass
      AND a.privilege_type = 'INSERT'
      AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.purge_audit_events(timestamptz, integer) TO %I', r.rolname);
  END LOOP;
END;
$$;

-- Down Migration
-- No restaura los permisos revocados (no se sabe a quién): si hiciera falta, grants.sql los vuelve a dar.
DROP FUNCTION purge_audit_events(timestamptz, integer);
