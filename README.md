# NEXO Auth Service

**Proveedor de identidad OpenID Connect propio: login único (SSO) para un ecosistema de apps, con cuentas globales, acceso por aplicación y una consola self-service para conectar apps.**

Node.js 24 · TypeScript · Fastify 5 · `oidc-provider` · PostgreSQL 18 · Docker

---

## Qué es y qué problema resuelve

Cuando varias aplicaciones comparten usuarios, cada una termina reimplementando login, contraseñas, recuperación y sesiones, con criterios de seguridad distintos. **NEXO Auth** centraliza eso en un único servicio de identidad:

- **Una cuenta, muchas apps.** La persona se registra una vez y entra a cualquier app de NEXO con la misma sesión central (SSO).
- **Las apps no tocan contraseñas.** Se integran por OIDC estándar (Authorization Code + PKCE) y reciben tokens firmados.
- **Acceso decidido en el centro.** Autenticarse no alcanza: el servicio verifica en cada autorización que la persona tenga acceso activo a *esa* app (usuario, organización, membresía y acceso vigentes).
- **Self-service.** Cualquier cuenta puede conectar sus propias apps desde la consola "Tu cuenta NEXO", sin pedirle nada a un administrador.

El protocolo no está hecho a mano: lo implementa [`oidc-provider`](https://github.com/panva/node-oidc-provider) (elegida tras un spike con 46 tests contra PostgreSQL real, ver [AUTH-SPIKE-001](docs/spikes/AUTH-SPIKE-001.md)), encapsulada en un módulo propio (`src/oidc/`, el único que la importa) para poder reemplazarla. Lo que la librería deja a la aplicación (persistencia con consumo atómico, sesión central, reglas de acceso, interacción con la UI) lo resuelve este servicio.

## Características

### Identidad y OIDC

- **Solo Authorization Code + PKCE S256 obligatorio**, sin flujos implícitos ni híbridos. Clients confidenciales con `client_secret_basic` y redirect URIs registradas.
- **Tokens JWT firmados con ES256.** Access token de 300 s con audiencia propia por app (`urn:nexo:app:<id>`, vía resource indicators).
- **Refresh tokens con rotación en cada uso y detección de reuse**: reusar uno revoca toda la familia y queda auditado. Cada refresh revalida usuario, acceso y sesión central.
- **Sesión central SSO** de 8 h absolutas y 30 min de inactividad, en cookie `__Host-nexo_session` (`HttpOnly`, `SameSite=Lax`). El SSO silencioso aplica solo a las apps propias de NEXO (*first-party*); en una app de terceros, la primera vez se pide login.
- **Logout central** (RP-initiated) con pantalla de confirmación propia del Portal: cierra la sesión central y revoca grants, codes y refresh tokens en una transacción.
- **Registro abierto desde la app** con código de verificación por email (`prompt=create`), si la app lo permite.
- **Recuperación de contraseña** por link de un solo uso (30 min, guardado como hash). Completarla cierra todas las sesiones y tokens de la persona.
- **Modelo multi-tenant**: `User` global, `Tenant`, `Membership` y `ApplicationAccess`. Sin acceso activo a la app, no se completa la autorización y el Portal puede mostrarlo.

### Consola "Tu cuenta NEXO"

API para que cada persona administre sus apps (la UI vive en `nexo-auth-portal`):

- **Conectar una app**: crea, en una transacción, organización, aplicación, client confidencial y acceso del dueño. El `clientSecret` se muestra **una sola vez** y se guarda solo como hash. Tope de 3 apps propias por cuenta y email verificado obligatorio.
- **Administrarla**: cambiar URLs, rotar el secreto, pausar y reanudar (pausar corta grants y tokens del client), borrarla con confirmación por nombre.
- **Personas de la app**: listar quién usa la app y bloquear o reactivar a alguien solo en esa app, sin tocar su cuenta ni sus otras apps.

Para el operador hay CLIs auditadas: suspender o reactivar personas (corta todo lo renovable), inutilizar una contraseña, suspender apps de terceros y reasignar dueños.

### Seguridad

| Control | Cómo está implementado |
|---|---|
| Contraseñas | Argon2id (19 MiB, t=2, p=1), con concurrencia acotada (3 en vuelo + cola de 16 por proceso) y hash *dummy* para cuentas inexistentes. |
| Anti-enumeración | Todo fallo de login es el mismo `401`; recuperación de contraseña responde siempre `202` igual, con piso de tiempo. |
| Rate limiting | GCRA sobre PostgreSQL (sirve con varios procesos): login 5 por email y 30 por IP cada 15 min, más frenos propios de registro, recuperación y consola. Freno grueso de 300 req/min por IP. En el login, todo freno (IP, email, cola de hashes llena) da el mismo `429 RATE_LIMITED` con `Retry-After`. |
| Datos personales | Emails e IPs de frenos y auditoría como HMAC-SHA256 con clave (`PII_HASH_KEY`), nunca en claro. Retención de auditoría configurable (90 días por defecto) y limpieza periódica de tablas efímeras. |
| Auditoría | Tabla `audit_events` append-only: el rol de la app no tiene `DELETE`; la purga pasa por una función `SECURITY DEFINER` con piso de 7 días. |
| Mínimo privilegio en la base | Dos roles: `nexo_auth_owner` (migraciones) y `nexo_auth_app` (solo DML). El servicio nunca migra solo. |
| Proxy confiable | `TRUSTED_PROXIES` es la única regla: un peer no confiable pierde sus `X-Forwarded-*` y, en modo expuesto, recibe `403`; transporte no HTTPS da `400` y host distinto del issuer `421`. |
| Edge (Caddy) | TLS, HSTS, `X-Frame-Options DENY`, `nosniff` y `Content-Security-Policy: frame-ancestors 'none'` en las respuestas de Auth; body máximo de 32 KiB; `/livez` y `/readyz` no publicados. |
| CSRF y validación | Origin estricto en las mutaciones del Portal; las rutas de la consola validan sin coerción ni descarte de campos (un campo extra es `400`). |
| Correo | Guard `sandbox`/`live`: fuera de producción solo se entrega a dominios reservados o a una lista explícita; `live` exige STARTTLS/TLS ≥ 1.2 y credenciales. |
| Logs | Sin headers, bodies ni query strings; redacción como defensa en profundidad; request ID generado por el servicio. |
| Configuración | Validada al arrancar; los errores nombran el campo, nunca el valor. |

Las [pruebas de seguridad del 2026-12-10](docs/seguridad/2026-12-10-pruebas-seguridad.md) contra el staging local (OIDC, sesión, enumeración, proxy, autorización cruzada, roles de base, logs) no encontraron hallazgos críticos, altos ni medios; los 4 hallazgos bajos de defensa en profundidad se atendieron (B1–B4).

## Cómo encaja en NEXO

NEXO es un conjunto de servicios propios. Este repo es el emisor de identidad; la UI de login, registro y consola vive en **`nexo-auth-portal`** (Astro SSR) y se sirve en el mismo origen público; **`nexo-realtime-service`** es un proceso aparte con su propia persistencia, y Auth no depende de él para autorizar.

```mermaid
flowchart LR
    U["Persona (navegador)"] -->|HTTPS| E["Edge Caddy<br/>TLS + cabeceras"]
    E -->|"/oidc/*, /v1/*"| A["nexo-auth-service<br/>Fastify + oidc-provider"]
    E -->|resto| P["nexo-auth-portal<br/>UI Astro SSR"]
    A --> DB[("PostgreSQL 18")]
    A -->|SMTP| M["Correo"]
    U --> B["BFF de una app NEXO"]
    B -->|"Code + PKCE, canje y refresh"| E
    B -.->|"ticket atado al exp del access token"| RT["nexo-realtime-service"]
```

Cada app se integra con un **BFF** (backend-for-frontend) que guarda los tokens del lado servidor; el navegador nunca los ve. Detalle del flujo en [architecture-mvp.md](docs/architecture-mvp.md) y del contrato en [mvp-contracts.md](docs/api/mvp-contracts.md).

## Stack

| Capa | Elección |
|---|---|
| Runtime | Node.js 24 con *type stripping* nativo (TypeScript sin build), ESM, pnpm 12 |
| HTTP | Fastify 5 + `@fastify/middie` (monta `oidc-provider`) |
| Protocolo | `oidc-provider` 9.15.1 con adapter propio sobre PostgreSQL |
| Datos | PostgreSQL 18, SQL explícito con `pg` (sin ORM), migraciones `.sql` con `node-pg-migrate` |
| Validación | TypeBox + Ajv |
| Hashing | `@node-rs/argon2` (Argon2id) |
| Correo | `nodemailer` aislado tras un puerto `Mailer`; Mailpit en local |
| Calidad | Vitest, oxlint (`--type-aware`), TypeScript 7, gitleaks, `pnpm audit` |
| Operación | Docker multi-stage, Docker Compose, Caddy, GitHub Actions |

## Arquitectura en breve

Monolito modular por features (`src/identity`, `src/access`, `src/oidc`, `src/signup`, `src/recovery`, `src/account`, `src/sessions`, `src/security`, `src/ops`…). Los casos de uso no reciben objetos de Fastify; los adaptadores (PostgreSQL, correo, OIDC) quedan en los bordes. Las operaciones sensibles son transacciones con `FOR UPDATE` explícito.

- [Arquitectura MVP](docs/architecture-mvp.md): módulos, pipeline de hooks, modo expuesto y flujo de autorización.
- [Modelo de datos](docs/data-model-mvp.md) y [modelo de dominio](docs/domain-model.md).
- [Contratos de API](docs/api/mvp-contracts.md): perfil OIDC, refresh, logout, consola, recuperación y errores.
- ADRs: [AUTH-001](docs/adr/AUTH-001-application-access.md) a [AUTH-013](docs/adr/AUTH-013-trusted-proxy-exposure.md). Los de más peso para leer primero: [AUTH-009, perfil técnico](docs/adr/AUTH-009-mvp-profile.md), [AUTH-011, ciclo de vida de la sesión](docs/adr/AUTH-011-session-lifecycle.md), [AUTH-012, consola self-service](docs/adr/AUTH-012-self-service-app-console.md) y [AUTH-013, proxy confiable](docs/adr/AUTH-013-trusted-proxy-exposure.md).

## Seguridad y operación

- **Imagen Docker** multi-stage con base fijada por digest, usuario no root, `HEALTHCHECK` y sin secretos, `.env`, tests ni devDependencies adentro (el gate lo comprueba).
- **Migraciones explícitas**: `pnpm db:migrate:deploy` con la credencial del dueño; `/readyz` responde `503` hasta que el esquema esté al día. Una base caída no impide arrancar: `/livez` sigue en `200` y `/readyz` en `503`.
- **Backups cifrados** con AES-256-GCM (`node:crypto`) y manifiesto con `sha256`. El **restore** verifica el archivo antes de crear nada, restaura en una base aislada, migra lo que falte y **revoca todas las sesiones y tokens** previos. Un *drill* automatizado (`pnpm test:drill`) hace backup y restore reales y verifica que nada anterior al backup dé acceso. Ver [runbook de backup y restore](docs/runbooks/backup-restore.md).
- **Staging local** con la misma topología que producción (Caddy con TLS, `NODE_ENV=production`, roles separados, Mailpit): [ops/staging/README.md](ops/staging/README.md).
- **Compose de producción** detrás de un Caddy compartido, con un archivo de entorno por contenedor, redes internas y hardening; `pnpm prod:check` lo renderiza y falla ante regresiones: [ops/prod/README.md](ops/prod/README.md).
- **CI en GitHub Actions** ([ci-cd.yml](.github/workflows/ci-cd.yml)): en cada PR y push a `main`/`dev` levanta PostgreSQL 18.4 y corre `pnpm verify` completo. El job de deploy por SSH está **apagado** hasta que exista el servidor (se habilita con la variable `VPS_DEPLOY=true`). Ver [AUT-35](docs/issues/AUT-35.md).

## Límites explícitos

Lo que este servicio **no** hace hoy, a propósito:

- **Sin MFA, passkeys ni login social.** El único método es email + contraseña (y código por email para el registro).
- **Sin invitaciones administradas**: la spec original las contemplaba, pero el alta implementada es el registro abierto iniciado desde la app ([AUTH-010](docs/adr/AUTH-010-open-signup-from-app.md)).
- **Sin roles ni permisos de negocio.** Auth decide si alguien puede entrar a una app; lo que hace adentro lo decide cada app.
- **Perfil OIDC acotado**: sin endpoints de `userinfo`, introspección ni revocación de tokens, sin registro dinámico de clients, PAR ni DPoP. Solo clients confidenciales.
- **Sin logout instantáneo global**: un access token ya emitido vale hasta su `exp` (300 s). Logout y suspensión cortan sesión central, codes y refresh tokens, no los access tokens en vuelo.
- **Sin propagación en tiempo real de revocaciones** hacia otros servicios.
- **Una sola réplica**: el freno grueso por IP vive en memoria; escalar horizontalmente está anotado como deuda en el [runbook de deploy](docs/runbooks/deploy.md).
- **Root sin pantalla**: la administración de plataforma es por CLI.

## Empezar en local

Requisitos: Node 24 (`.node-version`), pnpm 12 y Docker.

```sh
pnpm install
cp .env.example .env        # credencial local de compose, no secreta
pnpm keys:dev               # imprime OIDC_JWKS, OIDC_COOKIE_KEYS, SIGNUP_CODE_KEY y PII_HASH_KEY: pegalas en .env
pnpm db:up                  # PostgreSQL 18 en 127.0.0.1:5437 y Mailpit (bandeja en http://127.0.0.1:8025)
pnpm db:migrate
pnpm db:seed                # opcional: tenant, app de ejemplo "Brújula" con su client y un usuario (definí SEED_USER_PASSWORD en .env)
pnpm dev                    # http://127.0.0.1:3100

curl -i http://127.0.0.1:3100/livez     # 200, no toca la base
curl -i http://127.0.0.1:3100/readyz    # 200 con la base migrada, 503 si no
```

El seed imprime el secreto del client una sola vez por stdout. Para ver Auth y Portal juntos como un solo sitio en `https://auth.localhost` (HTTPS local con Caddy), seguí [ops/local-proxy/README.md](ops/local-proxy/README.md).

<details>
<summary>Operación de cuentas y apps por CLI</summary>

```sh
pnpm user:suspend <email|userId>         # corta sesión, grants y refresh; al reactivar tiene que volver a entrar
pnpm user:reactivate <email|userId>
pnpm user:lock-password <email|userId>   # inutiliza la contraseña; la recuperación por email sigue funcionando
pnpm app:suspend <clientId>              # Root suspende la app de otra persona
pnpm app:reactivate <clientId>
pnpm app:owner <clientId> <email>        # asigna dueño a una app existente
pnpm account:setup                       # deja listo el client de la consola (idempotente; db:seed ya lo corre)
pnpm ops:cleanup                         # limpieza manual de filas vencidas (también corre en proceso)
```

Las salidas nunca imprimen el email. Detalle de cada comando en [CLAUDE.md](CLAUDE.md) y en el [CHANGELOG](docs/CHANGELOG.md).

</details>

## Calidad

`pnpm verify` es el gate del repo: el mismo comando corre en local y en CI. Ejecuta todos los pasos aunque alguno falle y termina en error si falló cualquiera:

1. `typecheck` (TypeScript) y `lint` (oxlint con reglas type-aware, p. ej. `no-floating-promises`).
2. `test`: Vitest en tres projects, `unit`, `integration` y `db`.
3. Drill de backup y restore.
4. `prod:check` del compose de producción.
5. `docker build` y chequeos de la imagen: usuario no root, `HEALTHCHECK`, sin secretos en `Env`, sin archivos de entorno, tests ni devDependencies, y arranque fallido sin eco de secretos.
6. `gitleaks` sobre el repo.
7. `pnpm audit --prod` (nivel `high`; `--sin-red` lo omite).

Los tests son más de 90 archivos; la mayoría (`test/db/`) corre contra **PostgreSQL real** en bases efímeras, incluidos flujos OIDC de punta a punta con `openid-client` como app consumidora. `pnpm test` necesita `pnpm db:up`. La estrategia y la trazabilidad requisito → evidencia están en [docs/testing.md](docs/testing.md).

## Despliegue

Variables, orden de despliegue, rollback, primera puesta en marcha y smoke posterior: [docs/runbooks/deploy.md](docs/runbooks/deploy.md). Compose y archivos de entorno del host: [ops/prod/README.md](ops/prod/README.md).

## Documentación

| Documento | Para qué |
|---|---|
| [Capacidad de identidad y acceso](docs/specs/active/AUTH-CAP-001-identity-platform.md) | Objetivo y evolución por etapas |
| [Requisitos MVP](docs/specs/active/AUTH-MVP-001-identity-access.md) | Alcance y criterios de aceptación |
| [Arquitectura MVP](docs/architecture-mvp.md) | Límites de módulos, dependencias y operación |
| [Contratos de API](docs/api/mvp-contracts.md) | APIs propias y perfil OIDC |
| [Modelo de datos](docs/data-model-mvp.md) | Tablas, invariantes y concurrencia |
| [ADRs](docs/adr/) | Decisiones AUTH-001 a AUTH-013 |
| [Spike OIDC](docs/spikes/AUTH-SPIKE-001.md) | Por qué `oidc-provider` y cómo se probó |
| [Issues](docs/issues/) | Cada entrega (AUT-*) con decisiones y criterios de aceptación |
| [Pruebas de seguridad](docs/seguridad/2026-12-10-pruebas-seguridad.md) | Resultado y reproducción |
| [Runbook de deploy](docs/runbooks/deploy.md) · [Backup y restore](docs/runbooks/backup-restore.md) | Operación |
| [CHANGELOG](docs/CHANGELOG.md) | Historial de cambios |
| [CLAUDE.md](CLAUDE.md) · [AGENTS.md](AGENTS.md) | Convenciones del repo para agentes |

Los documentos de diseño marcan qué quedó como propuesta; ante una diferencia, el código y los tests son la verdad técnica.

## Estado

Versión `0.1.0`, MVP de portfolio en desarrollo activo. Todavía **no está desplegado**: el compose de producción, los runbooks y el CI están listos, y el deploy automático espera al servidor. La deuda conocida (escaneo de la imagen, recalibrar límites con tráfico real, varias réplicas, backup programado fuera del host) está en la sección "Deuda conocida" del [runbook de deploy](docs/runbooks/deploy.md).
