# AUT-30 · Empaquetado para desplegar: imagen, migraciones explícitas, guard de correo y staging local con Caddy

<!-- Issue de la tanda "Auth listo para producción" (código provisorio, decisión de Juan del 2026-12-10). No es una spec del
pipeline. Fecha: 2026-12-10. Rama: feat/AUT-30-empaquetado, sacada de `dev` con AUT-13 ya mergeado. Imagen del Portal:
AUP-25. Orquestado por Opus; crítico Fable. -->

**Sprint:** a definir (tanda producción) · **Lo implementa:** back + ops. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`docs/adr/AUTH-013-trusted-proxy-exposure.md` (d1, d6), `docs/issues/AUT-13.md`, `ops/local-proxy/` (Caddyfile, README y
tests), `docs/issues/AUT-14.md` (Mailer), `docs/issues/AUT-17.md` y `AUT-20.md` (`OIDC_LOGOUT_UI`) y
`nexo-architecture/docs/quality-and-operations.md` (Configuración operativa, Entornos y releases). Estándares:
`~/.claude/standards/operability-standards.md` (todo), `database-architecture-standards.md` (Seguridad y datos sensibles:
mínimo privilegio) y `engineering-principles.md` (Dependencias justificadas).
**Trazabilidad:** NFR-01, NFR-04 · SEC-09 / SEC-T14 · SEC-10 / SEC-T15 · FR-10 ("no enviar a usuarios reales por
configuración accidental") · AUTH-013 d6 · AUTH-011 (logout por el Portal).
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** después de AUT-13 (el contenedor escucha en `0.0.0.0`). En paralelo con AUP-25 (otro repo); AC6 necesita
la imagen del Portal de AUP-25. **Bloquea a** AUT-31 (usa `roles.sql`, `grants.sql`, el script de migración y el compose).
Sin migraciones.

---

## 🎯 Objetivo

Que Auth y el Portal se puedan desplegar como **imágenes inmutables** que solo cambian por configuración de entorno, con
las migraciones como paso explícito, sin secretos en la imagen, sin poder mandar mails a personas reales por accidente, y
con un "staging local" que corre todo junto en la máquina igual que en producción (Caddy delante, TLS, `NODE_ENV=production`).
Lo específico del servidor (host, dominio, DNS, certificado público, credenciales SMTP de HostGator) queda para cuando se
suba, pero todo tiene que estar listo para recibirlo por entorno, y el runbook dice cómo se pone en marcha la primera vez.

**Qué hay hoy (verificado en `dev`):**

- No hay `Dockerfile` ni `.dockerignore`. `docker-compose.yml` solo levanta Postgres 18 y Mailpit para desarrollo.
- Los scripts de `package.json` cargan `--env-file=.env` (`dev`, `db:migrate`, `db:seed`, `account:setup`, CLIs): en un
  contenedor no hay `.env`. `pnpm start` (`node src/server.ts`) no lo carga. `node-pg-migrate` es dependencia de runtime.
- `loadConfig` ya valida todo al arrancar y nombra campos sin valores (`src/shared/config.ts`); en producción rechaza la
  contraseña del compose local (`:113-124`) y el issuer `http` (`:140`).
- `/readyz` solo hace `SELECT 1` (`src/observability/health.ts:44-54`): un despliegue con el código por delante del esquema
  da "listo".
- Correo: `MAIL_SMTP_URL` acepta `smtp:` o `smtps:` sin más reglas (`src/shared/config.ts:193-202`); el adaptador le pasa la
  URL a `nodemailer` (`createMailTransport`, `src/mail/smtp-mailer.ts:11`; transporte por defecto en `:15`), que con `smtp:`
  intenta STARTTLS solo si el servidor lo ofrece y sin timeouts propios. Ya existe `test/unit/smtp-mailer.test.ts`. El
  registro espera el envío (`src/signup/service.ts:103-108`): un SMTP colgado cuelga el request. Nada impide que un entorno
  de prueba con un SMTP real le escriba a una persona real.
- Una sola credencial de base para todo (`nexo_auth`, dueña de las tablas): la app podría hacer `DROP TABLE`.
- `OIDC_LOGOUT_UI` sigue en `library` por defecto (`src/shared/config.ts:80`): el logout muestra las páginas en inglés de la
  librería; el paso a `portal` quedó pendiente "para la tanda de AUP-14" (`CLAUDE.md`, estado de AUT-17) y AUP-14 ya está.
- No hay CI ni remoto (decisión de Juan): todo el gate es local.

## 📜 Contrato de despliegue

**Imagen** `nexo-auth-service:<tag>` (tag = `git rev-parse --short HEAD`, más `local`): `CMD ["node", "src/server.ts"]`,
usuario `node` (uid 1000), puerto 3100, `HEALTHCHECK` contra `/livez`. Comandos de un solo uso con la misma imagen y **el
mismo entorno que el servicio** (el de migrar suma `MIGRATIONS_DATABASE_URL`):

| Paso | Comando en el contenedor | Credencial |
|---|---|---|
| Migrar | `node node_modules/node-pg-migrate/bin/node-pg-migrate.js up --migrations-dir migrations --migration-file-language sql --database-url-var MIGRATIONS_DATABASE_URL` (script `db:migrate:deploy`) | dueña del esquema |
| Client de la consola | `node src/cli/account-setup.ts` | app |
| Servicio | `node src/server.ts` | app |

Orden de despliegue: migrar → `account-setup` → servicio (rolling o recreate). Rollback: volver al tag anterior; las
migraciones son expand-contract, así que el código anterior corre con el esquema nuevo; nunca se baja una migración en
producción sin una nota de rollback escrita en su issue.

**Config nueva o cambiada** (`loadConfig`, `.env.example`):

| Variable | Regla | Default |
|---|---|---|
| `MAIL_DELIVERY` | `sandbox` \| `live`. **Obligatoria con `NODE_ENV=production`** (sin default: el entorno tiene que decidir) | `sandbox` fuera de producción |
| `MAIL_ALLOWED_RECIPIENTS` | Lista por coma de `persona@dominio` exactos o `@dominio` (dominio completo o subdominio de él). Solo vale en `sandbox` | vacía |
| `MAIL_TIMEOUT_MS` | Entero 1000-30000: conexión, saludo y socket SMTP | `5000` |
| `OIDC_LOGOUT_UI` | Sin cambio de valores | **`portal`** (antes `library`) |
| `MIGRATIONS_DATABASE_URL` | La lee solo `db:migrate:deploy` (no `loadConfig`) | — |

Reglas de `live` (cada violación nombra el campo, nunca el valor): exige `NODE_ENV=production`; `MAIL_SMTP_URL` con
`smtps:` (TLS implícito, 465) o `smtp:` (STARTTLS obligatorio, 587), con usuario y contraseña (se aplican
`decodeURIComponent` a los dos, atrapando el `URIError` sin propagar el valor, como `checkDatabaseUrl`), sin query ni
fragmento y con un host que no sea loopback ni `localhost`; `MAIL_FROM` con un dominio que no sea reservado (`.test`,
`.example`, `.invalid`, `.localhost`, `example.com/net/org`). `MAIL_ALLOWED_RECIPIENTS` con `live` → error (evita creer que
filtra).

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **`Dockerfile` multi-stage.** Base `node:24.22.2-bookworm-slim` fijada **por digest** (`@sha256:…`, el implementador lo resuelve y lo anota; coincide con `.node-version`). Etapa `deps`: `npm install -g pnpm@12.11.2`, copia `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` y corre `pnpm install --prod --frozen-lockfile`. Etapa final: `WORKDIR /app`, copia `node_modules` de `deps`, `package.json`, `src/`, `migrations/`; `ENV NODE_ENV=production`; `USER node`; `EXPOSE 3100`; `HEALTHCHECK --interval=10s --timeout=3s CMD ["node", "src/cli/healthcheck.ts"]`; `LABEL org.opencontainers.image.revision` por `ARG GIT_SHA` (no secreto). Sin `ARG`/`ENV` de secretos. `bookworm-slim` y no `alpine`: `@node-rs/argon2` trae binario precompilado para glibc y es el que corre hoy en los tests. Sin TypeScript en la imagen: Node 24 ejecuta `.ts` por type stripping (como `pnpm start`). | Imagen mínima, reproducible (lockfile + digest), sin herramientas de build ni devDependencies. |
| D2 | **`.dockerignore`:** `.git`, `node_modules`, `.env`, `.env.*` (incluido `.env.example`: la imagen no lo necesita), `test/`, `docs/`, `spikes/`, `ops/`, `coverage/`, `test-results/`, `*.md`, `.vitest/`. | Nada de secretos ni de tests entra al contexto. |
| D3 | **`src/cli/healthcheck.ts`:** `fetch('http://127.0.0.1:' + (PORT ?? 3100) + '/livez')` con `AbortSignal.timeout(2000)`; exit 0 si 200, si no 1. No importa `loadConfig` (no debe fallar por config). | Liveness sin `curl` en la imagen. |
| D4 | **Migraciones explícitas y readiness por esquema.** Script `db:migrate:deploy` (sin `--env-file`, con `--database-url-var MIGRATIONS_DATABASE_URL`). El servicio nunca migra. `buildApp` lee al arrancar los nombres de `migrations/*.sql` (sin extensión) y `/readyz` suma la consulta `SELECT count(*) FROM pgmigrations WHERE name = ANY($1)`: si no están todas aplicadas (o la tabla no existe) → 503 con el cuerpo de siempre y el log `readiness: schema behind` (sin nombres). Migraciones de más en la base (código anterior tras un rollback) no frenan. **Edición deliberada:** `test/db/readyz.test.ts:30-38` (AUT-1-AC6) usa una base sin migrar; pasa a migrarla antes de esperar el 200 (se nombra en Progreso). | Un deploy con el esquema atrasado no recibe tráfico; expand-contract permite código viejo con esquema nuevo. |
| D5 | **Roles y permisos de base, en dos archivos** (los usa también AUT-31): **`ops/db/roles.sql`** (nivel cluster, idempotente): un `DO $$ … IF NOT EXISTS` crea `nexo_auth_owner` y `nexo_auth_app` (`LOGIN`, sin contraseña) y, **fuera del `DO`** (dentro no se pueden interpolar variables de `psql`), `ALTER ROLE nexo_auth_owner PASSWORD :'owner_password'` y lo mismo para la app, siempre, así re-correrlo rota y el drill de AUT-31 lo usa con contraseñas propias. Las contraseñas llegan con `\getenv owner_password NEXO_AUTH_OWNER_PASSWORD` y `\getenv app_password NEXO_AUTH_APP_PASSWORD` (psql 15+; las imágenes son 18), **nunca con `-v`** (quedaría en argv). Quien re-corre `roles.sql` en un test o en el drill usa la guarda "solo Postgres local" (host loopback, como el seed): nunca contra una base remota. **`ops/db/grants.sql`** (por base, idempotente, parametrizado con `-v db=… -v owner=… -v app=…`): `ALTER DATABASE :"db" OWNER TO :"owner"`, `ALTER SCHEMA public OWNER TO :"owner"`, `REVOKE CREATE ON SCHEMA public FROM PUBLIC`, `GRANT CONNECT ON DATABASE :"db" TO :"app"`, `GRANT USAGE ON SCHEMA public TO :"app"`, `ALTER DEFAULT PRIVILEGES FOR ROLE :"owner" IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app"` y `USAGE, SELECT ON SEQUENCES`, y los mismos `GRANT … ON ALL TABLES / ALL SEQUENCES IN SCHEMA public` para lo que ya exista. En desarrollo y tests sigue el usuario único de hoy. | Mínimo privilegio (OBLIGATORIO en `database-architecture-standards.md`). Los default privileges son **por base** y `pg_restore --no-privileges` descarta los GRANT: por eso los permisos de base son un archivo aparte que se aplica a cada base nueva, también a una restaurada (crítica B1). |
| D6 | **Guard de correo** (`src/mail/recipient-policy.ts`, pura: `isDeliverable(to, policy)`; `src/mail/guarded-mailer.ts` envuelve al `Mailer` en `buildApp`). En `sandbox` se entrega solo a direcciones de dominios reservados (`.test`, `.example`, `.invalid`, `.localhost`, `example.com/net/org`) o de `MAIL_ALLOWED_RECIPIENTS` (dominio comparado en minúsculas, exacto o como sufijo `.dominio`); el resto **no se envía**, el `send` resuelve igual (el flujo y la respuesta no cambian) y queda el log `mail.suppressed` sin la dirección. | FR-10. Opt-in explícito a `live` y, en producción, obligatorio elegir: un staging con `NODE_ENV=production` (como el de este issue) dice `sandbox` a propósito, y un producción no arranca sin decidirlo (crítica I3). |
| D7 | **Transporte SMTP explícito** (`src/mail/smtp-mailer.ts`, sigue siendo el único que importa `nodemailer`): se parsea `MAIL_SMTP_URL` y se arma `{ host, port, secure: protocolo === 'smtps:', requireTLS: live && protocolo === 'smtp:', auth, tls: { minVersion: 'TLSv1.2' }, connectionTimeout, greetingTimeout, socketTimeout: MAIL_TIMEOUT_MS }`. Nunca `rejectUnauthorized: false`. Los casos nuevos van al `test/unit/smtp-mailer.test.ts` que ya existe. | "Producción exige TLS" se cumple en el transporte, no solo en la URL; los timeouts acotan el request del registro (presupuesto de 10 s de `architecture-mvp.md:54`). |
| D8 | **Staging local** en `ops/staging/` (proyecto compose `nexo-staging`): `compose.yaml`, `Caddyfile`, `initdb.sh`, `generate-env.ts`, `smoke.ts`, `README.md`. Red con subred fija `172.29.10.0/24` y Caddy en `172.29.10.10`. Servicios: `db` (`postgres:18-alpine` fijada, volumen propio; `initdb.sh` en `/docker-entrypoint-initdb.d/` es un wrapper `.sh` que corre `roles.sql` y después `grants.sql` sobre `nexo_auth` con las contraseñas del entorno; publicada solo en `127.0.0.1:5439` para el seed y los backups), `mail` (Mailpit fijado, UI en `127.0.0.1:8026`), `migrate` y `setup` (imagen de Auth, `restart: "no"`, **mismo `env_file` que `auth`**), `auth` (`depends_on` con `service_completed_successfully`, `HOST=0.0.0.0`, `TRUSTED_PROXIES=172.29.10.10`, `NODE_ENV=production`, `MAIL_DELIVERY=sandbox`, `LOGIN_IP_LIMIT`, `SIGNUP_IP_LIMIT` y `RECOVERY_IP_LIMIT` altos (todo el tráfico de staging llega desde la misma IP del gateway de Docker), `read_only: true`, `tmpfs: /tmp`, `init: true`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, sin puertos publicados), `portal` (imagen `nexo-auth-portal:${PORTAL_TAG:-local}` de AUP-25, mismas restricciones, `HOST=0.0.0.0`) y `caddy` (`caddy:2` fijada por versión, `127.0.0.1:8443`). Issuer `https://auth.localhost:8443/oidc` (puerto distinto del proxy de desarrollo para que convivan). | "Probar todo junto" con la misma topología y config que producción; solo cambian origen, certificado y límites por IP. |
| D9 | **Caddyfile de staging = plantilla de producción** (cumple AUTH-013 d6): sitio `{$PUBLIC_HOST}:{$HTTPS_PORT}`, `tls {$CADDY_TLS}` (`internal` en staging; en producción, el email de ACME), mismo borrado de encabezados y límite de 32 KiB que `ops/local-proxy/Caddyfile`, `Strict-Transport-Security "max-age={$HSTS_MAX_AGE}"` (staging `0`; producción `31536000` al subir), cabeceras de seguridad del Portal solo si faltan (cubre `/_astro/*`), `/livez` y `/readyz` → 404 desde afuera, `/oidc/*` y `/v1/*` a `auth:3100` con `health_uri /readyz` y el resto a `portal:4321`. Logs de acceso apagados (las URLs del flujo OIDC llevan `code`/`state`). | Un solo archivo probado en local que se sube tal cual. |
| D10 | **`generate-env.ts`** (`pnpm staging:env`) escribe `ops/staging/.env.staging` (ignorado por `.gitignore`: `.env.*`) solo si no existe: JWKS, cookie keys y `SIGNUP_CODE_KEY` con `generateDevKeys`, contraseñas aleatorias de `nexo_auth_owner` y `nexo_auth_app`, `DATABASE_URL`/`MIGRATIONS_DATABASE_URL` a `db:5432`, `MAIL_SMTP_URL=smtp://mail:1025`, `MAIL_DELIVERY=sandbox`. Nunca imprime valores. Scripts: `staging:up` (verifica que existan las dos imágenes, genera el env si falta, `docker compose up -d --wait`), `staging:down`, `staging:seed` (corre `src/cli/seed-dev.ts` desde el host contra `127.0.0.1:5439` con `NODE_ENV=development` solo para ese proceso: el seed sigue negándose a producción y a bases no locales), `staging:smoke`. | Secretos frescos por entorno (SEC-10) sin copiarlos a mano ni commitearlos. |
| D11 | **`ops/verify.ts`** (`pnpm verify`, gate local en lugar de CI): `typecheck` → `lint` → `test` (falla con un mensaje claro si Postgres no está arriba) → `docker build` (tags `local` y sha) → chequeos de imagen: usuario no root, `HEALTHCHECK` presente, `Config.Env` sin ninguna de `DATABASE_URL`, `MIGRATIONS_DATABASE_URL`, `OIDC_JWKS`, `OIDC_COOKIE_KEYS`, `SIGNUP_CODE_KEY`, `MAIL_SMTP_URL`, `PII_HASH_KEY`, `BACKUP_ENCRYPTION_KEY`; dentro del contenedor no existen `/app/.env*`, `/app/test`, `/app/docs` ni `node_modules/{typescript,vitest,oxlint}`; arrancar sin `OIDC_JWKS` sale con código 1 y nombra el campo → escaneo de secretos con `gitleaks` en contenedor (imagen fijada, `detect --no-git` sobre el árbol sin `node_modules`) → `pnpm audit --prod --audit-level high` (con `--sin-red` queda `OMITIDO`, nunca `OK`). Resumen final `OK / FALLA / OMITIDO` por paso y exit 1 si alguno falló. | Operabilidad: "los tests son un gate real" sin remoto; Node para que corra igual en Windows (sin variables inline). |
| D12 | **`OIDC_LOGOUT_UI` pasa a `portal` por defecto** (`src/shared/config.ts:80`, `.env.example`, el unit `AUT-17-AC4` de `test/unit/config.test.ts:43-44` y la línea de `CLAUDE.md` que lo dejaba pendiente). Si algún test asumía `library` por defecto, se le fija `OIDC_LOGOUT_UI=library` explícito y se nombra en Progreso. | La pantalla `/salir` del Portal (AUP-14) ya existe; producción no puede mostrar las páginas en inglés de la librería (crítica I5). |
| D14 | **`MAIL_DELIVERY` obligatoria en producción: ediciones deliberadas de tests.** Rompe las aserciones exactas que arman config con `NODE_ENV: 'production'`: `test/unit/oidc-config.test.ts:52` (`toEqual(['/OIDC_ISSUER'])`), `test/unit/config.test.ts:113-116` (`toEqual` de un solo error de `DATABASE_URL`) y, en la rama de AUT-13, `test/unit/config.test.ts:297-302` (AUT-13-AC1) y todo test de AUT-13 que arme el modo `proxied` vía `NODE_ENV=production`. Se corrigen sumando `MAIL_DELIVERY: 'sandbox'` al `VALID`/`BASE_ENV` de esos archivos (o en el caso puntual), no aflojando la aserción. `test/unit/seed-config.test.ts:139` se revisa (espera exit 1 igual). Todas se nombran en Progreso. | Que el cambio de contrato no se disfrace de test roto. |
| D13 | **Runbook `docs/runbooks/deploy.md`:** (a) catálogo de variables (remite a `.env.example`); (b) qué se carga al subir: host, DNS, `PUBLIC_HOST`, `CADDY_TLS` con ACME, `HSTS_MAX_AGE`, `MAIL_DELIVERY=live` y `MAIL_SMTP_URL` de HostGator `smtps://usuario:clave@mail.<dominio>:465`, SPF/DKIM/DMARC del dominio, `MAIL_FROM` con ese dominio, secretos en el gestor del host; (c) orden de despliegue y rollback; (d) **"Primera puesta en marcha"**: `roles.sql` y `grants.sql`, migrar, `account-setup`, crear la primera cuenta (la de Juan) por `/v1/portal/account/login?crear=1` (registro por código: necesita el correo andando), conectar Brújula desde la consola con sus URIs de producción, marcarla de NEXO con SQL como `nexo_auth_owner` (`UPDATE applications SET first_party = true WHERE id = (SELECT application_id FROM oauth_clients WHERE client_id = '<client>')`, AUTH-012 d21) y cargar `client_id`/secreto en el BFF de Brújula; (e) **smoke posterior** al deploy, incluido: hacer un login fallido desde una red conocida y comprobar que `audit_events.ip` es esa IP pública (no la del edge ni la del gateway); (f) tabla de deuda (CI en GitHub cuando haya remoto, escaneo de imagen con Trivy, recalibrar límites). Más `.env.example`, `CLAUDE.md` (sección de comandos y estado) y `docs/CHANGELOG.md`. | El conocimiento de despliegue vive en el repo, no en la cabeza de nadie (crítica I4, I6). |

## 🚫 Fuera de alcance

- Todo lo del servidor real: proveedor, DNS, certificado público, credenciales SMTP, cron, copia fuera del host.
- CI en GitHub (no hay remoto). Orquestadores (Kubernetes, Swarm). Réplicas múltiples de Auth (el freno grueso es en memoria).
- Backups (AUT-31). HMAC, retención y limpieza (AUT-32; suma `PII_HASH_KEY` a `generate-env.ts`).
- La imagen del Portal (AUP-25).

## 🧱 Límites duros

- Sin dependencias nuevas de runtime. Herramientas externas solo como imágenes de contenedor fijadas (Caddy, Mailpit,
  Postgres, gitleaks).
- Ningún secreto en la imagen, el repo, los logs del build ni la salida de los scripts.
- `pnpm dev`, `pnpm test` y el proxy de desarrollo siguen igual (salvo el default de `OIDC_LOGOUT_UI`, D12).

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Tests en rojo:** `test/unit/recipient-policy.test.ts` y casos nuevos en `test/unit/smtp-mailer.test.ts` (D6, D7),
   casos de `MAIL_*` y `OIDC_LOGOUT_UI` en `test/unit/config.test.ts`, `test/db/readyz-schema.test.ts` (D4) y
   `test/db/db-roles.test.ts` (D5, sobre bases efímeras con `roles.sql` y `grants.sql`; aborta si `DATABASE_URL` no apunta a un host loopback).
2. D6, D7, D12, D4 (con la edición de `readyz.test.ts`), D5.
3. D1, D2, D3 y D11; `pnpm verify` en verde.
4. D8, D9, D10 y el smoke (AC6) con la imagen del Portal de AUP-25.
5. D13. `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm verify`, `pnpm staging:up && pnpm staging:smoke`.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Imagen.** `pnpm verify` construye la imagen y sus chequeos pasan: `id -u` ≠ 0, `HEALTHCHECK` declarado, `Config.Env` sin claves secretas, sin `.env*`, `test/`, `docs/`, ni devDependencies. Con el contenedor arriba en staging, el estado de Docker pasa a `healthy`. | `COPY . .` sin `.dockerignore` (aparece `test/`), o sin `USER node`. |
| AC2 | **Falla al arrancar.** `docker run` de la imagen sin `OIDC_JWKS` y con un `DATABASE_URL` que trae una contraseña marcada → exit 1, stderr nombra `/OIDC_JWKS` y no contiene la contraseña. Con `NODE_ENV=production` y sin `MAIL_DELIVERY` → exit 1 nombrando `/MAIL_DELIVERY`. | Loguear la config o el error de `new URL()`; darle default a `MAIL_DELIVERY` en producción. |
| AC3 | **Migraciones explícitas.** Servicio contra una base vacía: `/livez` 200, `/readyz` 503 y la base sigue sin tablas; tras `db:migrate:deploy` → `/readyz` 200. Con una fila de `pgmigrations` borrada → 503. | Migrar al arrancar, o `/readyz` sin chequear el esquema. |
| AC4 | **Mínimo privilegio.** Con `roles.sql` y `grants.sql` aplicados y migraciones corridas por `nexo_auth_owner`: `nexo_auth_app` hace login, `SELECT/INSERT/UPDATE/DELETE` en las tablas, y `CREATE TABLE x ()` y `DROP TABLE users` dan `42501`; una tabla que crea el owner después es legible por la app (default privileges). En una **segunda base** creada con `CREATE DATABASE … OWNER nexo_auth_owner` y con `grants.sql` aplicado, la app conecta y lee lo que crea el owner; **sin** `grants.sql`, la app no puede leer (`42501`). El login y el registro de staging andan con `nexo_auth_app`. | Saltear `grants.sql` en la base nueva, o dar `ALL` sobre el esquema a la app. |
| AC5 | **Guard de correo.** Unit: en `sandbox`, `persona@gmail.com` no se entrega (el `Mailer` interno no se llama y `send` resuelve), `ana@ejemplo.test`, `x@example.com` y los de `MAIL_ALLOWED_RECIPIENTS` (`bea@empresa.com`; `@equipo.com` → `z@equipo.com` y `z@mx.equipo.com` sí, `z@otroequipo.com` no) se entregan. Config: `live` con `NODE_ENV=development` → error en `/MAIL_DELIVERY`; `live` con `smtp://127.0.0.1:1025`, sin credenciales, con `%zz` en la clave, con `?ignoreTLS=true` o con `MAIL_FROM` en `.localhost` → error del campo y sin el valor; `live` con `smtps://u:p@mail.ejemplo.com:465` y `MAIL_FROM` `NEXO <no-reply@nexo.com.ar>` → ok. Transporte: `smtps` → `secure: true`; `smtp` en `live` → `requireTLS: true`; los dos con `minVersion` y los tres timeouts. Integración: el adaptador con `requireTLS` contra Mailpit (no ofrece STARTTLS) rechaza el envío. | Guard que compara el dominio con `endsWith` sin el punto (`z@otroequipo.com` pasa) o transporte sin `requireTLS`. |
| AC6 | **Staging local de punta a punta.** `pnpm staging:up` + `pnpm staging:smoke` en verde: la discovery de `https://auth.localhost:8443/oidc` tiene `issuer` exacto; `/login/abc` lo sirve el Portal con CSP y HSTS; `/v1/portal/interactions/abc` da el 404 JSON de Auth; `/livez` y `/readyz` desde afuera → 404; `127.0.0.1:3100` y `:4321` no responden (sin puertos publicados); `/oidc/auth` del client del seed deja cookies `Secure`; el logout pasa por `/salir` del Portal; un login fallido con `X-Forwarded-For: 1.2.3.4` puesto por el cliente queda auditado con la IP que ve Caddy como peer, que no es `1.2.3.4` ni `172.29.10.10` (consulta por el puerto de la base). Con `staging:seed`, `pnpm --dir ../nexo-auth-portal e2e:integracion login.spec.ts registro.spec.ts` contra `E2E_BASE_URL=https://auth.localhost:8443` y `E2E_MAILPIT_URL=http://127.0.0.1:8026` pasa (AUP-25). | Cada una sola rompe el chequeo de IP: en el Caddyfile, `header_up X-Forwarded-For {http.request.header.X-Forwarded-For}` (reenvía el del cliente en lugar del peer: se audita `1.2.3.4`); en Auth, `TRUSTED_PROXIES` sin la IP de Caddy (403 en todo) o la IP de Caddy cambiada en el compose sin actualizar la lista. |
| AC7 | **El gate falla de verdad.** Con un error de lint introducido, `pnpm verify` termina con exit 1 y el resumen marca `lint: FALLA` y sigue mostrando el resto; con un archivo de prueba que contiene una clave privada falsa en el árbol, el paso `gitleaks` falla. | `verify` que ignora el exit code de los pasos. |
| AC8 | **Logout por el Portal por defecto.** Sin `OIDC_LOGOUT_UI` en el entorno, `/oidc/session/end` redirige a `/salir` y `GET /v1/portal/logout` responde (no 404). | Dejar el default en `library`. |
| AC9 | Toda la suite previa sigue en verde (salvo las ediciones deliberadas de D4, D12 y D14, nombradas en Progreso); `pnpm dev` y el proxy de desarrollo no cambian. | — |

## 📎 Obligaciones para otras tarjetas

- **AUP-25:** imagen `nexo-auth-portal:local` con `HOST=0.0.0.0`, healthcheck propio, mismo contrato de "sin secretos" y
  `E2E_BASE_URL`/`E2E_MAILPIT_URL`/SPKI para correr la integración contra staging.
- **AUT-31:** crea cada base restaurada con `OWNER nexo_auth_owner`, le aplica `ops/db/grants.sql` antes de `pg_restore`,
  usa `db:migrate:deploy` y el compose de staging para el drill manual.
- **AUT-32:** suma `PII_HASH_KEY` a `generate-env.ts` y al chequeo de `Config.Env` de D11 (ya está en la lista).

## ❓ Decisiones para Juan

- Ninguna. Tomadas por el orquestador (reversibles): `bookworm-slim`, `sandbox` por defecto fuera de producción y
  obligatorio elegir en producción, Caddy como edge de producción (ya es el de desarrollo), `gitleaks` y `pnpm audit` en el
  gate local, `OIDC_LOGOUT_UI=portal` por defecto.

## 🔎 Control del crítico

- **Vuelta 1 (Fable, 2026-12-10): CHANGES REQUIRED.** Aplicado: B1 (D5 partido en `roles.sql` de cluster y `grants.sql` por
  base; AC4 con la segunda base y la mutación "saltear `grants.sql`"), I1 (AC6 con mutaciones que rompen solas; frase de
  AUTH-013 Consecuencias corregida), I2 (edición deliberada de `readyz.test.ts:30-38`), I3 (`MAIL_DELIVERY` obligatoria en
  producción), I4 ("Primera puesta en marcha" en D13), I5 (D12: `OIDC_LOGOUT_UI=portal` por defecto, AC8), I6 (chequeo
  post-deploy de `audit_events.ip` y límites por IP altos en staging) y los mecánicos (`decodeURIComponent` de usuario y
  clave SMTP, wrapper `initdb.sh`, `migrate`/`setup` con el mismo entorno que `auth`, `smtp-mailer.test.ts` existente y
  transporte en `:15`).

- **Vuelta 2 (Fable, 2026-12-10): APPROVED con mecánicos.** Aplicado: N3 (D14: ediciones deliberadas por `MAIL_DELIVERY`
  obligatoria en producción, con los tests nombrados), D5 con contraseñas por `\getenv` (no `-v`) y `ALTER ROLE … PASSWORD`
  fuera del `DO $$`, y la guarda "solo Postgres local" al re-correr `roles.sql` en `db-roles.test.ts` y en el drill.

## 📈 Progreso

- 2026-12-10: issue armado por el orquestador (Opus); vueltas 1 y 2 del crítico aplicadas.
- 2026-12-10: implementado (sin commitear): D6/D7 (`src/mail/recipient-policy.ts`, `guarded-mailer.ts`, `smtp-mailer.ts` con `buildSmtpTransportOptions`), config (`MAIL_DELIVERY`, `MAIL_ALLOWED_RECIPIENTS`, `MAIL_TIMEOUT_MS`, `OIDC_LOGOUT_UI=portal`), D4 (`/readyz` por esquema, `listMigrationNames` en `src/app.ts`, `db:migrate:deploy`), D5 (`ops/db/roles.sql`, `grants.sql`), D1-D3 (Dockerfile, `.dockerignore`, `src/cli/healthcheck.ts`), D8-D10 (`ops/staging/*`), D11 (`ops/verify.ts`), D13 (`docs/runbooks/deploy.md`), `.env.example`, `CLAUDE.md`, `docs/CHANGELOG.md`. Digests unificados con AUP-25: node `sha256:01d566e8...cf6c70e9` y gitleaks `sha256:c00b6bd0...bbb7f`.
- Ediciones deliberadas de tests (AC9): D4 `test/db/readyz.test.ts` (AUT-1-AC6 migra una base efímera antes de esperar 200; `test/db/ephemeral.ts` suma `createEmptyDb`); D12 `test/unit/config.test.ts` (AUT-17-AC4 y AUT-20-AC8 ahora esperan `portal` por defecto; `oidc-harness.ts` ya fijaba `library` explícito); D14 con `MAIL_DELIVERY: 'sandbox'` en `test/unit/config.test.ts` (AUT-1-AC2 de `%zz` y de la credencial de `.env.example`, AUT-13-AC1 de `NODE_ENV=production`) y `test/unit/oidc-config.test.ts` (AUT-6-T10); `seed-config.test.ts:139` revisado, sigue saliendo con 1 sin cambios; el `toEqual` de la config completa suma `delivery/allowedRecipients/timeoutMs`; `test/integration/health-no-db.test.ts` (AUT-14-AC3) ya no compara `app.mailer` por identidad (ahora es el inyectado envuelto por el guard) y prueba que un destinatario reservado llega al interno.
- 2026-12-10: verificación: `pnpm typecheck` y `pnpm lint` limpios; unit+integration 207/207; suite completa 562/562 (74 archivos, antes de sumar AUT-30-AC8) y `pnpm verify` con todo OK salvo `gitleaks` (6 hallazgos: `spikes/`, un literal de test y uno del smoke; corregido con `gitleaks:allow` y exclusión de `spikes/` y de los `.env` locales, NO se volvió a correr el verify completo); db afectados (oidc-logout con el nuevo AUT-30-AC8, readyz, readyz-schema, db-roles) 22/22. `pnpm staging:up` + `staging:seed` + `staging:smoke` en verde (8 chequeos), contenedor `auth` healthy.
- Mutaciones que rompen: AC5 `endsWith` sin punto (2 tests), sin `requireTLS` (unit + integración), AC8 default `library` (1), AC2 default de `MAIL_DELIVERY` en producción (1), AC3 `/readyz` sin esquema (2), AC4 `GRANT ALL ON SCHEMA` al app (1; "sin grants.sql" es el control del propio test), AC6 `header_up X-Forwarded-For 1.2.3.4` en Caddy (smoke falla: se audita la IP falseada) y `TRUSTED_PROXIES` sin la IP de Caddy (5 chequeos fallan con 403).
- Pendiente de esa tanda (cerrado abajo salvo lo indicado): `pnpm verify` completo lo corrió luego Opus (563/563, gitleaks OK).
- 2026-12-10 (revisión CHANGES REQUIRED, Opus): (1) entornos del staging separados por mínimo privilegio: `.env.staging` (interpolación y `db`), `.env.auth` (auth, setup y migrate), `.env.migrate` (solo migrate), `.env.host` (solo seed y smoke; ningún contenedor); `generate-env.ts` y `cli.ts` (`reset` borra volúmenes y archivos) y `compose.yaml` ajustados; el smoke suma un chequeo de NOMBRES del entorno de auth, setup y portal (falla si trae `POSTGRES_PASSWORD`, `NEXO_AUTH_OWNER_PASSWORD`, `NEXO_AUTH_APP_PASSWORD`, `MIGRATIONS_DATABASE_URL`, `STAGING_HOST_DATABASE_URL` o `SEED_*`); mutación probada: `env_file: [.env.auth, .env.staging]` en auth -> el smoke falla ("auth recibe: POSTGRES_PASSWORD, NEXO_AUTH_OWNER_PASSWORD, NEXO_AUTH_APP_PASSWORD"), revertida. (2) runbook d.1 con `CREATE DATABASE nexo_auth OWNER nexo_auth_owner` entre `roles.sql` y `grants.sql`, contraseñas con `read -rs` o gestor de secretos, y a/c dicen que `MIGRATIONS_DATABASE_URL` y la contraseña de superusuario viven solo en el one-shot de migrar / la db. (3) compose con `SIGNUP_VERIFY_IP_LIMIT` alto y sin `RECOVERY_IP_LIMIT` (se suma al mergear AUT-29). (5) `parseAllowedRecipients` exige un punto en el dominio (`@com`, `a@com`, `@.com`, `@equipo.` rechazados, con test).
- 2026-12-10 (cierre de la revisión): imagen reconstruida y staging reseteado y levantado con ella; `staging:smoke` 9/9. Mutaciones de `pnpm verify` (AC7): con `Promise.resolve(1);` flotante en `src/` y una clave privada PEM falsa en `docs/`, `lint: FALLA` y `gitleaks: FALLA`, el resto de los pasos se sigue mostrando y el proceso sale con 1 (ELIFECYCLE); revertido. AC1: la imagen sin `USER node` corre con uid 0 (el chequeo del verify lo rechaza); la mutación `COPY . .` sin `.dockerignore` NO se pudo completar (el build de prueba falló) y queda sin correr. `e2e:integracion` del Portal contra el staging (con SPKI del intermedio de Caddy): 2/5 pasan; `login.spec.ts` AUP-3-AC4 falla por una aserción vieja del Portal (`Object.keys` esperaba 4 campos y Auth ya devuelve también `appPaused` y `sessionExpired`, AUT-19/22); los dos de `registro.spec.ts` llegan al callback pero terminan en `http://localhost:5173/bienvenida?error=login_invalid` (un Brújula real corriendo en esa máquina contesta el callback). No es un fallo de Auth/staging, pero esos 3 quedan sin verde.
- 2026-12-10 (re-revisión, Opus): (1) `ops/verify.ts`: la allowlist de gitleaks se arma con la ruta exacta de cada `.env*` real encontrado (`(^|/)ruta$`, incluye los cuatro del staging) más `spikes/`; `.env.example` NO entra y el verify lo asegura con tres aserciones (existe, se monta, ninguna regla de la allowlist lo matchea). `pnpm verify` COMPLETO sin otra carga en la máquina: typecheck, lint, test (74 archivos, 563/563), docker build, los tres chequeos de imagen, gitleaks y `pnpm audit --prod` en OK, exit 0. Una corrida intermedia dio `test: FALLA` por un timeout de `login-throttle` (60 s de hook) mientras corrían en paralelo el reset del staging y el e2e; el archivo solo pasa 10/10 y la corrida limpia pasó. (2) `ops/staging/cli.ts`: `down` y `reset` usan `docker compose -p nexo-staging down [-v]` sin `-f` (con `-f` compose valida interpolación y `env_file` y falla justo con archivos faltantes) y `reset` borra los archivos de entorno SOLO si el down salió con 0; probado sin `.env.staging` y sin `.env.auth`: reset exit 0, 0 archivos, y luego up + seed + smoke = 9 ok / 0 FAIL en los dos casos. (3) AC1 `COPY . .`: con un `.dockerignore` mínimo (solo `node_modules`, `.git`, `spikes`, `.env*`, `ops/staging`; sin `.dockerignore` el build falla por un archivo del contexto, `archive/tar: unknown file mode`) la imagen trae `/app/test`, `/app/docs` y `/app/ops`, que el chequeo de contenido del verify rechaza; imagen y archivos de prueba borrados, `.dockerignore` restaurado.
- `e2e:integracion` del Portal contra el staging (re-corrido con el arreglo de `login.spec`): 2/5 pasan (uid inventado y 5 intentos con 429); los otros 3 siguen en `http://localhost:5173/bienvenida?error=login_invalid`: `:5173` está ocupado por un Brújula real (proceso ajeno, no se tocó), así que NO se pueden dar por verdes hasta apagarlo.

## Desvíos respecto del issue

- AC6, mutación `header_up X-Forwarded-For {http.request.header.X-Forwarded-For}`: con Caddy 2.11.9 NO rompe el chequeo (Caddy descarta el XFF de un cliente no confiable antes de evaluar el placeholder; se audita la IP del gateway). La variante literal `header_up X-Forwarded-For 1.2.3.4` sí lo rompe y es la que se anota.
- `staging:smoke` necesita `staging:seed` antes (client del seed); el smoke compara la IP auditada con el gateway fijo `172.29.10.1` (agregado a la red del compose) y limpia `login_throttle` antes de correr porque los frenos por email no se aflojan. "Sin puertos publicados" se verifica con `docker compose ps` y no sondeando `127.0.0.1:3100/:4321` del host (otros procesos de desarrollo los usan).
- `db-roles.test.ts` aplica los SQL con el `psql` del contenedor que publica `TEST_DATABASE_URL` (no hay psql en el host); crea/rota `nexo_auth_owner` y `nexo_auth_app` en el cluster de test y deja los roles (idempotente).
- El guard de correo envuelve también al `Mailer` inyectado en `buildApp` (no solo al SMTP); `isDeliverable` exige una dirección llana (rechaza listas, `<>` y controles). `RECOVERY_IP_LIMIT` figura en el compose por el issue pero hoy no existe en la config.
- Postgres del staging fijado en `postgres:18.4-alpine` y Caddy en `caddy:2.11.9` por versión (no por digest). gitleaks excluye `spikes/` y los `.env` locales; se usa el subcomando `dir` como el Portal.
- `docs/CHANGELOG.md`, `CLAUDE.md` y este issue se reescribieron con LF (el árbol de trabajo estaba en CRLF por autocrlf; el índice ya era LF).
