# Changelog

## Sin publicar

### ✨ Nuevo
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
