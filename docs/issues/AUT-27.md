# AUT-27 · Root suspende o reactiva apps de otros y asigna dueño (CLI, sin pantalla)

<!-- Issue de la épica "Consola de NEXO" (código PROVISORIO). Fecha: 2026-12-09. Rama: feat/AUT-27-cli-apps, sacada de `dev`
DESPUÉS de que AUT-23 esté mergeada. Decisión: ADR AUTH-012 d14, d17. Orquestado por Opus; crítico Fable; implementa Sonnet;
revisa Opus. -->

**Sprint:** a definir (épica Consola) · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`docs/adr/AUTH-012-self-service-app-console.md`, `docs/issues/AUT-18.md` (la CLI de referencia: contrato de salida, exit codes,
auditoría con `via: 'cli'`) y `docs/issues/AUT-22.md`. Estándares: `~/.claude/standards/operability-standards.md`.
**Trazabilidad:** AUTH-012 d14 y d17 · decisión de producto: "Root (Juan) puede suspender apps de otros: alcanza con CLI, sin
pantalla" · diseño D-con-app (Brújula aparece como app de Juan).
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** AUT-22 → AUT-23 → **AUT-27**. Va después de AUT-23 porque rechaza `ACCOUNT_CLIENT_ID`, la config y la app
reservada que nacen ahí (D3). En paralelo con AUT-28, AUT-24, AUT-25 y AUT-26 (no toca `src/account/routes.ts`). La
usa la sesión principal después del merge de AUT-24 para asignarle Brújula a Juan en el stack de integración. **No usar
`app:owner` contra una base hasta que AUT-28 esté migrada en ella:** el backfill de `first_party` marca `true` solo las
apps con `owner_user_id IS NULL`; si Brújula ya tiene dueño al migrar, queda `false` y pierde el SSO silencioso.

---

## 🎯 Objetivo

Que Juan, como operador, pueda (1) suspender una app de cualquiera (por abuso, phishing) y reactivarla, sin que el dueño
la pueda reactivar desde la consola, y (2) asignar el dueño de una app que ya existe (Brújula, creada por el seed) para que
aparezca en "Tus apps" de su cuenta, como en el diseño.

**Qué hay hoy (verificado):** `applications.status = 'suspended'` existe desde AUT-5
(`migrations/1795798773001_organization.sql:38`) y ya corta todo: el `ClientStore` no devuelve la app
(`src/oidc/adapter.ts:165-166`) y `authorizeClient` la niega (`src/access/authorize-client.ts:33`). No hay forma de ponerlo.
La CLI de referencia es `src/cli/user-status.ts` (AUT-18).

## 📜 Contrato (CLI, la usa Juan u operación)

```bash
pnpm app:suspend <clientId>            # node --env-file=.env src/cli/app-admin.ts suspend <clientId>
pnpm app:reactivate <clientId>         # … reactivate <clientId>
pnpm app:owner <clientId> <email>      # … owner <clientId> <email>
```

- Salida por stdout: `suspended app <clientId>`, `reactivated app <clientId>`, `unchanged app <clientId> (already <status>)`,
  `owner set app <clientId> user <uuid>`. **Nunca el email.** Exit 0.
- `clientId` inexistente → `app not found` (stderr), exit 1. Email inexistente → `user not found`, exit 1.
  `reactivate` de una app `paused` (la pausó el dueño) → `app is paused by its owner`, exit 1 (root no la reactiva por él).
  Sin args o acción desconocida → uso, exit 2.

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | Lógica en `src/account/app-admin.ts`: `suspendApp`, `reactivateApp`, `assignOwner`, cada una en una transacción con `SELECT … FROM applications … FOR UPDATE`. CLI en `src/cli/app-admin.ts` y scripts en `package.json` con `--env-file=.env`, como `user:suspend`. | Mismo molde que AUT-18. |
| D2 | **Suspender:** `status = 'suspended'`, `applications.security_version + 1` (columna de `1795798773001_organization.sql:35`; hoy solo un contador: el código lee únicamente `users.security_version`, `src/sessions/sso-sessions.ts:69`; lo que corta es el `status` más `revokeClientArtifacts`), `revokeClientArtifacts(client, { clientId })`, auditoría `app.suspended` (`actor_user_id NULL`, `request_id` con `generateRequestId()`, `ip NULL`, `metadata { clientId, via: 'cli' }`). Desde `active` o `paused`. **Reactivar:** solo desde `suspended`, **siempre a `active`**, aunque la app estuviera `paused` antes de la suspensión (no se guarda el estado anterior: si el dueño la quiere en pausa, la vuelve a pausar desde la consola); `app.unsuspended`; no revive nada. | AUTH-012 d14. Guardar el estado previo pide una columna más para un caso raro. |
| D3 | **Asignar dueño:** `owner_user_id = <user>` (reemplaza al anterior si había), `linkApplication(client, userId, app)` para que tenga acceso, auditoría `app.owner_assigned` `{ clientId, targetUserId, via: 'cli' }`. **No** mira el tope de 3 (acción de operador). Rechaza `ACCOUNT_CLIENT_ID` (la app reservada de la consola no tiene dueño) con `app not found`. **Precondición de forma:** el client tiene que tener **exactamente una** fila en `oauth_redirect_uris` y **a lo sumo una** en `oauth_post_logout_redirect_uris`; si no, falla sin cambios con `app has <N> redirect uris` o `app has <N> post-logout uris` (stderr, exit 1). `home_url` `NULL` se acepta (la consola muestra "Sin dirección cargada", AUP-20). | AUTH-012 d4 y d17. La consola solo sabe editar una redirect y una post-logout (AUT-25 D2 reemplaza todas las filas): asignar dueño a un client con varias (el seed admite N, `src/cli/seed-config.ts:18`, `:81-88`, `:95-103`) haría que el primer PATCH borre las demás. |
| D4 | Docs: `README.md` (cómo suspender una app y asignar Brújula en local), `docs/api/mvp-contracts.md` (en la fila `PATCH /v1/platform/tenants/{tenantId}/applications/{applicationId}`: en el MVP es CLI), `CLAUDE.md`. | — |

