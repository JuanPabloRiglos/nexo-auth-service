# AUT-22 · Base de la Consola: dueño de app, pausa, último ingreso y señales de bloqueo/pausa en el login

<!-- Issue de la épica "Consola de NEXO" (código PROVISORIO: se reemplaza por el de la tarjeta de Brújula). No es una spec
del pipeline. Fecha: 2026-12-09. Rama: feat/AUT-22-base-consola, sacada de `dev`. Decisión: ADR AUTH-012 (d1, d12,
d13, d16, d18, d19, d20). El tope de d4 lo implementa AUT-24; acá solo queda el índice que lo hace barato. Orquestado por Opus; crítico Fable; implementa Sonnet; revisa Opus. -->

**Sprint:** a definir (épica Consola) · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`docs/adr/AUTH-012-self-service-app-console.md`, `docs/issues/AUT-18.md` (columna `account_id`, `revokeAccount`, conteos de
`migrate('down', N)`), `docs/issues/AUT-21.md` (D0: cómo se reescribe `audit_events_action_check`) y `docs/issues/AUT-7.md`
(`access: "denied"`). Estándares: `~/.claude/standards/backend-architecture-standards.md` y `database-architecture-standards.md`.
**Trazabilidad:** AUTH-012 d1, d12, d13, d16, d18, d19, d20 · diseño L1 y L2 (`_consola-canvas/project/L1-Persona-bloqueada.dc.html`,
`L2-App-en-pausa.dc.html`) · FR-06.
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** primero de la épica. **Bloquea a** AUT-23, AUT-24, AUT-25, AUT-26, AUT-27, AUT-28 y AUP-22. Trae **la única
migración que reescribe** `audit_events_action_check` y `login_throttle_scope_check` en la épica: los demás issues usan las
acciones y scopes que deja esta. Si otro issue fuera de la épica reescribe esos CHECK antes, se rebasa la lista sobre la
vigente en `dev` (nunca rebase de git: se mergea `dev` en la rama).

---

## 🎯 Objetivo

Dejar en la base y en el camino del login todo lo que la consola necesita y que no es de la consola: quién es el dueño de
una app, el estado "en pausa", el último ingreso por app, las acciones de auditoría y los frenos nuevos, y que el login le
diga al Portal **por qué** no se puede entrar cuando la persona está bloqueada en esa app o la app está en pausa (pantallas
L1 y L2).

**Qué hay hoy (verificado):**

- `applications.status` solo admite `active`/`suspended` (`migrations/1795798773001_organization.sql:38`). No hay dueño.
- El `ClientStore` descarta una app que no esté `active` (`src/oidc/adapter.ts:165-166`): con la app en pausa, `/oidc/auth`
  terminaría en el `invalid_client` de la librería y la persona nunca vería L2.
- `POST /v1/portal/sessions` responde `{ access: "denied" }` sin motivo (`src/portal/routes.ts:226-228`). La verificación
  del código para una cuenta existente responde `account.access: "denied"` y resuelve la interacción con `access_denied`
  (`src/signup/service.ts:170-176`, `src/signup/routes.ts:108-111`).
- No hay registro de "último ingreso" por app. El canje del code pasa por `findAccount` con `token`
  (`src/oidc/index.ts:119-139`).
- `oidc_payloads` no tiene índice por client: `payload->>'clientId'` solo se puede buscar con un recorrido completo
  (`migrations/1795798773003_oidc-payloads.sql:21-23`; `account_id` sí tiene índice desde AUT-18).

## 📜 Contrato (cambios aditivos; los consume AUP-22)

**`GET /v1/portal/interactions/:interactionId`** suma `appPaused: boolean` (siempre presente):

```jsonc
{ "data": { "interactionId": "…", "clientName": "Brújula", "mode": "login", "signupAllowed": false,
            "homeUrl": "https://brujula.example.com/", "sessionExpired": false, "appPaused": true } }
// appPaused: true solo si applications.status = 'paused' (con client y tenant `active`).
```

**`POST /v1/portal/sessions`** (credenciales correctas, sin acceso):

```jsonc
{ "data": { "access": "denied", "reason": "blocked" } }  // su ApplicationAccess en esa app está `suspended`
{ "data": { "access": "denied", "reason": "paused" } }   // la app está en pausa (gana sobre `blocked`)
{ "data": { "access": "denied" } }                        // cualquier otro motivo: igual que hoy ("Sin acceso")
```

