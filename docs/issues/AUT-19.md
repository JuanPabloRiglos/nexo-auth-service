# AUT-19 · Contratos del Portal: "Entrar con otra cuenta" y aviso de sesión vencida

<!-- Issue detallado de la épica S2 "Sesión que dura y se cierra bien" (tarjeta AUT-9). No es una spec del pipeline.
Fecha: 2026-12-04 (revisado tras la crítica de Fable). Rama: feat/AUT-19-otra-cuenta, sacada de `dev` DESPUÉS de que AUT-20 esté mergeada.
Decisión: AUTH-011 d7. Orquestado por Opus; crítico antes de implementar; implementa Codex; revisa Opus. -->

**Sprint:** S2 · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`, `docs/adr/AUTH-011-session-lifecycle.md`,
`docs/issues/AUT-20.md` (`endCentralSession`, `revocation.ts`, tipo de auditoría D8), `docs/issues/AUT-16.md` (D9: Grant nuevo con sesión viva) y `docs/issues/AUT-7.md` (GET de la interacción, `denied`).
Estándares: `~/.claude/standards/backend-architecture-standards.md`.
**Trazabilidad:** AUTH-011 d7 · FR-05/FR-06 · AUT-7 D1 y D6 · AUP-4 (pantalla "Sin acceso") · diseño AUP-13.
**Commits:** el implementador no commitea. Con la revisión aprobada, el orquestador commitea y mergea a `dev`.

**🔀 Orden de merge:** (AUT-16 ∥ AUT-17) → AUT-20 → **AUT-19** → AUP-15. **Depende de AUT-20.** **En paralelo con
AUT-18 y con AUP-14.** No depende del flag `OIDC_LOGOUT_UI`: funciona igual en `library` y en `portal`. AUT-19 solo **suma** un campo
al GET y una ruta nueva: el Portal actual (que ignora campos extra) no se rompe.

---

## 🎯 Objetivo

Dos señales para el Portal:

1. **"Entrar con otra cuenta"** en "Sin acceso": cerrar la sesión central (si hay) y volver al login **de la misma app**,
   sin que la app tenga que hacer nada.
2. **Sesión vencida:** que el login sepa que la persona llega porque su sesión venció por inactividad, para avisarle en
   vez de mostrar un login "en frío".

**Qué hay hoy (verificado):**

- Con `access: "denied"` en el login, la interacción **no se resuelve** y no se crea sesión (`src/portal/routes.ts:185-187`,
  AUT-7 D1). En el registro, `/verify` con `denied` la resuelve con `access_denied` (`src/signup/routes.ts:110-111`).
- Si había sesión central (SSO a una app sin acceso, AUT-7 D6), la interacción queda **atada a esa sesión**:
  `interaction.session = { uid, accountId }` (`lib/models/interaction.js:9-16`), y `interactionDetails` falla si esa sesión
  ya no existe (`lib/provider.js:437-445`). Cerrar la sesión **invalida la interacción**: no se puede "volver al form".
- La interacción guarda los parámetros ya validados del pedido de autorización (`params: oidc.params.toPlainObject()`,
  `lib/actions/authorization/interactions.js:106-118`).
- El cambio de cuenta dentro de la misma interacción ya existe en la librería (`resume.js:49-71`, `AUT-6-AC4`), pero
  recién cierra la sesión vieja cuando la nueva cuenta completa el login. Si la persona abandona, la sesión de la otra
  cuenta sigue viva. Juan pidió que "Entrar con otra cuenta" **la cierre**.
- La librería guarda la `Session` con TTL de la sesión absoluta (`src/oidc/index.ts:214`). Con 30 min de inactividad, la
  `Session` sigue existiendo y la fila de `sso_sessions` está vencida: el Check `nexo_session` pide login
  (`src/oidc/index.ts:112-113`).

## 🗺️ El flujo

```mermaid
flowchart TD
  SA[Portal: Sin acceso] -->|Entrar con otra cuenta| P[POST /v1/portal/interactions/:id/switch-account]
  P --> E{¿hay sesión central?}
  E -->|sí| C[endCentralSession reason=switch_account<br/>Grants + tokens + Session + sso_sessions]
  E -->|no| D
  C --> D[destruir la interacción vieja]
  D --> R[200 continuation = /oidc/auth?…mismos params…&prompt=login]
  R --> N[Portal: location.assign → nueva interacción → /login/uid de la misma app]
  N --> CB[la app recibe su callback con el mismo state]
