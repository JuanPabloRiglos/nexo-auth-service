# nexo-auth-service — convenciones para agentes

Servicio de identidad central de NEXO (Fastify + PostgreSQL). Diseño en `docs/`
(arquitectura, contratos, modelo de datos, ADRs `AUTH-NNN`). El código y los tests de este
repo son la verdad técnica.

## Estado del repo

- Esqueleto de AUT-1: arranca, tiene `/livez` y `/readyz`, config validada, migraciones
  listas y tests contra PostgreSQL real. Desde AUT-6 hay provider OIDC en `/oidc` y login por el Portal (`src/oidc/`, único
  módulo que importa `oidc-provider`). Config nueva obligatoria: `OIDC_ISSUER`, `OIDC_JWKS`, `OIDC_COOKIE_KEYS` (`pnpm keys:dev`).
- Desde AUT-13 (AUTH-013) Auth se puede exponer detrás de un edge: `HOST` acepta cualquier IP literal o `localhost`, `TRUSTED_PROXIES` (IPs/CIDR, default `127.0.0.1,::1`, obligatoria si `HOST` no es loopback; sin `/0`, ni prefijos < /16 o < /48) es la única regla de "proxy confiable" (`src/security/trusted-proxies.ts`) y alimenta a `trustProxy` de Fastify y al guard (`src/security/proxy-guard.ts`, primer `onRequest`). `AuthConfig.exposure` es `proxied` si `HOST` no es loopback o `NODE_ENV=production` (exige issuer `https`): ahí un peer fuera de la lista da `403 UNTRUSTED_PEER`, `X-Forwarded-Proto` distinto de `https` da `400 INSECURE_TRANSPORT` y un host efectivo (`X-Forwarded-Host` o `Host`) distinto del issuer da `421 MISDIRECTED_REQUEST` (salvo `/livez` y `/readyz`). Siempre, un peer no confiable pierde sus encabezados `Forwarded`/`X-Forwarded-*`/`X-Real-IP`. Las cookies salen `Secure` porque Koa ve `X-Forwarded-Proto: https` de un peer confiable.
- Desde AUT-8 el login frena por email e IP (GCRA en la tabla `login_throttle`; 5 por email y 30 por IP cada 15 min, `LOGIN_*`), acota los hashes
  Argon2 (`HASH_CONCURRENCY` 3 + cola `HASH_QUEUE` 16), tiene un freno grueso por IP en `onRequest` (`REQUEST_LIMIT_PER_MIN`, 300) y audita cada
  intento en `audit_events` (append-only). Todo fallo del login es el mismo 401; los frenos, el mismo 429 `RATE_LIMITED` con `Retry-After`.
- Hay tablas de identidad y organización (AUT-5: usuarios, tenants, memberships, applications,
  accesos, OAuth clients) y un seed de desarrollo: `pnpm db:seed` (variables `SEED_*` en
  `.env.example`; solo dev/test contra una base local; el secreto del client sale una vez por
  stdout). Sin `.env`, exportar las variables y correr `node src/cli/seed-dev.ts`.
- Desde AUT-14 está la base de registro abierto: migración `signup` (`applications.self_signup`,
  `users.display_name`, `signup_challenges`), puerto `Mailer` (`src/mail/`, `nodemailer` solo en
  `src/mail/smtp-mailer.ts`), Mailpit en `docker-compose.yml` (`127.0.0.1:1025`/`8025`), config
  obligatoria `MAIL_SMTP_URL`, `MAIL_FROM` y `SIGNUP_CODE_KEY` (`pnpm keys:dev`), `prompt=create`
  en `/oidc` (interacción a `/registro/<uid>`, `ttl.Interaction` 1800) y `mode`/`signupAllowed`
  en `GET /v1/portal/interactions/:id`. `SEED_APP_SELF_SIGNUP` (default `true`) en el seed.
- Desde AUT-15, `POST /v1/portal/signups`, `/verify` y `/complete` crean cuentas o vinculan la app a una cuenta
  existente desde una interacción válida. El adaptador SMTP intenta el envío después de persistir el desafío. Los
  frenos se configuran con `SIGNUP_*`, el hash comparte el límite del login y el ID token incluye `name` con `profile`.
- Desde AUT-7, `POST /v1/portal/sessions` responde `access: "granted"` (con `continuation`) o `access: "denied"` (sin
  `continuation`; no resuelve la interacción ni crea sesión) y `GET /v1/portal/interactions/:id` suma `homeUrl`
  (`applications.home_url`, revalidada con `src/access/home-url.ts`). `SEED_APP_HOME_URL` (opcional) la carga en el seed.
