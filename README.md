# NEXO Auth Service

Servicio de identidad central para un portfolio técnico. Este repositorio describe y, en una etapa posterior, implementará autenticación, SSO y autorización de acceso a aplicaciones. El alcance MVP está propuesto para una primera versión demostrable; no representa una implementación existente.

## Alcance MVP

El alcance dual Auth + Realtime como MVP de portfolio está acordado. El diseño técnico, requisitos y parámetros de sesión son propuestas sujetas a review; este repositorio no afirma que estén implementados. El perfil propone cuentas globales `User`, organizaciones `Tenant`, pertenencias `Membership` y habilitaciones `ApplicationAccess`. El alta sería por invitación y el primer método email/password. El servicio no administra roles de negocio de las aplicaciones.

La primera integración de demostración usa un cliente confidencial detrás de un BFF. El perfil de protocolo se implementará mediante una biblioteca OIDC especializada, seleccionada después de AUTH-SPIKE-001. El spike debe comprobar mantenimiento/versiones, integración Fastify, persistencia de sesiones y comportamiento de revocación antes de elegir; no se construirá un protocolo propio.

## Cómo leer la especificación

- [Perfil de arquitectura MVP](docs/architecture-mvp.md): límites de módulos, dependencias y operación.
- [Capacidad de identidad y acceso](docs/specs/active/AUTH-CAP-001-identity-platform.md): objetivo y evolución por etapas.
- [Requisitos MVP](docs/specs/active/AUTH-MVP-001-identity-access.md): alcance y aceptación verificable.
- [Contratos MVP](docs/api/mvp-contracts.md): APIs propias y perfil OIDC esperado.
- [Modelo de datos MVP](docs/data-model-mvp.md): tablas, invariantes y concurrencia.
- [Estrategia de pruebas](docs/testing.md): trazabilidad a requisitos y pipeline futuro.
- [AUTH-009 — Perfil propuesto](docs/adr/AUTH-009-mvp-profile.md): decisiones de alcance para el primer corte.

Los ADR [AUTH-001 a AUTH-008](docs/adr/) y el [modelo conceptual](docs/domain-model.md) conservan las decisiones de dominio. AUTH-009 propone un perfil técnico acotado para el MVP; no reemplaza esos ADR ni fija detalles que dependen del spike.

## Límites explícitos

El MVP no incluye registro público, passkeys, federación social, multi-factor, RBAC de negocio, catálogo global de productos, propagación realtime de revocación, ni una garantía de logout instantáneo de todos los tokens ya emitidos. La autorización de acceso central se limita al Tenant, Membership y ApplicationAccess; cada aplicación mantiene sus propios permisos funcionales.

La especificación complementa los documentos del portfolio: [NEXO-MVP-001](../nexo-architecture/docs/specs/active/NEXO-MVP-001-portfolio.md), [baseline de ingeniería](../nexo-architecture/docs/engineering-baseline.md), [contrato de integración](../nexo-architecture/docs/integration-contract.md), [calidad y operación](../nexo-architecture/docs/quality-and-operations.md) y [roadmap](../nexo-architecture/docs/roadmap.md).

## Cómo levantarlo

Requisitos: Node 24 (`.node-version`), pnpm 12 y Docker.

```sh
pnpm install
cp .env.example .env     # credencial local de compose, no secreta
pnpm db:up               # Postgres 18 en 127.0.0.1:5437
pnpm db:migrate          # sin migraciones todavía: corre sin error
pnpm dev                 # http://127.0.0.1:3100
curl -i http://127.0.0.1:3100/livez    # 200, no toca la DB
curl -i http://127.0.0.1:3100/readyz   # 200 con DB, 503 sin DB
```

Suspender / reactivar a una persona en local (corta sesión, grants y refresh; al reactivar tiene que volver a entrar):

```sh
pnpm user:suspend persona@example.com
pnpm user:reactivate persona@example.com
```

Suspender o reactivar la app de otra persona y asignar dueño a una app existente (p. ej. Brújula, creada por el seed) en local. Salida: `suspended|reactivated app <clientId>`, `unchanged app <clientId> (already <status>)`, `owner set app <clientId> user <uuid>` (con ` (replaced owner <uuid>)` si había dueño; nunca el email). `app:owner` rechaza (`user is not active`, exit 1) a un user suspendido o con membership o acceso a esa app no activos, y permite apps suspendidas o pausadas sin cambiarles el estado. Suspender corta todo lo renovable del client; reactivar siempre deja `active` (una app pausada por su dueño no se reactiva). `app:owner` exige un client con exactamente una redirect URI y a lo sumo una de post-logout, y no usarlo contra una base sin la migración `applications-first-party` (AUT-28):

```sh
pnpm app:suspend brujula-dev
pnpm app:reactivate brujula-dev
pnpm app:owner brujula-dev persona@example.com
```

Dejar listo el client reservado de la consola ("Tu cuenta NEXO", AUTH-012). `pnpm db:seed` ya lo hace al final; en un entorno sin seed, y cada vez que cambia `OIDC_ISSUER`, correr (idempotente; imprime `account client created|updated|unchanged`):

```sh
pnpm account:setup
```

Para verlo junto al Portal como un solo sitio (`https://auth.localhost`) con HTTPS local: [ops/local-proxy/README.md](ops/local-proxy/README.md).

Verificación: `pnpm typecheck`, `pnpm lint` y `pnpm test` (necesita `pnpm db:up`; corre los
projects `unit`, `integration` y `db`). Convenciones para agentes en [CLAUDE.md](CLAUDE.md).
