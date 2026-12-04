# AUT-18 · Suspender a un usuario revoca sus grants; al reactivarlo tiene que volver a entrar (CLI mínima)

<!-- Issue detallado de la épica S2 "Sesión que dura y se cierra bien" (tarjeta AUT-9). No es una spec del pipeline.
Fecha: 2026-12-04 (revisado tras la crítica de Fable). Rama: feat/AUT-18-suspension, sacada de `dev` DESPUÉS de que
AUT-20 esté mergeada. Decisión: AUTH-009 d6 y AUTH-011 d6. Orquestado por Opus; crítico Fable; implementa Codex; revisa Opus. -->

**Sprint:** S2 · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`, `docs/adr/AUTH-011-session-lifecycle.md`,
`docs/issues/AUT-16.md` (`consume()`, `afterConsume`, auditoría) y `docs/issues/AUT-20.md` (`src/oidc/revocation.ts`).
Estándares: `~/.claude/standards/backend-architecture-standards.md`, `database-architecture-standards.md` y
`operability-standards.md` (CLI).
**Trazabilidad:** AUTH-009 d6 ("Suspender a un usuario revoca sus grants: al reactivarlo tiene que volver a iniciar
sesión") · FR-07 · AUTH AC 9 (suspensión) · spike hallazgo 3 · `mvp-contracts.md:30` (endpoint futuro).
**Commits:** el implementador no commitea. Con la revisión aprobada, el orquestador commitea y mergea a `dev`.

**🔀 Orden de merge:** (AUT-16 ∥ AUT-17) → AUT-20 → **AUT-18**. **Depende de AUT-20** (`revocation.ts`) y de AUT-16
(acciones de auditoría, `afterConsume`). **En paralelo con AUT-19 y con AUP-14** (AUT-19 no toca `adapter.ts` ni las
migraciones). No tiene consumidor en el Portal.

---

## 🎯 Objetivo

Poder suspender a una persona y que eso **corte ya** todo lo renovable que tiene: sesión central, grants, refresh tokens
y codes. Al reactivarla, no "revive" nada viejo: tiene que iniciar sesión de nuevo.

**Qué hay hoy (verificado):**

- **No existe ningún mecanismo para suspender.** `users.status` admite `suspended`
  (`migrations/1795798773000_identity.sql:12`) y el login lo respeta (`src/identity/authenticate.ts:50`), pero no hay
  endpoint ni CLI: `grep suspend src/` solo encuentra lecturas. `PATCH /v1/platform/users/{userId}` está solo en papel
  (`docs/api/mvp-contracts.md:30`) y necesita las APIs de administración con token de management (S3).
- Las barreras de lectura ya existen: `findAccount` exige `u.status = 'active'` (`src/oidc/index.ts:69`) y
  `isSsoSessionValid` compara `security_version` y `status` (`src/sessions/sso-sessions.ts:57-59`).
- **El hueco** (hallazgo 3 del spike, `docs/spikes/AUTH-SPIKE-001.md:46`): un refresh rechazado por suspensión **no se
  consume**, porque `validateAccount` corre antes de `consume`. Si solo se cambia el `status`, al reactivar a la persona su
  sesión y su refresh vuelven a servir. AUTH-009 d6 pide lo contrario.
- `oidc_payloads` no tiene la cuenta en una columna. Y la `Interaction` **no guarda `accountId` en la raíz**: su
  `IN_PAYLOAD` es `session`, `params`, `prompt`, `result`, … (`lib/models/interaction.js:55-70`). La cuenta está en
  `session.accountId` (si había sesión) o en `result.login.accountId` (si el login ya se resolvió).

## 🗺️ El flujo

```mermaid
flowchart LR
  C[pnpm user:suspend email] --> T{una transacción}
  T --> U[users: status=suspended, security_version+1, disabled_at]
  T --> S[sso_sessions del user: revoked, reason=security_version]
  T --> O[oidc_payloads con account_id del user: DELETE]
  T --> A[audit: auth.user.suspended]
  R[pnpm user:reactivate email] --> U2[users: status=active, disabled_at=NULL<br/>security_version NO vuelve atrás]
  U2 --> L[la persona entra de nuevo con su contraseña]