- Desde AUT-17, cada client tiene `oauth_post_logout_redirect_uris` (a dónde vuelve la persona tras el logout; las expone el
  `ClientStore`; seed `SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS`, default el origen de la primera redirect URI con `/`) y existe
  el flag opcional `OIDC_LOGOUT_UI` (`portal`, default desde AUT-30, desde AUT-20: `logoutSource` propio que
  redirige a `/salir` y rutas `GET`/`POST /v1/portal/logout`; con `library`, las páginas de la librería, esas rutas dan 404). El cierre de la sesión central
  (`endCentralSession`, `src/oidc/revocation.ts`) anda en los dos modos.
- Desde AUT-16, el canje del code devuelve `refresh_token` (rotación en cada uso, sin `offline_access`, tope de 8 h; reuse revoca la
  familia y audita `auth.refresh.reuse_detected`; cualquier falla es `400 invalid_grant`). Contrato en `docs/api/mvp-contracts.md`.
- Desde AUT-19, `POST /v1/portal/interactions/:id/switch-account` ("Entrar con otra cuenta") cierra la sesión central de la interacción (`endCentralSession` con `reason: 'switch_account'`), destruye la interacción y devuelve la `continuation` `/oidc/auth?<params>&prompt=login`; `GET /v1/portal/interactions/:id` suma `sessionExpired`. Contrato en `docs/api/mvp-contracts.md` ("Otra cuenta").
- Desde AUT-18, `pnpm user:suspend <email>` / `pnpm user:reactivate <email>` (`src/cli/user-status.ts`, lógica en `src/identity/user-status.ts`) suspenden o reactivan a una persona; suspender borra todo lo suyo de `oidc_payloads` (columna `account_id`) y revoca sus `sso_sessions`; reactivar no revive nada.
- Desde AUT-22 (base de la Consola, AUTH-012): migración `console-apps` (`applications.owner_user_id`, estado `paused`, `application_accesses.last_login_at`, índice `oidc_payloads_client_id_idx`, scopes `account_write`/`app_create` y 11 acciones `app.*` de auditoría); una app en pausa llega al Portal pero no autoriza a nadie; `POST /v1/portal/sessions` y `signups/verify` suman `reason` (`blocked`/`paused`) tras autenticar, `GET /v1/portal/interactions/:id` suma `appPaused`, el canje del code actualiza `last_login_at` y `revokeClientArtifacts` (`src/oidc/revocation.ts`) queda lista para AUT-25 a AUT-27.
- Desde AUT-28 (AUTH-012 d21), `applications.first_party` (migración `applications-first-party`) marca las apps de NEXO: el alta silenciosa por SSO en el `Check` `nexo_session` vale solo ahí; en una app de terceros la primera vez se pide login. Solo la escriben el seed, `ensureAccountClient` y el operador por SQL, nunca la consola.
- Desde AUT-23 (Consola, AUTH-012 d6), la persona entra a su cuenta por el client reservado `ACCOUNT_CLIENT_ID` (default `nexo-cuenta`; `pnpm account:setup` lo deja listo, idempotente, y `pnpm db:seed` lo llama al final): `GET /v1/portal/account/login` -> `/oidc/auth` (PKCE) -> callback sin canje -> `/cuenta?entrada=1`. `requireAccount` (`src/account/session.ts`, `onRequest`) autentica las rutas `/v1/portal/account/*` con la cookie central (`isSsoSessionValid`, `touch: true`) y `authorizeClient` sobre `nexo-cuenta` (401 sin sesión o sin acceso todavía, 403 bloqueada en la consola); `GET /v1/portal/account` da perfil y apps, `POST /v1/portal/account/logout` cierra la sesión central (`reason: 'account_logout'`). Contrato en `docs/api/mvp-contracts.md` ("Consola").
- Desde AUT-24 (Consola, AUTH-012), `POST /v1/portal/account/apps` conecta una app propia (`src/account/apps.ts`, `validation.ts`, `client-id.ts`): una transacción con Tenant, Application (`owner_user_id`), client confidencial con `secret_hash`, redirect y post-logout, acceso del dueño y auditoría `app.created`; tope `MAX_OWNED_APPS` serializado con `FOR UPDATE` del user, email verificado, y el `clientSecret` sale solo en el 201 (nunca en logs ni auditoría). `GET /v1/portal/account/apps/:clientId` da el detalle (404 igual si no es tuya). Las mutaciones de la consola llevan Origin -> `requireAccount` -> freno `account_write` (+ `app_create` en el alta, `ACCOUNT_WRITE_*`/`APP_CREATE_*`) como `onRequest`; las rutas de la consola validan con `strictValidatorCompiler` (`src/account/strict-validator.ts`, sin coerción ni `removeAdditional`): un tipo incorrecto o un campo extra es 400 `VALIDATION_FAILED`, no se convierte ni se descarta. Contrato en `docs/api/mvp-contracts.md` ("Conectar una app").
- Desde AUT-25 (Consola, AUTH-012), `PATCH` / `DELETE /v1/portal/account/apps/:clientId` y `POST .../secret`, `.../pause`, `.../resume` administran una app propia (`src/account/apps.ts`: `updateOwnedApp`, `rotateOwnedAppSecret`, `setOwnedAppPaused`, `deleteOwnedApp`, cada una una transacción que arranca con `FOR UPDATE` de la app; `validateAppPatch` en `validation.ts`). Orden de errores: Origin -> sesión -> `account_write` -> schema -> 404 -> 409 `APP_SUSPENDED` (también en el DELETE) -> 400 con `details`; el secreto nuevo sale solo en su 200. Todas las rutas nuevas de la consola usan `strictValidatorCompiler` con `additionalProperties: false`. Contrato en `docs/api/mvp-contracts.md` ("Administrar una app").
- Desde AUT-26 (Consola, AUTH-012 d12), `GET /v1/portal/account/apps/:clientId/people` lista las personas de una app propia y `PATCH .../people/:userId` (`{ access: "blocked" | "active" }`) bloquea o reactiva a una persona solo en esa app (`src/account/people.ts`: `listAppPeople`, `setPersonAccess`, sobre `withOwnedApp` de `apps.ts`). Bloquear deja el acceso `suspended` y borra con `revokeClientArtifacts` los artefactos de esa persona en ese client; no toca la Membership, la sesión central ni otras apps, y reactivar no revive nada. El dueño no se bloquea (`409 OWNER_NOT_BLOCKABLE`); el GET funciona también con la app suspendida. Mismo orden de errores y `strictValidatorCompiler` que AUT-25. Contrato en `docs/api/mvp-contracts.md` ("Personas de una app").
- Desde AUT-27 (Consola, AUTH-012 d14/d17), `pnpm app:suspend|app:reactivate <clientId>` y `pnpm app:owner <clientId> <email>` (`src/cli/app-admin.ts`, lógica en `src/account/app-admin.ts`, cada una una transacción con `FOR UPDATE` de la app) permiten a Root suspender (borra los artefactos del client; `invalid_client` en el token porque el `ClientStore` ya no la devuelve), reactivar (siempre a `active`; una `paused` da `app is paused by its owner`) y asignar dueño (sin tope; rechaza `user is not active` si el user está suspendido o su membership/acceso no está activo; permite apps suspendidas o pausadas sin tocar su estado; audita `previousOwnerUserId`; rechaza `ACCOUNT_CLIENT_ID` y clients con más de una redirect o de una post-logout). Audita `app.suspended`, `app.unsuspended` y `app.owner_assigned` con `via: 'cli'`. No usar `app:owner` antes de migrar AUT-28.
- Desde AUT-32, los digests de email e IP de `login_throttle` y el `emailHash` de `audit_events` son HMAC-SHA256 con `PII_HASH_KEY` (obligatoria, >= 43 base64url, `pnpm keys:dev`; `createPiiHasher` en `src/identity/pii-hash.ts`, inyectado en las rutas; sin SHA-256 pelado de PII). `runCleanup` (`src/ops/cleanup.ts`) borra por lotes filas vencidas de `oidc_payloads`/`signup_challenges` (1 día de gracia: nunca un tombstone de refresh antes de `expires_at + 1 día`), `login_throttle`, `sso_sessions` y `audit_events` (`AUDIT_RETENTION_DAYS`, default 90); corre en proceso cada `CLEANUP_INTERVAL_S` (3600; `0` la apaga) con advisory lock (`src/ops/cleanup-scheduler.ts`) o con `pnpm ops:cleanup`. Sin migración.
- Desde AUT-29 (FR-09), la persona recupera su contraseña por email: `POST /v1/portal/password-recovery-requests` (202 siempre igual, piso de 300 ms; el mail sale diferido y sin esperarlo, `src/recovery/`), `POST /v1/portal/password-recoveries/check` y `POST /v1/portal/password-recoveries` (204; transacción con `FOR UPDATE` del user y después el token, `revokeEverythingForUser` de `src/identity/revoke-user.ts` compartido con la suspensión). Tokens de un solo uso como SHA-256 en `password_recovery_tokens`; frenos `RECOVERY_*`. La migración `password-recovery` es la única de la tanda de producción: suma también las acciones `ops.restore.revoked` y `auth.credential.locked` de AUT-31. Contrato en `docs/api/mvp-contracts.md` ("Recuperar la contraseña").
- Desde AUT-30 (despliegue): `Dockerfile` (imagen `nexo-auth-service:<sha|local>`, usuario `node`, `HEALTHCHECK` con `src/cli/healthcheck.ts`, `CMD node src/server.ts`, sin secretos) y `.dockerignore`. El servicio NUNCA migra: `pnpm db:migrate:deploy` (`MIGRATIONS_DATABASE_URL`, credencial del dueño) y `/readyz` da 503 hasta que estén aplicadas todas las migraciones de `migrations/*.sql` (`listMigrationNames` en `src/app.ts`; las de más no frenan). `ops/db/roles.sql` (cluster; contraseñas por `\getenv`, nunca `-v`) y `ops/db/grants.sql` (por base) dan `nexo_auth_owner` / `nexo_auth_app` (solo DML); en desarrollo y tests sigue el usuario único. Correo: `MAIL_DELIVERY` (`sandbox` | `live`; **obligatoria con `NODE_ENV=production`**, default `sandbox` fuera de producción), `MAIL_ALLOWED_RECIPIENTS`, `MAIL_TIMEOUT_MS`; el guard (`src/mail/recipient-policy.ts`, `guarded-mailer.ts`) envuelve cualquier `Mailer` en `buildApp` y en `sandbox` solo entrega a dominios reservados o a la lista (`mail.suppressed` en el log, sin la dirección); `live` exige `NODE_ENV=production`, `smtps:`/`smtp:` con credenciales (STARTTLS obligatorio), host no loopback y `MAIL_FROM` real; el transporte (`buildSmtpTransportOptions`) fija TLS >= 1.2 y los timeouts. `OIDC_LOGOUT_UI` ahora es `portal` por defecto. `pnpm staging:up|seed|smoke|down` (`ops/staging/`, compose `nexo-staging` con Caddy en `https://auth.localhost:8443`, Mailpit en `127.0.0.1:8026`, Postgres en `127.0.0.1:5439`; los `.env.*` del staging, con secretos frescos y separados por mínimo privilegio, los ignora git) y `pnpm verify` (gate local: typecheck, lint, test, build y chequeos de la imagen, gitleaks, `pnpm audit`; `--sin-red` omite el audit). Runbook en `docs/runbooks/deploy.md`.
- **El pipeline del kit (`.claude/pipeline.json`, hooks) se arma después del MVP.** Hasta
  entonces no hay pre-commit que proteja `main`: los agentes no commitean y nunca trabajan
  sobre `main`; commitea Juan. Los issues viven en `docs/issues/`.