**`POST /v1/portal/signups/verify`** (cuenta existente sin acceso): `account: { access: "denied", reason?, addedApp: null,
otherApps: [] }` con el mismo `reason`. El resto de las respuestas no cambia. Credenciales o código incorrectos siguen
siendo el 401 / error genérico de hoy: **el `reason` nunca sale antes de autenticar**.

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Migración nueva `console-apps`** (`pnpm db:migrate:create console-apps`). Up: (a) `applications.owner_user_id uuid NULL REFERENCES users (id)` + índice parcial `applications_owner_user_id_idx ON (owner_user_id) WHERE owner_user_id IS NOT NULL`; (b) `applications_status_check` → `('active', 'paused', 'suspended')`; (c) `application_accesses.last_login_at timestamptz NULL`; (d) índice `oidc_payloads_client_id_idx ON oidc_payloads ((payload->>'clientId'))`; (e) `login_throttle_scope_check` con la lista vigente (la de `1796320143284_signup.sql:41-50`) + `'account_write'`, `'app_create'`; (f) `audit_events_action_check` con la lista vigente (la de `1796320143289_open-access-audit.sql`) + `'app.created'`, `'app.updated'`, `'app.secret_rotated'`, `'app.paused'`, `'app.resumed'`, `'app.deleted'`, `'app.suspended'`, `'app.unsuspended'`, `'app.owner_assigned'`, `'app.person.blocked'`, `'app.person.reactivated'`. Down: todo al revés (el down de (b) falla si hay filas `paused`, y el de (f) si hay filas con acciones nuevas: esperable, como AUT-21 D0). | Una sola reescritura de cada CHECK en toda la épica (B1 de AUT-21). |
| D2 | **Tipos:** `AuditAction` suma las 11 acciones; `AuditEvent.metadata` suma `targetUserId` (ya existe), `fields?: string[]` (nombres de campos cambiados), `reason` suma `'account_logout'` y `via` suma `'console'`. `ThrottleScope` (`src/security/throttle.ts:28-34`) suma `'account_write' \| 'app_create'`. | Los issues siguientes solo los usan. |
| D3 | **`ClientStore.find`** (`src/oidc/adapter.ts:157-167`): `a.status IN ('active', 'paused')`; client y tenant siguen exigiendo `active`. `authorizeClient` **no cambia** (sigue exigiendo `a.status = 'active'`): una app en pausa no autoriza a nadie, ni en login, ni en SSO, ni en canje, ni en refresh. `findApplicationSignupInfo` ya da `selfSignup = false` con la app no `active` (`src/access/authorize-client.ts:60`). | AUTH-012 d13: la persona tiene que llegar al Portal para ver L2. |
| D4 | **`accessDenialReason(db, userId, clientId): Promise<'paused' \| 'blocked' \| null>`** nueva en `src/access/denial-reason.ts`. `'paused'` si la app del client está `paused` (client y tenant `active`); si no, `'blocked'` si existe un ApplicationAccess de ese user en esa app con `status = 'suspended'` y su Membership `active`; si no, `null`. Solo lectura. | Un lugar para el motivo; la decisión de acceso sigue siendo `authorizeClient`. |
| D5 | **Login:** en `POST /v1/portal/sessions`, solo en la rama `!access` (después de autenticar y de `ensureOpenAccess`), `reason = await accessDenialReason(...)` y se agrega al body si no es `null`. La auditoría `auth.login.succeeded` con `access: 'denied'` no cambia. **Registro:** en `service.verify` (`src/signup/service.ts:170-176`), mismo cálculo en la rama `denied`. | AUTH-012 d16: el motivo solo después de probar que es la persona. |
| D6 | **GET de la interacción:** `appPaused` sale de `findApplicationSignupInfo`, que suma `status` al `SELECT` (sin cambiar `selfSignup`). | Ya consulta app, client y tenant; no hace falta otra query. |
| D7 | **Último ingreso:** en `findAccount` con `token.kind === 'AuthorizationCode'`, después de que `authorizeClient` y `isSsoSessionValid` den OK, `UPDATE application_accesses aa SET last_login_at = $now FROM memberships m, oauth_clients c WHERE …` (por user y client). Un error de la base propaga (el canje falla cerrado, como el resto de `findAccount`). Con `RefreshToken` no se toca. Función `touchLastLogin(db, userId, clientId, now)` en `src/access/last-login.ts`. | AUTH-012 d18: el canje es el momento en que la app recibió a la persona. |
| D8 | **`revokeClientArtifacts(client, { clientId, accountId? })`** nueva en `src/oidc/revocation.ts` (sin importar la librería): `DELETE FROM oidc_payloads WHERE kind IN ('Grant','AuthorizationCode','AccessToken','RefreshToken') AND payload->>'clientId' = $1` y, con `accountId`, `AND account_id = $2`. Devuelve la cantidad borrada. No la llama nadie en este issue: la usan AUT-25, AUT-26 y AUT-27. | Es infraestructura del mismo módulo que `revokeAccount`; probarla acá deja los issues siguientes chicos. |
| D9 | `docs/data-model-mvp.md`: columnas, estado `paused`, índice y acciones. `docs/api/mvp-contracts.md`: filas de `GET /v1/portal/interactions` (`appPaused`), `POST /v1/portal/sessions` y `signups/verify` (`reason`). | El contrato vive en el repo. |