```

## 📜 Contrato (lo consume AUP-15; no lo cambies sin anotarlo en Desvíos)

### `POST /v1/portal/interactions/:interactionId/switch-account`

- Origin igual al del issuer (`requirePortalOrigin`); body `{}`; cookie `_interaction` (path `/v1/portal`) que tiene que
  coincidir con `:interactionId`. `Cache-Control: no-store`.

```jsonc
{ "data": { "continuation": "/oidc/auth?client_id=brujula&redirect_uri=…&response_type=code&scope=openid+email+profile&state=…&nonce=…&code_challenge=…&code_challenge_method=S256&prompt=login" } }
```

- `403 ACCESS_DENIED` sin Origin o con otro. `404 NOT_FOUND` si la interacción no existe, venció o no coincide con la
  cookie (mismo 404 genérico de las otras rutas).
- La `continuation` siempre empieza con el path del authorization endpoint del issuer (`/oidc/auth?`) y no tiene `#`.

### `GET /v1/portal/interactions/:interactionId` (campo nuevo)

```jsonc
{ "data": { "interactionId": "abc", "clientName": "Brújula", "mode": "login", "signupAllowed": true,
            "homeUrl": "https://brujula.example.com/", "sessionExpired": true } }   // boolean, siempre presente
```

- `sessionExpired: true` **solo** si la interacción nació con una sesión de la librería con cuenta
  (`interaction.session.uid` y `accountId`) y esa sesión, en `sso_sessions`, venció por tiempo: inactividad mayor a 30 min,
  pasó `absolute_expires_at`, o `revoke_reason = 'expired'`. En cualquier otro caso, `false` (incluye: sin sesión, sesión
  vigente sin acceso a la app, logout, suspensión).
- No agrega datos de la cuenta: es un booleano.

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Reiniciar la autorización** con los `params` de la interacción en vez de "volver al form". La fachada `restartAuthorization(req, res)` arma `${new URL(issuer).pathname}/auth?` con todos los params definidos (sin `undefined`/`null`), con `prompt=login` (reemplaza `login` o `create`), con `URLSearchParams`. **Orden (M2):** primero se leen la interacción y sus params, y se arma la `continuation`; recién después `endCentralSession` (D3) y la destrucción de la interacción (D4). Al revés, `interactionDetails` ya no encuentra la sesión y falla. | Cerrar la sesión invalida la interacción (ver arriba). Los params ya los validó la librería, y el nuevo `/oidc/auth` los vuelve a validar todos. La app no se entera: su `state`, `nonce` y PKCE siguen pendientes y recibe un solo callback. |
| D2 | `prompt=login` | Sin sesión daría lo mismo, pero `login` asegura el form aunque otra pestaña haya creado una sesión en el medio, y evita el bucle que temía el diseño ("Volver… no reinicia el login porque eso haría un bucle"): la persona elige otra cuenta a propósito. |
| D3 | Si hay sesión central con cuenta, `endCentralSession(req, res, 'switch_account')` de AUT-20 (misma transacción y auditoría `auth.logout` con `reason: 'switch_account'`). Si no hay sesión, no se audita nada. **Tipo `AuditEvent` (M3): sin cambios**, porque `reason: 'switch_account'` ya lo sumó AUT-20 D8. | Juan: "cierra la sesión central". Cierra la sesión en todas las apps de esa sesión, igual que el logout. |
| D4 | Después se destruye la interacción vieja (`provider.Interaction.find(uid)` → `destroy()`). | Que no se pueda retomar con la cookie vieja. |
| D5 | Vale igual desde el login (`denied` sin resolver) y desde el registro (`denied` ya resuelto con `access_denied` y todavía sin `resume`). | La misma pantalla "Sin acceso" (AUP-4) sirve a las dos islas. |
| D6 | `sessionExpired` lo calcula una función nueva en `src/sessions/sso-sessions.ts`: `ssoSessionExpired(db, { uid, userId, now })`, con la última fila de ese `oidc_session_uid` (`ORDER BY created_at DESC LIMIT 1`). La fachada `getInteraction` devuelve además `sessionUid` y `sessionAccountId` (opcionales). | La regla de vigencia vive en ese módulo. Con una sola query indexada, sin tocar la vigencia. |
| D6b | La inactividad que cuenta es la de Auth: un refresh exitoso de cualquier app la renueva (AUT-16 D4, decisión 3 de Juan). Por eso el aviso aparece solo si **ninguna** app de esa sesión hizo refresh ni pasó por `/oidc/auth` en 30 min. | Que el aviso diga la verdad. |
| D7 | **Límite aceptado:** al cumplirse las 8 h absolutas, la `Session` de la librería vence a la vez (`ttl.Session`), la interacción nace sin sesión y `sessionExpired` es `false`: la persona ve el login normal. Se documenta. | Extender el TTL de la `Session` de la librería para detectarlo tocaría la atadura del refresh (`expiresWithSession`). No vale el riesgo para un aviso. |

