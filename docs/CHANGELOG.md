# Changelog

## Sin publicar

### ✨ Nuevo
- AUT-1: el repo pasa a ser un servicio que arranca (Node 24 + TypeScript + Fastify + PostgreSQL)
  con `GET /livez` y `GET /readyz`, config validada desde el entorno, logger redactado,
  request ID propio, runner de migraciones (`node-pg-migrate`, sin tablas todavía), tests con
  Vitest contra PostgreSQL real, lint (oxlint + `oxlint-tsgolint`) y `docker-compose.yml`
  para Postgres 18 local.

### 📝 Docs
- `docs/architecture-mvp.md`: la frase de arranque aclara que el fallo al arrancar aplica a la
  configuración inválida; una base de datos caída se refleja en readiness (D1 de AUT-1).
- `CLAUDE.md` y sección "Cómo levantarlo" del README.