- `spikes/` queda fuera del esqueleto: tiene su propio `package.json` y no entra al
  `tsconfig`, al lint ni a Vitest.

## Stack y comandos

- Node 24, pnpm 12, ESM. TypeScript se ejecuta con el type stripping nativo de Node: los
  imports locales llevan la extensión `.ts` (`import { buildApp } from './app.ts'`).
- Sin ORM: SQL explícito con `pg` (un `Pool` único, `src/shared/db.ts`).
- `pnpm db:up` / `pnpm db:down`: Postgres 18 local con docker compose (puerto `127.0.0.1:5437`).
  Copiar `.env.example` a `.env` (credencial local de compose, no secreta).
- `pnpm dev` (con `--watch`), `pnpm start`.
- `pnpm verify` (gate local, AUT-30), `pnpm db:migrate:deploy`, `pnpm staging:up` / `staging:seed` / `staging:smoke` / `staging:down`: ver `docs/runbooks/deploy.md` y `ops/staging/README.md`.
- `pnpm typecheck`, `pnpm lint` (oxlint con `--type-aware`, regla `no-floating-promises`).
- `pnpm test` corre tres projects de Vitest: `unit`, `integration` (sin DB) y `db`. **Necesita
  Docker prendido y Postgres arriba** (`pnpm db:up`). `pnpm test:unit` corre solo `unit`.
