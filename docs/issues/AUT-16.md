# AUT-16 · Refresh con rotación en cada uso y detección de reuse que revoca la familia

<!-- Issue detallado de la épica S2 "Sesión que dura y se cierra bien" (tarjeta AUT-9). No es una spec del pipeline.
Fecha: 2026-12-04 (revisado tras la crítica de Fable, CHANGES REQUIRED). Rama: feat/AUT-16-refresh, sacada de `dev`.
Decisión de diseño: ADR AUTH-011 (PROPUESTO). Orquestado por Opus; crítico Fable; implementa Codex; revisa Opus. -->

**Sprint:** S2 · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`, `docs/adr/AUTH-011-session-lifecycle.md`,
`docs/adr/AUTH-009-mvp-profile.md` (decisión 6), `docs/spikes/AUTH-SPIKE-001.md` (Q4 a Q10 y hallazgos 2 a 5) y
`docs/issues/AUT-6.md` (provider, adapter, `findAccount`, hooks de test).
Estándares: `~/.claude/standards/backend-architecture-standards.md` y `database-architecture-standards.md`.
**Trazabilidad:** FR-07 · AUTH AC 8 y parte de AC 9 · AUTH-009 d6 · AUTH-011 d1-d3 · spike Q4-Q6, Q8c, Q10b.
**Commits:** el implementador no commitea. Con la revisión aprobada, el orquestador commitea y mergea a `dev`.

**🔀 Orden de merge de la épica:** (AUT-16 ∥ AUT-17) → AUT-20 → (AUT-18 ∥ AUT-19). Portal: AUP-13 (diseño) en
cualquier momento; AUP-14 junto con el cambio de `OIDC_LOGOUT_UI` a `portal` después de AUT-20; AUP-15 después de AUT-19.
**AUT-16 no depende de nada** y se puede trabajar **en paralelo con AUT-17** (el único archivo en común es el
`ClientStore` de `src/oidc/adapter.ts`: AUT-16 cambia `grant_types`, AUT-17 suma `post_logout_redirect_uris`; el segundo en
mergear resuelve un conflicto de una línea). No rompe al Portal ni a Brújula: el canje sigue devolviendo lo mismo, más un
`refresh_token` que hoy nadie lee.

---

## 🎯 Objetivo

Que el BFF de una app pueda renovar su access token sin volver a pasar por el login, durante la vida de la sesión central,
con rotación en cada uso y con detección de reuse.

**Qué hay hoy (verificado):**

- `rotateRefreshToken: true` (`src/oidc/index.ts:153`) y `expiresWithSession: async () => true` (`:155`) ya están.
- **Nunca se emite un refresh token:** el `ClientStore` declara `grant_types: ['authorization_code']`
  (`src/oidc/adapter.ts:155`). Además, la librería solo emite refresh con el scope `offline_access`
  (`node_modules/oidc-provider/lib/helpers/defaults.js:307-312`) y descarta ese scope si no hay `prompt=consent`
  (`lib/actions/authorization/scopes.js:33-36`). El test `test/db/oidc-client.test.ts:95-96` fija esa ausencia.
- No hay `ttl.RefreshToken` (`src/oidc/index.ts:208-219`). Sin él, el default de la librería es de 14 días
  (`lib/helpers/defaults.js:386-402`).
- El adapter ya persiste `RefreshToken` y `Grant` en `oidc_payloads` (los kinds están en
  `migrations/1795798773003_oidc-payloads.sql:43-45`). Su `consume()` (`src/oidc/adapter.ts:102-120`) **no distingue**
  "la fila ya no existe" de "ya estaba consumida": en los dos casos trata el fallo como una carrera perdida.
- `findAccount` con token revalida user, acceso y sesión SSO (`src/oidc/index.ts:65-90`). La librería lo llama **antes**
  de mirar `consumed` (`lib/actions/grants/refresh_token.js:95-106`). Hoy lo hace con `touch: false`.
- El reuse secuencial lo resuelve la librería: ve `consumed`, borra el token y llama a `revoke()`, que destruye el Grant
  y todos sus tokens (`refresh_token.js:100-106`, `lib/helpers/revoke.js:17-32`).
- **Bucle después de un reuse (lo encontró Fable):** tras revocar la familia, la `Session` sigue viva y sigue apuntando al
  `grantId` destruido. `loadExistingGrant` (`src/oidc/index.ts:118-127`) devuelve el `Grant.find` vacío y cada `/oidc/auth`
  termina en `error=access_denied`. **Verificado en el scratchpad**: con la corrección de D9, el mismo flujo da code, el canje
  da 200 con refresh y ese refresh rota con 200.
- **Verificado en el scratchpad** con la misma versión de la librería: con `issueRefreshToken` propio y `grant_types` con
  `refresh_token`, el canje devuelve `refresh_token` sin `offline_access` y el refresh rota. `ttl.RefreshToken` recibe un
  token con `authTime` (el `loginTs` de la sesión) y la librería le pone `iiat` (`lib/models/refresh_token.js:8-9`).

## 🗺️ El flujo

```mermaid
sequenceDiagram
  participant B as BFF
  participant A as Auth /oidc/token
  B->>A: code + verifier
  A-->>B: access (300 s) + id_token + refresh R1
  B->>A: refresh_token=R1 (originado por un request de la persona)
  Note over A: findAccount: user, acceso, sso_sessions vigente (y la toca)
  A-->>B: access nuevo + id_token + refresh R2 (R1 consumido)
  B->>A: refresh_token=R1 (reuse o carrera)
  Note over A: revoca Grant + R2 + codes de la familia (la sesión central sigue)
  A-->>B: 400 invalid_grant → el BFF manda a /oidc/auth
  Note over A: con la sesión viva, loadExistingGrant crea un Grant nuevo → code sin pedir contraseña
