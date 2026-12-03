# Changelog

## Sin publicar

### ✨ Nuevo
- AUT-7: sin acceso a la app, no se entra, y el Portal lo puede mostrar. `POST /v1/portal/sessions` responde `{data:{access:"granted",continuation}}` o, con credenciales correctas pero sin acceso (membresía, access, app o tenant no activos), `{data:{access:"denied"}}` sin `continuation`: la interacción no se resuelve ni se crea sesión central (antes devolvía una `continuation` que terminaba en `error=access_denied`). El registro (AUT-15) no cambia. `GET /v1/portal/interactions/:id` suma `homeUrl` (`applications.home_url` revalidada por `parseHomeUrl`, o `null`). Migración nueva `application-home-url` (columna nullable y CHECK `applications_home_url_check`). Seed: `SEED_APP_HOME_URL` (default: origen de la primera redirect URI; vacía = sin URL), reconciliada en corridas siguientes. Sin dependencias nuevas. Orden de merge con el Portal: AUT-7, AUP-4, AUP-5.
- AUT-15: registro por código de email desde una interacción OIDC. `POST /v1/portal/signups`, `/verify` y `/complete`
  emiten el desafío, verifican el código y crean una cuenta nueva o vinculan una existente a la app. El alta y el vínculo
  son transaccionales. Los frenos `SIGNUP_*` usan GCRA, el reenvío de 60 s solo aplica al mismo email y `profile`
  habilita el claim `name`. El índice parcial nuevo permite reconocer códigos reemplazados. Si dos verificaciones
  compiten por el último intento, la auditoría lee el contador persistido para distinguir un desafío agotado de uno vencido.
- AUT-15, Paso 0: se documentan `prompt=create` y `prompt_values_supported`. Se retiró `maskedEmail?` de la fila
  del GET de interacción porque ese campo nunca formó parte de la respuesta.
- AUT-14: base del registro abierto desde la app (sin endpoints de registro todavía):
  - Migración `signup`: `applications.self_signup` (default `false`), `users.display_name` (nullable, 1-80 chars), tabla `signup_challenges` (con CHECKs e índice único parcial de un desafío vivo por interacción), y ampliación de `login_throttle.scope` (`signup_email`, `signup_ip`, `signup_verify_ip`, `signup_verify_email`) y `audit_events.action` (`auth.signup.*`).
  - Puerto `Mailer` (`src/mail/mailer.ts`) y adaptador SMTP (`src/mail/smtp-mailer.ts`, `to` como objeto para evitar parseo de listas/nombres, inyectable en `AppDeps.mailer` con fake en memoria para tests). Dependencia nueva: `nodemailer` 10.6.3 (`@types/nodemailer` 8.0.2 en dev); se elige en lugar de implementar SMTP a mano (STARTTLS, AUTH, escape de puntos, encoding de headers) para evitar bugs de protocolo y mantener el adaptador aislado en un único archivo.
  - Mailpit (`axllent/mailpit:v1.34.0`) en `docker-compose.yml` (loopback `127.0.0.1:1025` SMTP y `127.0.0.1:8025` bandeja web).
  - Config obligatoria nueva: `MAIL_SMTP_URL`, `MAIL_FROM` (sin caracteres de control) y `SIGNUP_CODE_KEY` (generada también por `pnpm keys:dev`).
  - OIDC (`src/oidc/`): soporte de `prompt=create` antes de `login` con `interactions.url` a `/registro/<uid>`, `finishLogin` resuelve también `create` (`create: {}`), `discovery.prompt_values_supported = ['none', 'login', 'create']`, `ttl.Interaction` 1800 s, y `GET /v1/portal/interactions/:id` devuelve `mode` (`login` | `signup`) y `signupAllowed`.
  - Seed (`pnpm db:seed`): `SEED_APP_SELF_SIGNUP` (default `true`) reconciliado en `applications.self_signup`.