## 🚫 Fuera de alcance

- Pantallas (AUP-15, con diseño de AUP-13). Mostrar "Sin acceso" directo desde el GET (AUT-7 D6 sigue).
- Recordar la cuenta anterior o prellenar el email.

## 🧱 Límites duros

- La `continuation` se arma **solo** con los params guardados en la interacción. Nunca con el body, `Referer`, `Origin` ni
  query del request.
- `oidc-provider` solo en `src/oidc/`. Sin migraciones ni dependencias nuevas.
- Ningún dato de la cuenta (email, id, tenant) en las respuestas. Logs y auditoría sin params del pedido (`state`, `nonce`,
  `code_challenge`).

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Tests db en rojo:** `test/db/portal-switch-account.test.ts` y `test/db/portal-session-expired.test.ts` (nuevos), con
   el harness y reloj falso como `test/db/oidc-login.test.ts:55-59`.
2. **Fachada** (`restartAuthorization`, `sessionUid`/`sessionAccountId` en `getInteraction`), `ssoSessionExpired` y rutas
   en `src/portal/routes.ts`.
3. **Docs:** `docs/api/mvp-contracts.md` (fila y detalle de la ruta nueva; `sessionExpired` en el GET), `docs/CHANGELOG.md`,
   `CLAUDE.md`.