```

## 📜 Contrato (lo consume Brújula; no lo cambies sin anotarlo en Desvíos)

- **Canje de code** (`POST /oidc/token`, `client_secret_basic`): igual que hoy, más `refresh_token`.
- **Refresh:** `grant_type=refresh_token&refresh_token=<R>` (opcional `scope`, solo un subconjunto). Respuesta 200:
  `access_token` (JWT, `aud` = `urn:nexo:app:<appId>`), `id_token`, `refresh_token` **nuevo siempre**, `expires_in`
  (tiempo restante, no 300 fijo) y `token_type`. El refresh anterior deja de servir en el acto.
- **Cualquier falla es `400 invalid_grant`:** refresh viejo o reusado, sesión vencida por inactividad o por las 8 h,
  logout, usuario o acceso suspendido. El BFF no las distingue: **siempre manda a `/oidc/auth`**. Si la sesión central
  sigue viva (por ejemplo, después de un reuse), vuelve con code sin pedir contraseña.
- **Reuse o carrera:** se revoca la familia entera, incluido el refresh que acaba de ganar la carrera. La sesión central
  **no** se cierra.
- **Inactividad:** un refresh exitoso cuenta como actividad y extiende los 30 min, con tope en las 8 h desde el login.
- Discovery: `grant_types_supported` = `["authorization_code","refresh_token"]`. `scopes_supported` sigue **sin**
  `offline_access`.

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | `issueRefreshToken: async (_ctx, client) => client.grantTypeAllowed('refresh_token')` y `ClientStore` con `grant_types: ['authorization_code', 'refresh_token']` para todo client confidencial. Sin `offline_access`. Al definir `issueRefreshToken` propio, la librería suma `refresh_token` a los grant types (`lib/helpers/configuration.js:514`). | `offline_access` exige `prompt=consent` (sacado en AUT-6 T7) y significa "sobrevive al logout", contra FR-08 (AUTH-011 d1). |
| D2 | `ttl.RefreshToken: (_ctx, token) => remainingAbsolute(token.authTime, SESSION_ABSOLUTE_S)`, con la función que ya existe (`src/oidc/index.ts:48-51`). | El refresh nunca vive más que la sesión absoluta de 8 h, y lo marca su propio `exp`. |
| D3 | **Rotación siempre** (`rotateRefreshToken: true`, ya está) y **sin gracia** ante dos refresh simultáneos. | AC 8 exige revocar también al hijo del ganador (AUTH-011 d2). |
| D4 | **El refresh cuenta como actividad (decisión de Juan, 04/12):** en `findAccount`, si `token.kind === 'RefreshToken'`, `isSsoSessionValid(..., touch: true)`. Con el code sigue `touch: false`. El tope sigue siendo `absolute_expires_at` (8 h). | `docs/data-model-mvp.md:75`; el spike Q10b probó la ventana deslizante. |
| D5 | **Un refresh rechazado por inactividad no revive (M5).** En `findAccount` con `RefreshToken`, además de la vigencia se exige que la fila de `sso_sessions` sea **anterior a la familia**: `date_trunc('second', s.created_at) <= to_timestamp($iiat)` con `token.iiat`. Se suma como parámetro opcional `familyStartedAt` a `isSsoSessionValid`. | Sin esto, si la persona vuelve a entrar en la **misma** `Session` de la librería (mismo `uid`), `createSsoSession` crea una fila nueva vigente y el refresh viejo, que fue rechazado sin consumirse, vuelve a servir hasta `authTime + 8 h`. La fila nueva es posterior al `iiat` de esa familia, así que la condición la corta. Las familias nuevas nacen después del login y pasan. **Consecuencia aceptada:** un re-login en la misma sesión (`prompt=login` desde otra app, o `prompt=create` con la sesión viva: `finishLogin` resuelve un login nuevo, `src/oidc/index.ts:256-259`) también corta los refresh de las familias anteriores. Esas apps vuelven a `/oidc/auth` y, con la sesión viva, reciben code sin contraseña (D9). **Borde del mismo segundo:** `date_trunc('second', …)` contra `iiat` (entero en segundos) hace que una familia nacida en el **mismo segundo** que la fila nueva de `sso_sessions` siga valiendo. Se acepta: exige un refresh rechazado y un re-login dentro del mismo segundo en que nació esa familia. |
| D6 | **`consume()` distingue dos fallos (B2).** `UPDATE … AND consumed_at IS NULL` con `rowCount 1` → ok. Si no: `SELECT consumed_at, grant_id`. **Sin fila** (la borró un logout o una suspensión) → `throw new errors.InvalidGrant(\`${kind} not found\`)`, sin revocar nada ni auditar. **Con `consumed_at`** (reuse o carrera) → revoca la familia como hoy y `throw new errors.InvalidGrant(\`${kind} already consumed\`)`. | Un refresh que compite con un logout no es un robo: no tiene que dejar auditoría de reuse. |
| D7 | **Hook de test `afterConsume(kind, id)`** en `AdapterHooks` (`src/oidc/adapter.ts:8-11`), llamado después de un `consume()` exitoso y antes de volver. No-op por defecto; `createOidc` lo pasa como `afterFind`. | AUT-20 y AUT-18 necesitan la ventana real "consumido antes de `t0`, hijo guardado después". `beforeTokenSign` corre antes del `consume`. |
| D8 | Auditoría `auth.refresh.reuse_detected` (actor = `accountId` del refresh, `metadata: { clientId }`) desde un listener de `grant.error` (`lib/helpers/initialize_app.js:174`) cuando `err.error_detail` es exactamente `refresh token already used` (camino de la librería) o `RefreshToken already consumed` (camino del adapter). **No** con `${kind} not found` (fila ausente). El handler es async y nadie lo espera: atrapa y loguea sus errores sin valores, como `session.destroyed` (`src/oidc/index.ts:228-233`). Además, `log.warn` `oidc.refresh_reuse` con `reqId` y `clientId`. | El reuse es la señal de robo más clara que tenemos. Tiene que quedar rastro sin bloquear la respuesta. |
| D9 | **`loadExistingGrant` (B1):** si hay `grantId` pero `Grant.find` devuelve vacío, **no** devuelve `undefined`: cae a la rama de creación (`authorizeClient` y `new Grant`) de `src/oidc/index.ts:128-135`. Si el Grant existe, se mantiene la lógica de `profile` de hoy. | Un reuse revoca la familia pero no la sesión central (decisión del coordinador). Sin esto, la persona queda en un bucle de `access_denied` hasta que la sesión vence. |
| D10 | **Migración nueva `session-lifecycle-audit`:** reemplaza `audit_events_action_check` sumando **todas** las acciones de la épica: `auth.refresh.reuse_detected`, `auth.logout`, `auth.user.suspended`, `auth.user.reactivated`. El down restaura la lista actual (`migrations/1796320143284_signup.sql:54-62`). | AUT-20 y AUT-18 usan esas acciones. Si cada una reescribiera el mismo CHECK, la segunda en mergear borraría las de la primera. |
| D11 | **Tipo `AuditEvent` (M3):** `AuditAction` suma las cuatro acciones; `metadata.emailHash` pasa a opcional. La metadata de reuse es `{ clientId }`. | Cada issue declara su cambio al tipo. |
| D12 | La "familia" es el `grantId`. **No** se crean `refresh_token_families` ni `refresh_tokens` (`docs/data-model-mvp.md:27-28`): se actualiza el documento. | `oidc_payloads` ya guarda hash, `grant_id` y `consumed_at`, y el spike lo probó (Q6). |
| D13 | Revocation endpoint (RFC 7009) sigue apagado (`src/oidc/index.ts:186`). | AUTH-011 d8. |

## 🚫 Fuera de alcance

- URIs de vuelta (AUT-17), logout central (AUT-20), suspensión (AUT-18), "otra cuenta" y sesión vencida (AUT-19).
- Refresh en el BFF de Brújula y ticket de Realtime con `authValidUntil`. Acá solo queda el contrato.
- Limpieza de filas vencidas de `oidc_payloads` (AUT-13).

## 🧱 Límites duros

- `oidc-provider` se importa solo en `src/oidc/`. Migraciones nuevas. Sin dependencias nuevas.
- Ni el refresh, ni su hash, ni el `grantId` aparecen en logs, auditoría ni respuestas de error.
- No tocar `rotateRefreshToken`, `expiresWithSession` ni `clockTolerance: 0`. `consume()` sigue atómico; sin gracia.

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Tests db en rojo** en `test/db/oidc-refresh.test.ts` (nuevo), con el harness de `test/db/oidc-harness.ts` y los
   hooks como en `test/db/oidc-login.test.ts:30-59` (reloj falso con `vi.useFakeTimers({ toFake: ['Date'] })`). Cubren AC1
   a AC9. Actualizar `test/db/oidc-client.test.ts:95` (ahora con `refresh_token`) y nombrarlo en Progreso.
2. **Migración** D10 y su test en `test/db/` (`auth.refresh.reuse_detected` pasa, `auth.otra` da `23514`, el down
   vuelve atrás). Tipo D11.
3. **Adapter** D6 y D7; **provider** D1, D2, D4, D5, D8 y D9.
4. **Docs:** `docs/api/mvp-contracts.md` (sección "Refresh" con el contrato de arriba y las obligaciones de Brújula),
   `docs/data-model-mvp.md` (D12), `docs/CHANGELOG.md` y `CLAUDE.md` (estado del repo y rango de ADRs: "hoy `AUTH-001` a
   `AUTH-011`").
5. `pnpm typecheck`, `pnpm lint`, `pnpm test` en verde.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | Tras un login completo, el canje de code devuelve `refresh_token`. El discovery publica `grant_types_supported` con `refresh_token` y `scopes_supported` sin `offline_access`. | Dejar `grant_types` del `ClientStore` sin `refresh_token`; volver al `issueRefreshToken` por defecto. |
| AC2 | **Rotación.** Refresh con R1 → 200 con R2 ≠ R1, `access_token` nuevo e `id_token`. R1 de nuevo → `400 invalid_grant`. | `rotateRefreshToken: false`. |
| AC3 | **Reuse secuencial revoca la familia.** R1 → R2; R1 otra vez → `invalid_grant`; R2 → `invalid_grant`. No queda ninguna fila `Grant`, `RefreshToken` ni `AuthorizationCode` de ese `grant_id`. Aparece (poll acotado, como `oidc-login.test.ts:343`) una fila `auth.refresh.reuse_detected` con el `actor_user_id` del usuario y sin el token en la metadata. La fila de `sso_sessions` sigue sin revocar. | `revokeGrantPolicy: () => false` (el Grant sobrevive); listener D8 que no escribe. |
| AC4 | **Carrera (AC 8 de la spec).** Barrera en `afterFind('RefreshToken')` para que dos refresh con R1 lean `consumed=false`: exactamente un 200 y un 400 `invalid_grant`, nunca `server_error`. El refresh devuelto por el 200 falla en su siguiente uso y el Grant no existe. Hay fila de auditoría de reuse. | `consume()` no atómico (sin `AND consumed_at IS NULL`): da `[200, 200]`. |
| AC5 | **Sin bucle después del reuse (B1).** Después de AC3 y, en otro caso, de AC4: `/oidc/auth` con la cookie de la sesión viva → callback con `code` (sin pasar por `/login`) → canje 200 con un refresh nuevo → ese refresh rota con 200. | `loadExistingGrant` que devuelve el `existing` sin verificar que exista (vuelve el `access_denied`). |
| AC6 | **Fila ausente no es reuse (D6).** Se borra por SQL la fila `RefreshToken` de R entre `afterFind` y `consume` (con el hook): `400 invalid_grant`, **sin** fila `auth.refresh.reuse_detected` y con el Grant intacto. | `consume()` que con fila ausente revoca y audita como reuse. |
| AC7 | **Revalidación y vida.** Con R vigente, en casos separados: user `suspended` por SQL, `application_accesses` `suspended`, fila de `sso_sessions` revocada → `invalid_grant`; con todo activo → 200. Reloj falso: refresh a los 29 min y otra vez 29 min después → 200 (D4). Sin refresh ni otra actividad 31 min → `invalid_grant`. Con refresh cada 20 min, a las 8 h 0 min 1 s → `invalid_grant`. El `payload.exp` del refresh guardado es `authTime + 28800` (±1 s). | `touch: false` en el refresh; quitar `ttl.RefreshToken`; `findAccount` que con `RefreshToken` no llama a `authorizeClient`. |
| AC8 | **No revive (D5, M5).** R rechazado a los 31 min de inactividad; la persona vuelve a entrar con su contraseña **en la misma sesión de la librería** (mismo `uid`, fila nueva en `sso_sessions`): R sigue dando `invalid_grant`, y el refresh de la familia nueva funciona. | Quitar la condición `familyStartedAt` (R vuelve a dar 200). |
| AC9 | **`exp` atado a la decisión.** Con 20 s inyectados en `beforeTokenSign`, el access token de un refresh cumple `exp - t_decisión = 300` y `expires_in` ≤ 300. Toda la suite previa sigue en verde. | Calcular el `exp` del access token desde el momento de firmar y no desde `tDecision` (da `exp - t_decisión = 320`). |

## 📎 Obligaciones para otras tarjetas

- **AUT-20, AUT-18:** usan las acciones de D10 y el hook `afterConsume`; no reescriben el CHECK.
- **Brújula (BFF), I6:**
  - Guardar el último `refresh_token` y el último `id_token` server-side.
  - **Singleflight entre instancias del BFF**, no solo dentro del proceso: un lock por sesión del BFF en su store
    compartido (por ejemplo, una fila con `SELECT … FOR UPDATE` o un lock con TTL). Dos instancias que refrescan a la vez
    desloguean a la persona (sin gracia, D3).
  - **El refresh sale siempre de un request de la persona**, nunca de un timer en background ni de un keep-alive de
    Realtime: un refresh cuenta como actividad (D4) y uno automático anularía los 30 min de inactividad.
  - Ante `invalid_grant` o una respuesta perdida (timeout), **no reintentar**: mandar a `/oidc/auth`.

## ❓ Decisiones para Juan

- Ninguna pendiente. "El refresh cuenta como actividad" la decidió Juan el 04/12 (D4).

## 📈 Progreso

- 2026-12-04: issue armado por el orquestador (Opus).
- 2026-12-04: crítica de Fable (CHANGES REQUIRED). Aplicado: B1 (D9 y AC5), B2 (D6, D7 y AC6), M5 (D5 y AC8), I6
  (obligaciones de Brújula), M3 (D11), M6 (cita de `scopes.js` y rango de ADRs) y decisión 3 de Juan (D4).

- 2026-12-04: v2 aprobada por Fable con correcciones: N3 (D5: `prompt=create` y borde del mismo segundo), N7 (AC8
  partido en AC8 y AC9; `${kind}` en D6 y D8).

- 2026-12-04: implementado (back-bd). Tests primero en rojo (13 de 13 fallaban sin `refresh_token`), después migración
  `1796320143288_session-lifecycle-audit.sql` (D10), adapter (D6, D7), provider (D1, D2, D4, D5, D8, D9), tipo `AuditEvent` (D11)
  y docs. `test/db/oidc-client.test.ts` actualizado (discovery con `refresh_token`). Los `migrate('down', N)` de
  `application-home-url`, `oidc-schema`, `signup-schema` y `post-logout-uris` suben en 1 por la migración nueva.
  Mutaciones que hicieron fallar cada AC: AC1 `grant_types` sin `refresh_token`; AC2 `rotateRefreshToken: false`; AC3
  `revokeGrantPolicy: () => false` y listener que no escribe; AC4 `consume()` sin `AND consumed_at IS NULL`; AC5 `loadExistingGrant`
  que devuelve `existing` sin verificar; AC6 fila ausente tratada como reuse; AC7 `touch: false` y sin `ttl.RefreshToken`; AC8 sin
  `familyStartedAt`; AC9 `exp` calculado al firmar (sin `tDecision`).

## Desvíos respecto del issue
- Test extra `AUT-16-D7` (afterConsume) y `test/db/session-lifecycle-audit.test.ts` para D10 (llevan el ID del AC o la decisión).
- El listener de D8 resuelve `tenant_id` del evento desde el client (consulta `oauth_clients` -> `applications`); el issue no lo pedía.
- Revisión (CHANGES REQUIRED, corregido): la IP del audit de reuse salía de `ctx.ip` (Koa con `proxy = true` toma el primer
  `X-Forwarded-For`, que pone el cliente). Ahora el hook `onRequest` de `src/app.ts` copia `request.ip` de Fastify a
  `request.raw.clientIp` y el listener usa esa. AC3 manda `X-Forwarded-For: 198.51.100.1, 203.0.113.7` y exige `203.0.113.7`
  (con `ctx.ip` el test cae). AUT-21 D3b reutiliza ese hook.
- Revisión: un refresh `RefreshToken` sin `iiat` numérico se rechaza en `findAccount` (falla cerrado; la librería siempre lo pone).
- Borde aceptado: la librería llama a `findAccount` antes de mirar `consumed`, así que un reuse hace `touch` de la sesión
  central antes de detectarse (y un refresh que después falla por scope, también). Extiende un poco la inactividad; menor.
- Borde aceptado: el down de D10 falla con `23514` si `audit_events` ya tiene filas con las acciones nuevas (tabla append-only,
  mismo patrón que `signup.sql`).
- En la carrera (AC4) el hijo del ganador puede guardarse después de la revocación del perdedor y quedar como fila huérfana
  (sin Grant): inservible (`validateGrant` falla con `invalid_grant`), la limpia AUT-13.
