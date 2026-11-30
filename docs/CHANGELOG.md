# Changelog

## Sin publicar

### ✨ Nuevo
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