- Migraciones con node-pg-migrate, archivos `.sql` (`-- Up Migration` / `-- Down Migration`) en
  `migrations/`: `pnpm db:migrate`, `pnpm db:migrate:down`, `pnpm db:migrate:create <nombre>`.
  Las migraciones son siempre nuevas: nunca se edita una ya aplicada.
- No usar `cd` dentro de este repo en Git Bash (un version manager falla al entrar): usar
  `pnpm --dir <repo> ...` y `git -C <repo> ...`.

## Reglas del servicio

- Config solo desde el entorno, validada por `loadConfig` (`src/shared/config.ts`): los errores
  nombran el campo, nunca el valor. Un `DATABASE_URL` inválido frena el arranque; una DB
  caída NO: el proceso arranca y `/readyz` da 503 (D1 de AUT-1).
- Logs: nunca headers, bodies ni query strings. La redacción de `logger.ts` es defensa en
  profundidad. No loguear errores de `pg` ni clientes enteros: usar `describeDbError`.
- El request ID lo genera siempre el servicio (`req_` + 32 hex).
- ADRs en `docs/adr/`, serie `AUTH-NNN` (hoy `AUTH-001` a `AUTH-013`). Antes de escribir uno,
  verificar que el número esté libre en `main` y en las demás ramas.
