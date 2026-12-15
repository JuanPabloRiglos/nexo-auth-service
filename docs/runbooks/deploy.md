# Runbook de despliegue de nexo-auth-service (AUT-30)

Auth y el Portal se despliegan como **imágenes inmutables** (`nexo-auth-service:<sha>` y `nexo-auth-portal:<sha>`) que solo
cambian por configuración de entorno. Lo probamos todo junto en local con `ops/staging/` (ver su README) antes de subir.
Todavía no hay servidor: lo marcado como "al subir" se completa cuando exista. En el servidor se levanta con
`ops/prod/compose.yaml` (AUT-33, guía en `ops/prod/README.md`): sin Caddy ni Mailpit propios, detrás del Caddy de entrada
compartido (red externa `edge`, `172.30.0.2`) y con un archivo de entorno por contenedor en `/etc/nexo/`.

## a) Variables de entorno

El catálogo completo, con reglas y defaults, está en `.env.example`. Las que cambian el comportamiento de despliegue:

| Variable | Producción |
|---|---|
| `NODE_ENV` | `production` |
| `HOST` / `PORT` | `0.0.0.0` / `3100` (la imagen escucha en todas las interfaces, detrás de Caddy) |
| `TRUSTED_PROXIES` | La IP fija del edge (Caddy): `172.30.0.2`, fijada en `ops/prod/compose.yaml`. Obligatoria si `HOST` no es loopback; nunca la subred |
| `OIDC_ISSUER` | `https://<dominio>/oidc` |
| `OIDC_JWKS`, `OIDC_COOKIE_KEYS`, `SIGNUP_CODE_KEY`, `PII_HASH_KEY` | Del gestor de secretos del host, generadas para ese entorno (`pnpm keys:dev` sirve de generador; no reuses las de local) |
| `DATABASE_URL` | Con `nexo_auth_app` (sin DDL) |
| `MIGRATIONS_DATABASE_URL` | Con `nexo_auth_owner`; solo la lee `db:migrate:deploy` y SOLO vive en el one-shot de migrar: el servicio, `account-setup` y el Portal no la reciben |
| `MAIL_DELIVERY` | **Obligatoria**: `live` en producción real, `sandbox` en un staging con `NODE_ENV=production` |
| `MAIL_SMTP_URL`, `MAIL_FROM` | Ver (b) |
| `OIDC_LOGOUT_UI` | `portal` (default) |
| `LOGIN_IP_LIMIT`, `SIGNUP_IP_LIMIT`, `SIGNUP_VERIFY_IP_LIMIT`, `RECOVERY_IP_LIMIT`, `RECOVERY_VERIFY_IP_LIMIT`, `REQUEST_LIMIT_PER_MIN` | **No copiar los del staging**: ahí valen 100000 (todo entra por un solo gateway, `ops/staging/compose.yaml`) y dejarían los frenos por IP apagados. En producción, sin definir (defaults de `.env.example`) o con el valor calibrado |

La contraseña del superusuario de Postgres y las del rol dueño (`nexo_auth_owner`) viven solo en el contenedor de la base y en el one-shot de migrar; el servicio recibe únicamente `DATABASE_URL` con `nexo_auth_app`. El servicio nunca migra y nunca imprime valores de config: un error nombra el campo (`/OIDC_JWKS`), no el valor.

## b) Qué se carga al subir

1. **Host y DNS:** el servidor, el registro A/AAAA del dominio público y los puertos 80 y 443 abiertos.
2. **Caddy:** en el VPS es el Caddy de entrada compartido (un sitio por subdominio), no uno de este repo. El bloque de Auth se
   porta de `ops/staging/Caddyfile` con `reverse_proxy nexo-auth:3100` y `nexo-portal:4321` (aliases de `ops/prod/compose.yaml`),
   **incluidas** las cabeceras de anti-framing y `nosniff` del `handle @auth` (B1), `HSTS` de 31536000 y el 80 abierto para ACME.
   La red `edge` se crea con `--ip-range` para que nadie más pueda tomar la IP del Caddy (`ops/prod/README.md`).
3. **Correo (HostGator):** `MAIL_DELIVERY=live` y `MAIL_SMTP_URL=smtps://usuario:clave@mail.<dominio>:465`. Usuario y clave con
   percent-encoding (`@` es `%40`). `MAIL_FROM` con el dominio real (`NEXO <no-reply@<dominio>>`). En el DNS del dominio: SPF, DKIM y
   DMARC de HostGator. Sin query ni fragmento en la URL; el transporte exige TLS >= 1.2 y no desactiva la verificación del certificado.