## 🚫 Fuera de alcance

- Pantalla de root, listado de todas las apps, endpoint HTTP (S3).
- Avisarle al dueño que su app fue suspendida (la consola muestra el estado, AUP-18).

## 🧱 Límites duros

- La CLI no imprime ni loguea el email, hashes ni config. Sin dependencias nuevas.

## 🪜 Pasos (tests primero)

1. **Tests en rojo:** `test/db/app-admin.test.ts` (AC1 a AC4, AC7 y AC8) y `test/db/app-admin-cli.test.ts` (AC5), con el harness de
   `test/db/user-status-cli.test.ts`.
2. D1 a D3, scripts. Docs (D4), `docs/CHANGELOG.md`.
3. `pnpm typecheck`, `pnpm lint`, `pnpm test`.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Suspender.** App activa con un refresh vigente: `suspendApp` → `status = 'suspended'`, el refresh → `invalid_grant`, `/oidc/auth` con su `client_id` → error de la librería, un `app.suspended` con `via: 'cli'`. Segunda vez → `unchanged`, sin auditoría. | Suspender sin revocar (al reactivar, el refresh revive). |
| AC2 | **Reactivar.** Después de AC1: `reactivateApp` → `active`; el refresh viejo sigue `invalid_grant`; un login nuevo entra. Sobre una app `paused` → error `app is paused by its owner` y sigue `paused`. | Reactivar desde `paused`. |
| AC3 | **Asignar dueño.** `assignOwner(brujula, juan)` → `owner_user_id` = Juan, Juan con acceso activo, un `app.owner_assigned`; `GET /v1/portal/account` de Juan la lista en `ownedApps`. Con 3 apps propias igual se asigna. Con `nexo-cuenta` → `app not found`. | Exigir el tope en la CLI. |
| AC4 | Suspender a la app de A no toca las de B. | — |
| AC5 | **CLI.** Exit codes y líneas de contrato; la salida de `app:owner` no contiene el email. | Imprimir el email. |
| AC6 | La suite previa sigue en verde. | — |
| AC7 | **Precondición de forma.** Client con 2 redirect URIs → `assignOwner` falla con `app has 2 redirect uris`, exit 1, `owner_user_id` sigue `NULL`, sin auditoría ni acceso nuevo. Con 1 redirect y 2 post-logout → `app has 2 post-logout uris`. Con 1 redirect, 0 post-logout y `home_url NULL` → se asigna. | Asignar dueño sin mirar las URIs (el primer PATCH de la consola borra las demás). |
| AC8 | **Reactivar desde una pausa previa.** App `paused` → `suspendApp` → `reactivateApp` → `status = 'active'`. | Guardar y restaurar `paused`. |

## ❓ Decisiones para Juan

- Ninguna.

## 📈 Progreso

- 2026-12-09: issue armado por el orquestador (Opus) sobre AUTH-012.
- 2026-12-10: implementado (sin commitear): `src/account/app-admin.ts`, `src/cli/app-admin.ts`, scripts `app:*`, tests `test/db/app-admin.test.ts` y `app-admin-cli.test.ts` (AC1 a AC5, AC7, AC8), README, contratos, CLAUDE.md y CHANGELOG. Desvío: una app suspendida da `invalid_client` (401) en el refresh, no `invalid_grant`, porque el `ClientStore` no la devuelve; el refresh queda igual rechazado. Falta: revisión.
- 2026-12-10: decisiones del coordinador aplicadas: `app:owner` rechaza user suspendido o con membership/acceso no activos (`user is not active`, sin cambios ni auditoría; sin credencial pero activo se permite), permite apps suspendidas/pausadas sin tocar el estado, y audita `previousOwnerUserId` (la CLI avisa `(replaced owner <uuid>)`). Tests en AC3. Desvío aceptado: refresh de app suspendida da `invalid_client`.