## 🚫 Fuera de alcance

- Rutas de la consola (AUT-23 a AUT-26), CLIs de root (AUT-27), alta silenciosa solo en apps de NEXO (AUT-28).
- Pantallas L1 y L2 (AUP-22). Mostrar L1 directo desde el GET cuando la persona ya tiene sesión (se descarta: pide la
  contraseña primero, como hoy "Sin acceso").

## 🧱 Límites duros

- Migración nueva; ninguna aplicada se edita. Sin dependencias nuevas. `revocation.ts` y `denial-reason.ts` no importan
  `oidc-provider`.
- `reason` nunca aparece en una respuesta previa a autenticar (401, 429, 404).

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Tests en rojo:** `test/db/console-apps-schema.test.ts` (D1), `test/db/access-denial-reason.test.ts` (D4, D5, D6),
   `test/db/last-login.test.ts` (D7), `test/db/revoke-client-artifacts.test.ts` (D8), y casos nuevos en
   `test/db/login-no-access.test.ts` y `test/db/signup-verify.test.ts`.
2. Migración D1 y su test. Subir en 1 los conteos de `migrate('down', N)` de los tests de migración (como hizo AUT-18) y
   nombrarlos en Progreso: `test/db/application-home-url.test.ts:58` (5 → 6), `oidc-schema.test.ts:95` (11 → 12),
   `open-access-audit.test.ts:41` (2 → 3), `post-logout-uris.test.ts:60` (4 → 5), `session-lifecycle-audit.test.ts:41`
   (3 → 4) y `signup-schema.test.ts:175` (7 → 8), con su comentario. Además `oidc-payloads-account.test.ts:27` y `:50`
   usan `migrate('down')` sin conteo (baja UNA, que ahora sería `console-apps`): pasan a `migrate('down', 2)`. Las listas
   vigentes de los CHECK salen de `1796320143289_open-access-audit.sql` (acciones) y `1796320143284_signup.sql:41-50`
   (scopes). AUT-28 vuelve a subir todos estos conteos, el del test de esquema de este issue incluido.
3. D2, D3, D4, D5, D6, D7, D8.
4. Docs (D9), `docs/CHANGELOG.md`, `CLAUDE.md` (estado: una línea).
5. `pnpm typecheck`, `pnpm lint`, `pnpm test` en verde.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Esquema.** Tras migrar: `owner_user_id` acepta `NULL` y un user existente, rechaza uno inexistente (`23503`); `status = 'paused'` pasa y `'borrada'` da `23514`; `last_login_at` existe y es nullable; los scopes `account_write`/`app_create` pasan en `login_throttle` y `otro` da `23514`; las 11 acciones nuevas pasan en `audit_events` y `app.otra` da `23514`; existen los dos índices. El down deja el esquema como antes (sin filas nuevas). | CHECK de auditoría armado con una lista vieja (se cae `auth.access.self_granted`). |
| AC2 | **Login con app en pausa.** App del seed con `status = 'paused'`: `GET /oidc/auth` con sus params **redirige a `/login/<uid>`** (no error de la librería); el GET de la interacción da `appPaused: true` y `signupAllowed: false`; `POST /v1/portal/sessions` con credenciales correctas da 200 `{ access: "denied", reason: "paused" }` sin `continuation`; con credenciales malas, el 401 de siempre sin `reason`. Con la app `active`, `appPaused: false`. | `ClientStore` sin `paused` (la autorización termina en `invalid_client`). |
| AC3 | **Pausa corta canje y refresh.** Con code sin canjear y un refresh vigente de la app, se pasa a `paused`: el canje da `invalid_grant` y el refresh `invalid_grant`. Con `suspended` el `ClientStore` sigue sin devolverla (`/oidc/auth` → error de la librería, como hoy). | `authorizeClient` que acepta `paused`. |
| AC4 | **Bloqueada en la app.** User con ApplicationAccess `suspended` en Brújula (abierta): login correcto → `{ access: "denied", reason: "blocked" }`, sin filas nuevas ni `auth.access.self_granted`; el acceso sigue `suspended`. Con la Membership `suspended` en vez del acceso → `denied` **sin** `reason`. App en pausa **y** acceso bloqueado → `reason: "paused"`. | Orden invertido (`blocked` gana); motivo calculado antes de autenticar. |
| AC5 | **Registro.** Cuenta existente con acceso `suspended`: `verify` con el código correcto → `next: "continue"`, `account: { access: "denied", reason: "blocked", addedApp: null, otherApps: [] }`; con el código incorrecto, el error de hoy sin `reason`. | `reason` en la respuesta de un código inválido. |
| AC6 | **Último ingreso.** Login + canje del code → `last_login_at` del acceso de ese user en esa app ≈ ahora (±2 s) y el de otra app del mismo user no cambia; un refresh posterior **no** lo cambia. Si el canje falla por acceso suspendido, `last_login_at` no cambia. | Escribir en el refresh, o antes de validar el acceso. |
| AC7 | **`revokeClientArtifacts`.** Con Grants, codes y refresh de dos users en el client A y uno en el B: sin `accountId` borra todo lo de A y nada de B ni ninguna `Session`/`Interaction`; con `accountId` borra solo lo de ese user en A. El refresh borrado da `invalid_grant` y **no** audita reuse. | Borrar por `account_id` sin filtrar el client (se cae la sesión de otras apps). |
| AC8 | Toda la suite previa sigue en verde (salvo los conteos de migración, nombrados en Progreso). | — |