4. **Secretos** en el gestor del host (no en la imagen, el repo ni los logs del build) y, en el server, en `/etc/nexo/auth.env`,
   `auth-migrate.env` y `auth-db.env` (`root:deploy`, 640; plantillas sin valores en `ops/prod/env/`). Las cuatro llaves salen de
   `docker run --rm nexo-auth-service:<tag> node src/cli/dev-keys.ts` (imprime también `PII_HASH_KEY`).
5. **Imágenes:** `docker build` con `--build-arg GIT_SHA=$(git rev-parse --short HEAD)` (o `pnpm verify`). Cada repo tiene su tag:
   `AUTH_TAG` y `PORTAL_TAG` son obligatorios en `ops/prod/compose.yaml` (sin default) y las imágenes no se bajan de ningún registro
   (`pull_policy: never`).

## c) Orden de despliegue y rollback

En el server: `AUTH_TAG=<sha> PORTAL_TAG=<sha> docker compose -f ops/prod/compose.yaml up -d --wait` hace los tres pasos en
orden (`depends_on`). El one-shot `migrate` recibe SOLO `MIGRATIONS_DATABASE_URL` (no la config del servicio).

1. **Migrar** (el único paso con `MIGRATIONS_DATABASE_URL`; la contraseña de superusuario no entra al contenedor): `node node_modules/node-pg-migrate/bin/node-pg-migrate.js up --migrations-dir migrations --migration-file-language sql --database-url-var MIGRATIONS_DATABASE_URL`
   (script `db:migrate:deploy`) con la imagen nueva y solo `MIGRATIONS_DATABASE_URL` (AUT-33 D4: no necesita la config del servicio).
2. **`account-setup`:** `node src/cli/account-setup.ts` (deja listo el client de la consola; idempotente).
3. **Servicio:** `node src/server.ts` (rolling o recreate). `/readyz` da 503 hasta que todas las migraciones del código estén
   aplicadas: un deploy con el esquema atrasado no recibe tráfico. `/livez` y `/readyz` no se exponen afuera (Caddy responde 404).

**Rollback:** volver al tag anterior. Con la migración `purge_audit_events` aplicada, el código anterior hace `DELETE` directo de `audit_events` y recibe `42501` (la app ya no tiene ese permiso): la retención de auditoría queda pausada (el log `cleanup.done` informa el error) hasta volver a subir la versión nueva; lo demás sigue andando. Las migraciones son expand-contract, así que el código anterior corre con el esquema nuevo
(migraciones de más en la base no frenan `/readyz`). Nunca se baja una migración en producción sin una nota de rollback escrita en su issue.

## d) Primera puesta en marcha

Con `ops/prod/compose.yaml` el paso 1 lo hace solo `initdb.sh` en el primer arranque del volumen (con las contraseñas de
`/etc/nexo/auth-db.env`); el paso 2 lo hace el `up`. A mano sirve para rotar contraseñas o para un Postgres que no sea ese.

1. **Roles, base y permisos** en el Postgres de producción, con un superusuario. Las contraseñas se cargan sin dejarlas en el historial de la shell (`read -rs NEXO_AUTH_OWNER_PASSWORD && export NEXO_AUTH_OWNER_PASSWORD`, igual para `NEXO_AUTH_APP_PASSWORD`, o desde el gestor de secretos) y llegan a `psql` por el entorno, nunca con `-v`:
   1. `psql -v ON_ERROR_STOP=1 -d postgres -f ops/db/roles.sql` (re-correrlo rota las contraseñas).
   2. `CREATE DATABASE nexo_auth OWNER nexo_auth_owner;` como superusuario.
   3. `psql -v ON_ERROR_STOP=1 -d nexo_auth -v db=nexo_auth -v owner=nexo_auth_owner -v app=nexo_auth_app -f ops/db/grants.sql` (también en una base restaurada).
   En un test o un drill, solo contra un Postgres local.
2. Migrar (c.1) y correr `account-setup` (c.2).
3. **Primera cuenta (la de Juan):** abrir `https://<dominio>/v1/portal/account/login?crear=1` (registro por código: necesita el correo andando).
4. **Conectar Brújula** desde la consola con sus URIs de producción.
5. **Marcarla de NEXO** (`first_party`, AUTH-012 d21), con SQL como `nexo_auth_owner`:
   `UPDATE applications SET first_party = true WHERE id = (SELECT application_id FROM oauth_clients WHERE client_id = '<client>');`
