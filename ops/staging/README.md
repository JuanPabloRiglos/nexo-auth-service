# Staging local (AUT-30)

Corre Auth, Portal, Postgres, Mailpit y Caddy juntos en la máquina, con la misma topología y configuración que producción
(Caddy delante con TLS, `NODE_ENV=production`, imágenes inmutables, `nexo_auth_app` sin permisos de DDL). Proyecto compose
`nexo-staging`; convive con el proxy de desarrollo (`ops/local-proxy`, puerto 443) porque usa otro puerto.

| Qué | Dónde |
|---|---|
| Sitio (Auth + Portal) | `https://auth.localhost:8443` (Caddy, CA interna; `127.0.0.1:8443`) |
| Bandeja de correo (Mailpit) | `http://127.0.0.1:8026` |
| Postgres (seed y backups desde el host) | `127.0.0.1:5439` |
| Red | `172.29.10.0/24`, gateway `172.29.10.1`, Caddy `172.29.10.10` (la IP de `TRUSTED_PROXIES`) |

## Uso

```sh
docker build -t nexo-auth-service:local .         # o `pnpm verify`; la imagen del Portal sale de `pnpm verify` en nexo-auth-portal (AUP-25)
pnpm staging:up      # verifica las imágenes, genera los archivos de entorno si faltan y levanta todo (db -> migrate -> setup -> auth -> caddy)
pnpm staging:seed    # usuario, app y client de prueba (SEED_* del archivo solo-host); imprime SEED_CLIENT_SECRET una sola vez
pnpm staging:smoke   # AC6 de AUT-30: discovery, Portal con CSP/HSTS, salud oculta, sin puertos, cookies Secure, logout, IP auditada;
                     # AUT-33: la limpieza corre como nexo_auth_app sin errores y la app no borra auditoría ni escribe pgmigrations
pnpm staging:down    # baja los contenedores y conserva los volúmenes; `node ops/staging/cli.ts reset` también los borra
```

Integración del Portal contra este staging (AUP-25), desde `nexo-auth-portal`, con `E2E_AUTH_EMAIL` y `E2E_AUTH_PASSWORD`
tomados de `SEED_USER_EMAIL`/`SEED_USER_PASSWORD` de `ops/staging/.env.host` (no los copies a ningún lado):

```sh
E2E_BASE_URL=https://auth.localhost:8443 E2E_MAILPIT_URL=http://127.0.0.1:8026 pnpm e2e:integracion login.spec.ts registro.spec.ts
```

## Piezas

- `compose.yaml`: `db` (Postgres 18, `initdb.sh` aplica `ops/db/roles.sql` y `grants.sql`), `mail`, `migrate` y `setup` (misma
  imagen y mismo entorno que `auth`, se corren una vez), `auth`, `portal` y `caddy`. `auth` y `portal`: `read_only`, `tmpfs /tmp`,
  `cap_drop: ALL`, `no-new-privileges`, sin puertos publicados. `MAIL_DELIVERY=sandbox`: nunca sale correo a personas reales.
- `Caddyfile`: la plantilla de producción (AUTH-013 d6). Cambian solo `PUBLIC_HOST`, `HTTPS_PORT`, `CADDY_TLS` y `HSTS_MAX_AGE`.
- `generate-env.ts`: crea cuatro archivos de entorno (ignorados por git, secretos nuevos, nunca imprime valores) solo si no existen, con mínimo
  privilegio: `.env.staging` (interpolación y contenedor `db`: contraseñas de postgres y de los roles), `.env.auth` (config del servicio: auth,
  setup y migrate), `.env.migrate` (solo migrate: `MIGRATIONS_DATABASE_URL`) y `.env.host` (solo el host: seed y smoke; ningún contenedor lo carga).
  El smoke falla si el entorno de auth, setup o portal trae esas credenciales. `node ops/staging/cli.ts reset` borra volúmenes y archivos.
  Si los archivos ya existen pero les falta una clave que se sumó después y que no depende de la base (p. ej. `PII_HASH_KEY`, AUT-32),
  `staging:up` la agrega al final y nombra la clave (AUT-33); si falta una contraseña o una URL de base, pide `reset`.
- `cli.ts`, `seed.ts`, `smoke.ts`: los comandos de arriba.

## Límites por IP

Todo el tráfico del staging llega desde la misma IP (el gateway de Docker), por eso `compose.yaml` sube `LOGIN_IP_LIMIT`,
`SIGNUP_IP_LIMIT`, `SIGNUP_VERIFY_IP_LIMIT`, `RECOVERY_IP_LIMIT`, `RECOVERY_VERIFY_IP_LIMIT` y `REQUEST_LIMIT_PER_MIN`. Los límites por email no se tocan: si repetís logins del
mismo usuario más de 5 veces en 15 minutos, da 429 (el smoke limpia `login_throttle` antes de correr).

## Un staging viejo (AUT-33)

- **Creado antes de AUT-32:** al archivo de auth le faltaba `PII_HASH_KEY` y `auth` no arrancaba. `pnpm staging:up` ya la agrega sola.
- **Creado antes del hardening (`grants.sql` endurecido):** no hace falta reinicializar. `migrate` aplica
  `1796320143294_audit-purge-function`, que revoca `DELETE` de `audit_events` y la escritura de `pgmigrations` y le da `EXECUTE` de
  `purge_audit_events` al rol de la app; el smoke lo comprueba. Lo único que no tiene es el default privilege de funciones de
  `grants.sql` (para funciones futuras); para dejarlo igual a uno nuevo, con el staging arriba:
  `docker exec nexo-staging-db-1 sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d nexo_auth -v db=nexo_auth -v owner=nexo_auth_owner -v app=nexo_auth_app -f /opt/nexo-db/grants.sql'`.
- **El volumen y los archivos no coinciden** (`migrate` falla con `28P01`): el volumen `nexo-staging_nexo_staging_pgdata` es uno
  solo por máquina y lo comparten todos los worktrees; si lo creó otro worktree, las contraseñas son las de sus archivos. Sin
  borrar nada, con el staging levantado desde ESTE checkout,
  `docker exec nexo-staging-db-1 sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -f /opt/nexo-db/roles.sql'`
  rota las de los dos roles a las de estos archivos. El usuario sembrado conserva la contraseña del otro worktree (el seed no la
  pisa) y el chequeo de login real del smoke da 401: para eso, y para empezar de cero, `node ops/staging/cli.ts reset` (borra la
  base y los certificados del staging) y `pnpm staging:up && pnpm staging:seed`.