- AUT-8: el login no delata cuentas y frena los intentos. `POST /v1/portal/sessions` limita por email normalizado (5 cada 15 min) y por IP (30 cada 15 min) con GCRA sobre PostgreSQL (tabla `login_throttle`, un solo statement atómico, sin reset al login correcto) antes de calcular cualquier hash; el mismo 429 `RATE_LIMITED` con `Retry-After` para IP, email, cuenta existente o no, cola de hashes llena y un freno grueso por IP (300 requests/min, en memoria, también `/oidc/*`). Hashes Argon2 acotados a 3 en vuelo y cola de 16 por proceso. Cada intento queda en `audit_events` (append-only, sin password ni email en claro). Config nueva: `LOGIN_EMAIL_LIMIT`, `LOGIN_IP_LIMIT`, `LOGIN_WINDOW_S`, `HASH_CONCURRENCY`, `HASH_QUEUE`, `REQUEST_LIMIT_PER_MIN`. Dos migraciones nuevas. `HOST` sigue solo loopback hasta AUT-13.
- AUT-6: login de punta a punta (lado servicio). Provider OIDC (`oidc-provider` 9.15.1, solo en `src/oidc/`) montado en `/oidc`: Code + PKCE S256, ID token y access token JWT ES256 de 300 s con audiencia `urn:nexo:app:<application id>`, clients desde `oauth_clients` con el secreto comparado contra la base en cada llamada, sesión central `sso_sessions` (8 h absolutas, 30 min sin uso), rutas del Portal `GET /v1/portal/interactions/:id` y `POST /v1/portal/sessions` (401 único, Origin estricto), `authorizeClient` (FR-06), dos migraciones (`oidc_payloads`, `sso_sessions`), config `OIDC_ISSUER`/`OIDC_JWKS`/`OIDC_COOKIE_KEYS` y `pnpm keys:dev`. Hasta AUT-8 el login es solo local (`HOST` loopback). Dependencias: `oidc-provider`, `@fastify/middie`; dev: `jose`, `openid-client`.
- AUT-5: primeras tablas (`users`, `user_emails`, `credentials`, `tenants`, `memberships`, `applications`, `application_accesses`, `oauth_clients`, `oauth_redirect_uris`, tres migraciones nuevas con PK/FK/UNIQUE/CHECK y la FK compuesta que impide cruzar tenants) y el comando `pnpm db:seed`: deja un tenant, la application `brujula` con su OAuth client confidencial y un usuario activo con password Argon2id. Idempotente (advisory lock), solo desarrollo contra una base local, y el secreto del client se entrega una sola vez por stdout (se guarda como SHA-256). Módulos `identity/password`, `identity/email` y `oauth/client-secret`. Dependencia nueva: `@node-rs/argon2` 2.2.2.
- AUT-4: proxy local con Caddy (`ops/local-proxy/`): Auth y Portal como un solo sitio en `https://auth.localhost` (CA interna de Caddy, solo loopback, límite de body de 32 KiB, cabeceras de proxy saneadas). Scripts `pnpm proxy`, `proxy:test` y `proxy:smoke`; guía con la confianza en la CA. Decisión: el proxy vive en este repo (sin ARCH-003).
- AUT-1: el repo pasa a ser un servicio que arranca (Node 24 + TypeScript + Fastify + PostgreSQL)
  con `GET /livez` y `GET /readyz`, config validada desde el entorno, logger redactado,
  request ID propio, runner de migraciones (`node-pg-migrate`, sin tablas todavía), tests con
  Vitest contra PostgreSQL real, lint (oxlint + `oxlint-tsgolint`) y `docker-compose.yml`
  para Postgres 18 local.

### 📝 Docs
- `docs/architecture-mvp.md`: la frase de arranque aclara que el fallo al arrancar aplica a la
  configuración inválida; una base de datos caída se refleja en readiness (D1 de AUT-1).
- `CLAUDE.md` y sección "Cómo levantarlo" del README.