## 📎 Obligaciones para otras tarjetas

- **AUT-25, AUT-26, AUT-27:** usan `revokeClientArtifacts` dentro de su transacción y las acciones/scopes de D1.
- **AUP-22:** consume `appPaused` y `reason`. Un `reason` desconocido se trata como "Sin acceso" (falla cerrado).

## ❓ Decisiones para Juan

- Ninguna.

## 📈 Progreso

- 2026-12-09: issue armado por el orquestador (Opus) sobre AUTH-012.
- 2026-12-09: implementado (sin commitear). Migración `migrations/1796320143291_console-apps.sql` (D1); tipos de D2 en
  `src/audit/audit-events.ts` y `src/security/throttle.ts`; D3 en `ClientStore.find` (`src/oidc/adapter.ts`); D4 en
  `src/access/denial-reason.ts`; D5 en `src/portal/routes.ts` y `src/signup/service.ts`; D6 en `findApplicationSignupInfo`
  (`appPaused`); D7 en `src/access/last-login.ts` + `findAccount` (`src/oidc/index.ts`); D8 en `src/oidc/revocation.ts`; D9 y
  CHANGELOG/CLAUDE.md. Tests nuevos: `console-apps-schema`, `access-denial-reason` (AC2, AC3, AC4, D4, D6), `last-login` (AC6),
  `revoke-client-artifacts` (AC7) y casos en `login-no-access` y `signup-verify` (AC5). Los tests nacieron en rojo.
- Conteos de `migrate('down', N)` subidos en 1: `application-home-url` (5 -> 6), `oidc-schema` (11 -> 12), `open-access-audit`
  (2 -> 3), `post-logout-uris` (4 -> 5), `session-lifecycle-audit` (3 -> 4) y `signup-schema` (7 -> 8); `oidc-payloads-account`
  (:27 y :50) de `migrate('down')` a `migrate('down', 2)`. Todos con su comentario.
- Mutaciones que hicieron fallar a los tests: `ClientStore` sin `paused` (AC2, AC3); `authorizeClient` que acepta `paused` (AC2/AC3:
  el canje y el refresh no dan `invalid_grant`); `blocked` ganando sobre `paused` (AC4); `revokeClientArtifacts` que no filtra el
  client (AC7); `touchLastLogin` también en el refresh (AC6); CHECK de auditoría armado con la lista vieja, sin
  `auth.access.self_granted` (AC1: `console-apps-schema`); `reason` en la respuesta de un código inválido de `signups/verify`
  (AC5: `signup-verify`); el motivo calculado antes de autenticar, o sea en el 401 (AC4 y AC2: `access-denial-reason`).

### Desvíos respecto del issue

- Expectativas literales de tests previos que el contrato de D5/D6 cambia a propósito (no estaban listadas en el paso 2):
  `login-no-access` (denegación por acceso suspendido y SSO sin acceso ahora con `reason: "blocked"`, y `appPaused: false` en el
  cuerpo del GET), `signup-verify` (`reason: "blocked"` con acceso suspendido), `oidc-login` (AUT-6-AC5 y el GET), `oidc-signup-prompt`
  (GET), `open-access` (AUT-21-AC4, solo el caso de acceso suspendido), `portal-session-expired` (lista de claves del GET con `appPaused`)
  y `portal-switch-account` (AUT-19-AC2). También el tipo de `account` en `test/db/signup-harness.ts` (`reason?`).
- Los casos nuevos de AC4 (y de AC2/AC3) quedaron en `test/db/access-denial-reason.test.ts`, no en `login-no-access.test.ts` como
  decía el paso 1; en `login-no-access` solo se ajustaron las expectativas previas. El caso positivo de AC5 es un `it` propio
  en `signup-verify.test.ts` (el `it.each` de AUT-15 quedó con `toMatchObject` de la forma).
- La migración se creó a mano con el siguiente timestamp libre (`1796320143291`) en vez de `pnpm db:migrate:create` (necesita `.env`).