4. `pnpm typecheck`, `pnpm lint`, `pnpm test` en verde.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **SSO sin acceso → otra cuenta.** A tiene sesión con acceso a la app X (refresh R vigente); en la app Y sin acceso pone su contraseña → `denied` (como `AUT-7-AC3`). `switch-account` → 200 con `continuation` que empieza en `/oidc/auth?`, mismo `client_id`, `redirect_uri`, `state`, `nonce` y `code_challenge`, y `prompt=login`. Después, sin poll: R → `invalid_grant`, la fila de A en `sso_sessions` tiene `revoke_reason='logout'`, hay `auth.logout` con `reason:'switch_account'`, y la respuesta borra `__Host-nexo_session`. Seguir la `continuation` → `303 /login/<uid nuevo>`. B entra ahí con su contraseña y la app recibe **un** callback con el `state` original y un code que canjea con el verifier original. | Devolver la `continuation` vieja (`/oidc/auth/<uid>`); no cerrar la sesión; llamar a `endCentralSession` antes de leer los params (M2: da 404). |
| AC2 | **Login sin sesión previa.** Login denegado sin sesión central → `switch-account` → 200 con la `continuation`, sin fila `auth.logout`. La interacción vieja no existe más (`GET /v1/portal/interactions/<viejo>` → 404). | No destruir la interacción vieja. |
| AC3 | **Desde el registro.** Con `/verify` `denied` (interacción con `prompt=create` y resultado `access_denied`), `switch-account` → `continuation` con `prompt=login` (no `create`) y sin `error`. | Copiar `prompt` tal cual. |
| AC4 | **Errores.** Sin Origin u otro → 403. Interacción inexistente, vencida o distinta de la cookie → 404. La `continuation` nunca contiene valores mandados en el body (un body con `redirect_uri` se ignora). | Leer algo del body. |
| AC5 | **`sessionExpired`.** Reloj falso: login en la app X; 31 min sin actividad; nuevo `/oidc/auth` → `GET` de la interacción con `sessionExpired: true`. En casos separados, `false`: sin sesión; sesión vigente a los 29 min con `prompt=login`; sesión vigente sin acceso a la app (`AUT-7-AC3`); después de un logout; después de `switch-account`; y con un refresh exitoso de la app X a los 20 min y el nuevo `/oidc/auth` a los 45 min desde el login (25 min desde el refresh, D6b). | Devolver `true` si hay cualquier sesión en la interacción; calcularlo solo con `revoked_at`. |
| AC6 | Toda la suite previa sigue en verde; los asserts de forma del GET suman `sessionExpired`. | — |

## 📎 Obligaciones para otras tarjetas

- **AUP-15:** botón "Entrar con otra cuenta" en "Sin acceso" (login y registro) y aviso de sesión vencida en el login. La
  `continuation` de `switch-account` se valida en el Portal con un validador **nuevo** (la actual solo acepta
  `/oidc/auth/<uid>`).

## ❓ Decisiones para Juan

- Ninguna nueva: "cierra la sesión central y vuelve al login de la misma app" ya lo decidió. El orquestador eligió
  reiniciar la autorización con `prompt=login` (D1, D2).

## 📈 Progreso

- 2026-12-04: issue armado por el orquestador (Opus).
- 2026-12-04: crítica de Fable (CHANGES REQUIRED). Aplicado: dependencia de AUT-20 (se partió AUT-17), M2 (orden en D1 y
  mutación de AC1), M3 (sin cambios al tipo), D6b y caso de AC5 por la decisión 3 de Juan.

- 2026-12-04: implementado (Codex/Claude): fachada, `ssoSessionExpired`, ruta, tests `portal-switch-account` y `portal-session-expired`, docs y CHANGELOG. Pendiente de revisión.

## Desvíos respecto del issue

- **`id_token_hint` se omite de la `continuation`.** D1 dice "todos los params definidos": se excluye ese único param porque es un token de la cuenta que se abandona (el nuevo `/oidc/auth` lo contrastaría con quien entra y arriesga un bucle de login) y puede pasar de los 4096 caracteres que acepta el validador del Portal.
- **`endCentralSession` suma un 4.º parámetro opcional `expectedSessionUid`** (el uid de la Session a la que nació atada la interacción): si la cookie trae otra Session no se cierra nada. Sin esto, una cookie con la sesión de otra persona (otra pestaña, otro login) se cerraría por una interacción ajena. Si la interacción nació sin sesión no se llama a `endCentralSession` (la sesión que una pestaña abrió después no se toca).
- La `continuation` repite `login_hint` si la app lo mandó (no es filtración: es un param de la app, no de la cuenta); anotado por si el Portal algún día prellena el email.
- Sin otros desvíos: el contrato coincide con el consumidor del Portal (`cambiarCuenta`, `reinicioSeguro`: `/oidc/auth?` + ASCII imprimible sin `#`, máx. 4096).