6. Cargar `client_id` y el secreto del client en el BFF de Brújula.

## e) Smoke posterior al deploy

- `https://<dominio>/oidc/.well-known/openid-configuration` con el `issuer` exacto; `/login/abc` lo sirve el Portal con CSP y HSTS;
  `/livez` y `/readyz` desde afuera dan 404.
- Registrarse o pedir un código a una dirección real: llega (con `live`) y el flujo termina.
- **Freno por IP (429):** repetir `POST /v1/portal/sessions` (login fallido) desde una IP pública hasta superar `LOGIN_IP_LIMIT` y comprobar el `429 RATE_LIMITED` con `Retry-After`; esperar a que venza la ventana. Si no llega nunca, los `*_IP_LIMIT` de producción quedaron con los valores del staging. Con `ops/staging/compose.yaml` no se puede verificar (están en 100000).
- **Permisos del rol de la app:** como `nexo_auth_app`, `DELETE FROM audit_events` y `INSERT INTO pgmigrations ...` deben dar `permission denied` (migración `purge_audit_events` + `grants.sql`).
- **Edge:** `curl -sI https://<dominio>/oidc/.well-known/openid-configuration` trae `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` y `Content-Security-Policy: frame-ancestors 'none'`.
- **IP auditada:** hacer un login fallido desde una red conocida y comprobar con SQL (`SELECT host(ip) FROM audit_events ORDER BY occurred_at DESC LIMIT 1`)
  que `ip` es esa IP pública, no la del edge ni la del gateway. Si sale la del edge, `TRUSTED_PROXIES` o el edge están mal.

## f) Deuda conocida

| Deuda | Cuándo |
|---|---|
| Escaneo de la imagen (Trivy) | Con CI |
| Recalibrar `LOGIN_*`, `SIGNUP_*` y `REQUEST_LIMIT_PER_MIN` con tráfico real | Después del primer mes |
| Réplicas múltiples de Auth (el freno grueso por IP es en memoria) | Si hace falta escalar |
| Programar el backup en el servidor, copia fuera del host y gestor de secretos (ver `docs/runbooks/backup-restore.md`, AUT-31) | Al subir |

## g) CI/CD en GitHub Actions (AUT-35)

`.github/workflows/ci-cd.yml` corre en cada PR y en cada push a `main` o `dev`:

- **`test`**: Postgres 18.4-alpine como servicio (puerto 5437, valores descartables del runner), `pnpm install --frozen-lockfile` y `pnpm verify` (el mismo gate local, con el drill de backup, el build de la imagen y gitleaks). Si `pnpm audit` se pone rojo por un advisory nuevo, se actualiza la dependencia; no se desactiva el paso.
- **`deploy`**: solo si `test` pasó, el push es a `main` y la variable de repositorio `VPS_DEPLOY` vale `true`. Sin la variable queda omitido, no rojo. Hace `ssh deploy@<VPS_HOST> "<repo> <sha>"`; el server decide qué hace con eso (comando forzado y `deploy-dispatch`, guía de despliegue 9.4).

**Prender el deploy** (cuando exista el VPS y su lado servidor):

1. GitHub, Settings, Secrets and variables, Actions, pestaña **Secrets**: `VPS_HOST` (host o IP), `VPS_SSH_KEY` (llave privada ed25519 del usuario `deploy`, entera) y `VPS_KNOWN_HOSTS` (salida de `ssh-keyscan <host>`, **verificada contra la huella del server** antes de cargarla).
2. Pestaña **Variables**: `VPS_DEPLOY` = `true`. Para apagarlo, borrar la variable o cambiarle el valor.
3. En el server, la llave pública va en `authorized_keys` con comando forzado (nunca una shell).

Los secrets viven solo en GitHub y en el server, nunca en el repo ni en el workflow. Los runs se agrupan por evento y número de PR, o por rama en un push (así el run de un PR ya mergeado, que recibe `refs/heads/main`, no cancela el push a main). Un push nuevo a un PR cancela el run viejo; en `main` y `dev` nunca se corta la corrida en curso y, si se acumulan varias, queda solo la más nueva pendiente) y los deploys van de a uno y nunca se cortan a medias.