```

## 📜 Contrato (CLI, lo usa Juan u operación)

```bash
pnpm user:suspend <email>      # node --env-file=.env src/cli/user-status.ts suspend <email>
pnpm user:reactivate <email>   # node --env-file=.env src/cli/user-status.ts reactivate <email>
```

- Salida por stdout: `suspended user <uuid>`, `reactivated user <uuid>` o `unchanged user <uuid> (already <status>)`.
  Nunca imprime el email. Exit 0 en esos tres casos.
- Email inexistente → `user not found` por stderr, exit 1. Sin argumento o con una acción desconocida → uso, exit 2.
- Lee `DATABASE_URL` con la misma validación que el seed (errores con el nombre del campo, nunca el valor).

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Mecanismo mínimo: CLI**, sin endpoint HTTP ni panel. Lógica en `src/identity/user-status.ts` (`suspendUser(db, { userId, now, requestId })`, `reactivateUser(...)`) y la CLI en `src/cli/user-status.ts`. | Lo pidió Juan (sin panel). El endpoint de S3 reusará estas dos funciones. |
| D2 | **Migración nueva** `oidc-payloads-account`: `ALTER TABLE oidc_payloads ADD COLUMN account_id text`; backfill `UPDATE oidc_payloads SET account_id = COALESCE(payload->>'accountId', payload->'result'->'login'->>'accountId', payload->'session'->>'accountId')`; índice parcial `oidc_payloads_account_id_idx ON (account_id) WHERE account_id IS NOT NULL`. El adapter (`upsert`, `src/oidc/adapter.ts:44-61`) escribe `payload.accountId ?? payload.result?.login?.accountId ?? payload.session?.accountId ?? null (result.login antes que session: con cambio de cuenta la fila queda con la cuenta que la interacción va a autorizar)` (I2). | Session, Grant, AuthorizationCode, AccessToken y RefreshToken llevan `accountId` en la raíz; la Interaction, en `session` o en `result.login`. Los Grants guardan su id solo como hash: no se pueden ubicar por `grant_id`. |
| D3 | **Suspender, en una transacción y en el orden de locks de `data-model-mvp.md:74`:** `SELECT … FROM users WHERE id = $1 FOR UPDATE`; si ya está `suspended`, `unchanged`. Si no: `UPDATE users SET status='suspended', security_version = security_version + 1, disabled_at = $now, updated_at = $now`; `UPDATE sso_sessions SET revoked_at = $now, revoke_reason = 'security_version' WHERE user_id = $1 AND revoked_at IS NULL`; `revokeAccount(client, userId)` nuevo en `src/oidc/revocation.ts` (`DELETE FROM oidc_payloads WHERE account_id = $1`); auditoría `auth.user.suspended`. El commit es `t0`. | Tres barreras independientes: `status`, `security_version` y artefactos borrados. |
| D4 | **Reactivar:** `FOR UPDATE`; si ya está `active`, `unchanged`. Si no: `status='active', disabled_at=NULL, updated_at=$now`. **No** baja `security_version` ni recrea nada. Auditoría `auth.user.reactivated`. | AUTH-009 d6. La cookie vieja no lleva a ningún lado y el próximo `/oidc/auth` pide login. |
| D5 | **Tipo `AuditEvent` (M3):** `metadata.clientId` pasa a opcional y se suman `targetUserId?: string` y `via?: 'cli'`. Para estas dos acciones: `actor_user_id = NULL` (la CLI no tiene principal), `request_id` con `generateRequestId()` (`src/shared/request-id.ts`), `ip = NULL`, `metadata = { targetUserId, via: 'cli' }`. Las acciones ya están en el CHECK desde AUT-16 D10. | `audit_events.request_id` es `NOT NULL`. El actor real queda para el endpoint con token. |
| D6 | Suspender Tenant, Application, Membership o Access **no** se toca acá: esas suspensiones ya bloquean el refresh (`authorizeClient` en `findAccount`, AUT-16 AC7) y no tienen mecanismo. | Alcance de la épica: solo usuario. |
| D7 | **Carrera con un refresh** (B2), igual que AUT-20 D11: suspensión **antes** del `consume` → el refresh da `400 invalid_grant` (fila ausente, sin auditoría de reuse); **después** del `consume` y antes del hijo → 200 con un hijo huérfano que no sirve (ni ahora ni después de reactivar). | Se prueban las dos ventanas (AC3). |
| D8 | Scripts `user:suspend` y `user:reactivate` en `package.json`, con `--env-file=.env` como `db:seed`. | Consistencia con las CLIs existentes. |

## 🚫 Fuera de alcance

- `PATCH /v1/platform/users/{userId}` y cualquier UI de administración (S3).
- Suspender Tenant, Application, Membership o Access (D6). Recovery de contraseña (FR-09).
- Retirar access tokens ya emitidos: vencen solos (≤ 300 s).

## 🧱 Límites duros

- Migración nueva. Sin dependencias nuevas. `revocation.ts` no importa la librería.
- La CLI no imprime ni loguea el email, hashes ni valores de config.
- Todo en una transacción: o se suspende y se revoca todo, o nada.

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Tests en rojo:** `test/db/user-status.test.ts` (D3, D4, D7; AC1 a AC5) y un test de la CLI (argumentos, exit codes
   y que la salida no tenga el email), con el harness de `test/db/oidc-harness.ts`.
2. **Migración D2** y su test (columna, backfill de filas previas de cada forma, índice, down). Adapter con `account_id`.
3. **`revokeAccount`**, `user-status.ts`, tipo D5, CLI y scripts.
4. **Docs:** `docs/data-model-mvp.md` (columna y flujo de suspensión), `docs/api/mvp-contracts.md` (nota en
   `PATCH /v1/platform/users`: en el MVP es CLI), `README.md` (cómo suspender en local), `docs/CHANGELOG.md`, `CLAUDE.md`.
5. `pnpm typecheck`, `pnpm lint`, `pnpm test` en verde.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Suspender corta todo.** Usuario con sesión central, refresh R vigente y un code sin canjear: `suspendUser` → `status='suspended'`, `security_version` +1, su fila de `sso_sessions` revocada con `security_version`, **cero** filas de `oidc_payloads` con su `account_id`, R → `invalid_grant`, el code → `invalid_grant`, `/oidc/auth` con la cookie vieja → `/login/<uid>` y el login con su contraseña → 401. Hay fila `auth.user.suspended`. | No borrar `oidc_payloads`: AC2 falla. |
| AC2 | **Reactivar exige login (AUTH-009 d6).** Después de AC1, `reactivateUser`: R sigue dando `invalid_grant`; `/oidc/auth` con la cookie vieja → `/login/<uid>` (no hay SSO); con la contraseña entra y obtiene un code y un refresh nuevos que funcionan. Hay fila `auth.user.reactivated`. **Caso Interaction (I2):** si al suspender había una interacción con el login ya resuelto (`interactionResult` hecho, sin `resume`), su fila tiene `account_id` del usuario y se borra; retomar `/oidc/auth/<uid>` después de reactivar no entrega code. | Solo cambiar `status` (R vuelve a servir, hallazgo 3 del spike); adapter que escribe solo `payload.accountId` (la interacción resuelta sobrevive). |
| AC3 | **Carrera con un refresh (AC 9, B2).** (a) Barrera en `beforeTokenSign`: mientras espera, `suspendUser`. El refresh responde **`400 invalid_grant`**, no se guarda ninguna fila `RefreshToken` hija y no hay fila `auth.refresh.reuse_detected`. (b) Barrera en `afterConsume`: mientras espera, `suspendUser`. El refresh responde 200; después de `reactivateUser`, su refresh hijo da `invalid_grant` y su access token cumple `exp ≤ t_decisión + 300`. | (a) `consume()` que con fila ausente audita reuse. (b) `suspendUser` que solo cambia `status` (después de reactivar, el hijo sirve). |
| AC4 | **Idempotencia y aislamiento.** Suspender dos veces → la segunda es `unchanged` y no suma `security_version` ni auditoría. Suspender a A no toca la sesión ni los refresh de B. | `DELETE` por `kind` sin `account_id`. |
| AC5 | **Backfill.** Filas insertadas antes de la migración con `accountId` en la raíz, en `session` y en `result.login` quedan con `account_id`; una `ReplayDetection` queda `NULL`. El down quita columna e índice. | Backfill que solo copia `payload->>'accountId'`. |
| AC6 | **CLI.** `suspend`/`reactivate` con email existente → exit 0 y la línea de contrato, sin el email en stdout ni stderr; email inexistente → exit 1; sin args → exit 2. Toda la suite previa sigue en verde. | Imprimir el email en la salida. |

## 📎 Obligaciones para otras tarjetas

- **S3 (APIs de administración):** `PATCH /v1/platform/users/{userId}` llama a `suspendUser`/`reactivateUser` con el actor
  real en la auditoría.
- **Brújula:** una suspensión llega como `invalid_grant` en el próximo refresh (≤ 5 min); el BFF manda a login y ahí la
  persona ve el 401 genérico.

## ❓ Decisiones para Juan

- Ninguna bloqueante. Tomada por el orquestador (reversible): CLI en vez de endpoint hasta S3.

## 📈 Progreso

- 2026-12-04: issue armado por el orquestador (Opus).
- 2026-12-04: crítica de Fable (CHANGES REQUIRED). Aplicado: I2 (D2, AC2, AC5), B2 (D7, AC3 en dos ventanas), M3 (D5) y
  dependencia de AUT-20.

- 2026-12-04: implementado (sin commitear): migración `1796320143290_oidc-payloads-account`, adapter con `account_id`, `revokeAccount`, `user-status.ts`, CLI y scripts, tipo D5, docs. Tests `user-status`, `oidc-payloads-account`, `user-status-cli`; mutaciones verificadas. Conteos `migrate('down', N)` subidos en 6 tests de migración.

## Desvíos respecto del issue

- Riesgo aceptado (misma clase que D7): un login autenticado antes del commit de la suspensión que guarda el `result` de la Interaction después queda con `account_id` y sobrevive. Mientras la persona siga suspendida no entrega nada (`findAccount` exige `status = active`), pero si se la reactiva dentro de la TTL de la Interaction (30 min), el resume puede entregar un code sin volver a pedir la contraseña. Ventana de milisegundos; aceptado para el MVP.
- La CLI no aplica la guardia "solo base local" del seed (suspender sirve también en entornos reales); valida config con `loadConfig` como el seed.
- El script de la CLI recibe la acción dentro del script (`user:suspend` ya trae `suspend`), igual que el contrato.
