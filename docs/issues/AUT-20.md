# AUT-20 · Logout central: cierra la sesión de Nexo, bloquea refresh y canje de code, contrato para las apps

<!-- Issue detallado de la épica S2 "Sesión que dura y se cierra bien" (tarjeta AUT-9). No es una spec del pipeline.
Fecha: 2026-12-04 (sale de partir el AUT-17 original tras la crítica de Fable). Rama: feat/AUT-20-logout-central, sacada
de `dev` DESPUÉS de que AUT-16 y AUT-17 estén mergeadas. Decisión: ADR AUTH-011 d4, d5 y d9.
Orquestado por Opus; crítico Fable; implementa Codex; revisa Opus. -->

**Sprint:** S2 · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`, `docs/adr/AUTH-011-session-lifecycle.md`,
`docs/issues/AUT-16.md` (refresh, `consume()`, `afterConsume`, auditoría), `docs/issues/AUT-17.md` (URIs de vuelta, flag),
`docs/issues/AUT-6.md` (sesión central, `session.destroyed`) y `docs/issues/AUT-7.md` (`homeUrl`, estilo de contrato).
Estándares: `~/.claude/standards/backend-architecture-standards.md` y `database-architecture-standards.md`.
**Trazabilidad:** FR-08 · AUTH AC 10 y parte de AC 9 · AUTH-009 d6 · AUTH-011 d4, d5, d9 · decisiones 1, 2 y 4 de Juan
(04/12) · `mvp-contracts.md:39` y `:114`.
**Commits:** el implementador no commitea. Con la revisión aprobada, el orquestador commitea y mergea a `dev`.

**🔀 Orden de merge:** (AUT-16 ∥ AUT-17) → **AUT-20** → (AUT-18 ∥ AUT-19 ∥ AUP-14). **Depende de AUT-16** (acciones de
auditoría, `consume()` con fila ausente, `afterConsume`) **y de AUT-17** (URIs de vuelta, flag). AUT-20 se mergea **con
`OIDC_LOGOUT_UI=library`** (el default): `dev` sigue con el logout de la librería y nada se rompe. **El paso a `portal`**
lo hace el orquestador **en la misma tanda que el merge de AUP-14**, en este orden: mergear AUP-14 → cambiar el default en
`src/shared/config.ts`, `OIDC_LOGOUT_UI=portal` en `.env.example` y **el único unit que afirma el default** (AUT-17 AC4) →
`pnpm test` del Service en verde → e2e de integración del Portal. Los demás tests fijan el modo explícito y no cambian.

---

## 🎯 Objetivo

Que la persona pueda **cerrar su sesión de Nexo desde una app** y que eso corte el refresh y el canje de code de todas las
apps de esa sesión, con un contrato claro para Brújula y la confirmación en el Portal.

**Qué hay hoy (verificado):**

- `rpInitiatedLogout` está prendido con las páginas por defecto de la librería, en inglés y con una fuente de Google
  (`src/oidc/index.ts:189`; `lib/helpers/defaults.js:452-477`).
- Con `logout=yes`, la confirmación de la librería revoca todos los Grants de la sesión y la destruye
  (`lib/actions/end_session.js:155-175`). Como `expiresWithSession` es `true`, ningún grant tiene `persistsLogout`
  (`lib/helpers/process_response_types.js:55-60`).
- La fila de `sso_sessions` se revoca desde el evento `session.destroyed`, que nadie espera (`src/oidc/index.ts:228-233`).
  El test `AUT-6-AC4` hace poll por eso (`test/db/oidc-login.test.ts:343`).
- `DELETE /v1/portal/session` (`docs/api/mvp-contracts.md:39`) nunca se implementó. AUTH-011 lo reemplaza.
- **Verificado en el scratchpad** con `oidc-provider` 9.15.1: un `logoutSource` que hace `ctx.redirect('/salir')` funciona
  y la sesión guarda `state` (`secret`, `clientId`, `postLogoutRedirectUri`, `state`). `Session.get(provider.createContext(req,
  res))` lee ese `state` fuera del contexto OIDC. Tras el logout, el refresh da `invalid_grant`. Sin sesión, la librería
  auto-postea la confirmación y termina en `postLogoutSuccessSource`.
- **El pedido pendiente no vence solo** (sonda de Fable): si la persona elige no cerrar y sigue usando apps, el `state`
  queda en la sesión hasta su fin. Por eso D4.
- **El `id_token_hint` vencido se acepta** (`lib/models/id_token.js:259`, `ignoreExpiration: true`) y **el `id_token` no
  trae `sid`**: solo lo incluye con back-channel logout (`lib/models/client.js:536-538`; verificado en el scratchpad, ni con
  `claims: { openid: ['sid'] }`). Por eso D3 ata el hint a la sesión con `iat`.
- **Por qué no un `<form>` del Portal a `/oidc/session/end/confirm`:** la CSP del Portal tiene `form-action 'self'`
  (`nexo-auth-portal/astro.config.mjs`) y el navegador la aplica también a la redirección final hacia la app.

## 🗺️ El flujo (`OIDC_LOGOUT_UI=portal`)

```mermaid
sequenceDiagram
  participant U as Navegador
  participant B as BFF de la app
  participant A as Auth /oidc
  participant P as Portal
  participant S as Auth /v1/portal
  U->>B: "Salir"
  B->>B: logout local (borra su cookie y sus tokens; guarda el id_token ≤ 5 min)
  B-->>U: pantalla "Saliste de {App}" de la app
  U->>B: "Cerrar también en todas las apps"
  B-->>U: 302 /oidc/session/end?id_token_hint&post_logout_redirect_uri&state
  U->>A: GET end_session
  Note over A: valida hint, client y URI registrada; guarda el pedido con requestedAt
  A-->>U: 303 /salir
  U->>P: /salir (isla)
  P->>S: GET /v1/portal/logout
  S-->>P: clientName, homeUrl, confirm
  P->>S: POST /v1/portal/logout (directo si confirm=false; si no, al confirmar)
  Note over S: una transacción: Grants + tokens + codes + Session + sso_sessions (t0)
  S-->>P: { redirectTo }
  P-->>U: location.assign(redirectTo) → la app (o /sesion-cerrada)
```

Sin sesión central (ya vencida o cerrada), la librería no pasa por `/salir`: auto-postea su confirmación y vuelve a la
`post_logout_redirect_uri`, o, si la app no la mandó, va a `/sesion-cerrada` (D6).

## 📜 Contrato

### Para las apps (Brújula). Va a `docs/api/mvp-contracts.md`, sección "Logout"

- **"Salir" es logout local y nada más** (AUTH-011 d9, decisión 4 de Juan): el BFF borra su sesión y sus tokens (access y
  refresh) y pone una cookie efímera de salida (host-only, `HttpOnly`, `Secure`, `SameSite=Lax`, ≤ 5 min). Auth
  nunca borra cookies de la app, y este pedido no le llega. La app muestra su pantalla de salida con la opción "Cerrar
  también en todas las apps".
- **El logout central es esa opción.** El BFF ya hizo el logout local; para el hint usa el `id_token` que guardó del lado
  del servidor para esa pantalla (≤ 5 min, un solo uso), buscado **solo** por la cookie de salida (nunca un id en la
  URL). El botón es un **POST** con chequeo de `Origin` o token CSRF atado a esa cookie (sin él, un sitio tercero cierra
  la sesión de Nexo sin preguntar). Si no tiene el `id_token`, va sin hint y Nexo pregunta. Entonces redirige el
  navegador a
  `GET {issuer}/session/end?id_token_hint=<último id_token>&post_logout_redirect_uri=<URI registrada>&state=<opaco>`.
  `client_id` es opcional si va el hint. Mandar **siempre** `post_logout_redirect_uri`: la persona vuelve a la app
  (decisión 2 de Juan). Sin ella termina en "Cerraste sesión" de Nexo.
- **Confirmación (decisión 1 de Juan):** con un hint válido de **esta** sesión, Auth cierra directo y vuelve a la app. Sin
  hint, o con uno que no es de la sesión actual, el Portal pregunta antes.
- `post_logout_redirect_uri` tiene que coincidir **exacto** con una registrada (AUT-17). Si no → error OIDC
  `invalid_request` de la librería. Auth vuelve con `?state=<el mismo>`.
- **Efecto:** se cierra la sesión central y se revocan los Grants de **todas** las apps de esa sesión. Sus refresh
  tokens y sus codes sin canjear dejan de servir en el acto (`invalid_grant`).
- **Lo que no hace:** los access tokens ya emitidos siguen valiendo hasta su `exp` (≤ 300 s más 30 s de skew). No hay
  back-channel ni front-channel: las otras apps se enteran en su próximo refresh. El endpoint de revocación sigue apagado.

### Para el Portal (lo consume AUP-14; solo con `OIDC_LOGOUT_UI=portal`)

**`GET /v1/portal/logout`** (cookie `__Host-nexo_session`, `Cache-Control: no-store`)

```jsonc
{ "data": { "clientName": "Brújula", "homeUrl": "https://brujula.example.com/", "confirm": true } }
// clientName: string | null (pedido sin client); homeUrl: string | null (revalidada con parseHomeUrl)
```

- `404 NOT_FOUND` si no hay sesión con `accountId`, si no hay pedido pendiente (`state.secret`) o si el pedido tiene más
  de 300 s (`state.requestedAt`, D4). Con `OIDC_LOGOUT_UI=library`, siempre 404.

**`POST /v1/portal/logout`** (Origin igual al del issuer, cookie de sesión, body `{}`)

```jsonc
{ "data": { "redirectTo": "http://localhost:5173/?state=abc" } }   // la URI registrada + state
{ "data": { "redirectTo": "/sesion-cerrada" } }                     // la app no mandó post_logout_redirect_uri
```

- `403 ACCESS_DENIED` sin Origin o con otro. `404 NOT_FOUND` en los mismos casos que el GET; un segundo POST da 404.
- **La barrera es este endpoint** (M1): `redirectTo` solo puede ser `/sesion-cerrada` o una URI que la librería validó
  contra las registradas del client. El Portal la vuelve a filtrar con `urlPublicaSegura`, que no conoce las registradas.

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Modo `portal` del flag** (`OIDC_LOGOUT_UI`, AUT-17): el enum suma `portal`. Con `library` no se registran `logoutSource` ni `postLogoutSuccessSource` propios y las rutas de D5 dan 404. Con `portal`, se registran D2 y D6 y las rutas funcionan. Default **`library`** en este issue. Los tests de modo levantan el stack con el flag **explícito** (`portal` o `library`). **`endCentralSession` y `revokeCentralSession` funcionan en los dos modos**: el flag solo elige quién muestra el logout, y AUT-19 depende de que el cierre ande con `library`. | I3: `dev` no queda con `/salir` en 404 entre este merge y el de AUP-14. |
| D2 | **`logoutSource` propio:** guarda en `ctx.oidc.session.state` `requestedAt = epoch()` y `hinted`, y responde `303 /salir` (relativa al origen). `hinted = true` solo si hay `ctx.oidc.entities.IdTokenHint`, su `payload.sub === ctx.oidc.session.accountId`, su `payload.iat >= ctx.oidc.session.loginTs` **y** su `aud` (el `client_id`) está en `ctx.oidc.session.authorizations` (una app que esta sesión autorizó). `confirm = !hinted`. | Decisión 1 de Juan. Ligar el hint a la sesión actual (I1): un `id_token` filtrado de una sesión anterior no sirve para cerrar sin preguntar. Sin `sid` en el `id_token`, el `iat` posterior al login es lo que lo ata a esta sesión. |
| D3 | **Riesgo aceptado (documentado en AUTH-011):** cualquier `id_token` de **la misma persona** emitido **después del login de esta sesión**, para una app que esta sesión autorizó, sirve como hint válido, **también si se emitió en otro dispositivo** (otra sesión de la misma persona con login posterior). Si se filtra, un tercero puede disparar el cierre sin confirmación hasta que esta sesión termine (≤ 8 h). El daño es cerrar la sesión de la persona (molestia, no acceso). | Activar back-channel logout solo para tener `sid` suma superficie que el MVP no usa. |
| D4 | **El pedido vence a los 300 s** (I1): GET y POST dan 404 si `epoch() - state.requestedAt > 300` o si falta `requestedAt`. | Que un "Seguir en {App}" de hace horas no deje un cierre listo para dispararse. |
| D5 | **Fachada en `src/oidc/index.ts`:** `getLogoutRequest(req, res)` (lee la Session con `Session.get(provider.createContext(req, res))` y devuelve `{ accountId, sessionUid, grantIds, clientId, postLogoutRedirectUri, state, hinted, requestedAt }` o `undefined`) y `endCentralSession(req, res, reason)` (llama a D7 y borra la cookie con `ctx.cookies.set(cookieName('session'), null, cookies.long)`). `grantIds` sale de `session.authorizations`. Rutas `GET`/`POST /v1/portal/logout` en `src/portal/routes.ts`, con `requirePortalOrigin` en el POST. | Las rutas no tocan la librería (regla de lint). AUT-19 reusa `endCentralSession`. |
| D6 | **`postLogoutSuccessSource` propio** (modo `portal`): `303 /sesion-cerrada`. | La página por defecto es de la librería y en inglés. Solo se ve si la app no pidió volver. |
| D7 | **`src/oidc/revocation.ts`** (nuevo, sin importar la librería): `revokeCentralSession(client, { sessionUid, grantIds, userId, reason, clientId, now, requestId })`. En **una** transacción: `DELETE FROM oidc_payloads WHERE grant_id = ANY($grantIds)`; `DELETE` de los Grants por `kind = 'Grant' AND id_hash = ANY(<hashId de cada grantId>)`; `DELETE` de la `Session` por `kind = 'Session' AND uid = $sessionUid`; `revokeSsoSession` con `reason: 'logout'`; auditoría `auth.logout`. El commit es `t0`. | AC 9 pide un `t0` único. Las APIs de los modelos son escrituras sueltas y el evento `session.destroyed` no se espera. |
| D8 | **Tipo `AuditEvent.metadata` (M3):** `reason` suma `'rp_logout' \| 'switch_account'` (AUT-19 usa el segundo). Metadata de `auth.logout`: `{ clientId, reason }`, con `clientId` = `state.clientId` o `null`. **En este issue el tipo pasa a `clientId: string | null`** (hoy es `string`). | Un solo cambio al tipo, antes de que AUT-19 lo use. |
| D9 | `redirectTo` = `postLogoutRedirectUri` con `state` agregado con `URL.searchParams` si existe; si no, `/sesion-cerrada`. | No se arma nada con datos del body. |
| D10 | La ruta `/oidc/session/end/confirm` de la librería sigue viva para el auto-posteo sin sesión y para el cambio de cuenta dentro de `resume` (`lib/actions/authorization/resume.js:49-71`, test `AUT-6-AC4`). | No se rompe `AUT-6-AC4`. |
| D11 | **Carrera con un refresh** (AC 9), con el `consume()` de AUT-16 D6. Si el logout llega **antes** del `consume`, el refresh da `400 invalid_grant` ("not found", sin auditoría de reuse). Si llega **después** del `consume` y antes de guardar el hijo, el refresh da 200 pero el hijo queda huérfano: su Grant y su Session ya no existen (`checkSessionBinding`, `lib/models/token_helpers.js:7-21`) y `sso_sessions` está revocada. El access token devuelto tiene `exp` atado a la decisión previa a `t0`. | Se prueban las dos ventanas (AC5). |

## 🚫 Fuera de alcance

- Pantallas `/salir` y `/sesion-cerrada` (AUP-14, con diseño de AUP-13). El cambio del default a `portal` (tanda de AUP-14).
- Logout local del BFF de Brújula; back-channel y front-channel logout; endpoint de revocación.
- "Entrar con otra cuenta" (AUT-19). Suspensión (AUT-18).

## 🧱 Límites duros

- `oidc-provider` solo en `src/oidc/`. Sin migraciones ni dependencias nuevas.
- El GET nunca devuelve el `xsrf` de la librería, el `id_token_hint`, el `accountId` ni el email.
- El POST nunca redirige a una URL que venga del body o de headers.
- Logs y auditoría sin cookies, tokens, hint ni `state`.

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Tests en rojo:** unit de config (`portal` aceptado; default `library`) y db en `test/db/oidc-logout.test.ts` (nuevo)
   para AC1 a AC8, con el stack levantado con `OIDC_LOGOUT_UI=portal` salvo en AC8. Para "dos apps", sembrar en el test un
   segundo client de la misma application.
2. **`revocation.ts` (D7)**, fachada (D5), `logoutSource`/`postLogoutSuccessSource` (D2, D6) detrás del flag (D1), rutas
   (D9), tipo (D8).
3. **Docs:** `mvp-contracts.md` (reemplazar la fila `DELETE /v1/portal/session` y sumar la sección "Logout" con el
   contrato de las apps y del Portal), `data-model-mvp.md`, `CHANGELOG.md`, `CLAUDE.md` (flag y cómo pasar a `portal`).
4. `pnpm typecheck`, `pnpm lint`, `pnpm test` en verde.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Pedido y confirmación.** Con sesión: `GET /oidc/session/end?id_token_hint=<id_token de esta sesión>&post_logout_redirect_uri=http://localhost:5173/&state=s1` → `303 /salir`; `GET /v1/portal/logout` → 200 con `clientName`, `homeUrl` y `confirm:false`. En casos separados, `confirm:true`: sin hint (solo `client_id`); hint de **otro** usuario; hint del mismo usuario emitido **antes** de un re-login en esa sesión (`iat < loginTs`); hint del mismo usuario con `iat` posterior pero de un client que **esta sesión no autorizó** (otra sesión de la misma persona). Con una URI no registrada → error de la librería, sin `303 /salir`. | `logoutSource` que solo mira el `sub` (el caso del re-login falla); no mirar el `aud` contra `session.authorizations` (el caso del client no autorizado da `confirm:false`); aceptar cualquier URI. |
| AC2 | **Cierre (AC 10 de la spec).** `POST /v1/portal/logout` → 200 `redirectTo = http://localhost:5173/?state=s1`. Después, **sin poll**: el refresh R → `invalid_grant`; un code emitido antes y sin canjear → `invalid_grant`; la fila de `sso_sessions` tiene `revoke_reason='logout'`; no quedan filas `Session`, `Grant`, `RefreshToken`, `AuthorizationCode` de esa sesión; la respuesta borra `__Host-nexo_session`; hay una fila `auth.logout` con `reason:'rp_logout'`. Un nuevo `/oidc/auth` va a `/login/<uid>`. Sin `post_logout_redirect_uri` en el pedido, `redirectTo = /sesion-cerrada`. | Revocar `sso_sessions` solo por el evento (el test sin poll falla); no revocar los codes. |
| AC3 | **Todas las apps de la sesión.** Con dos clients autorizados por SSO en la misma sesión, el logout pedido desde uno corta el refresh de los dos. | Revocar solo el grant de `state.clientId`. |
| AC4 | **El access token ya emitido no se toca** (y se documenta): el JWT emitido antes del logout sigue verificando con el JWKS hasta su `exp`. | — (fija la promesa honesta de AUTH-009). |
| AC5 | **Carrera con un refresh (AC 9, B2).** (a) Barrera en `beforeTokenSign` (antes del `consume`): mientras espera, se completa el logout (GET y POST). El refresh responde **`400 invalid_grant`**, no se guarda ninguna fila `RefreshToken` hija y **no** hay fila `auth.refresh.reuse_detected`. (b) Barrera en `afterConsume` (después del `consume`, antes del hijo): mientras espera, se completa el logout. El refresh responde 200; su refresh hijo da `invalid_grant` y su access token cumple `exp ≤ t_decisión + 300`. | (a) `consume()` que con fila ausente audita reuse. (b) `endCentralSession` que solo borra la cookie sin llamar a `revokeCentralSession` (el hijo sirve). |
| AC6 | **El pedido vence (I1).** Reloj falso: pedido pendiente, 301 s después → GET y POST dan 404 y la sesión sigue viva (R sigue rotando). A los 299 s, el POST cierra. | No guardar `requestedAt`; comparar contra la vida de la sesión. |
| AC7 | **Errores y sin sesión.** POST sin Origin o con otro → 403 `ACCESS_DENIED`. GET o POST sin cookie, con sesión sin pedido o después de un logout → 404. Sin sesión, `GET /oidc/session/end?client_id=…&post_logout_redirect_uri=<registrada>&state=s2` termina (siguiendo el auto-posteo) en esa URI con `state=s2`, y sin URI en `303 /sesion-cerrada`. | Aceptar el POST sin Origin; `postLogoutSuccessSource` por defecto. |
| AC8 | **Modo `library`.** Con `OIDC_LOGOUT_UI=library` explícito: `GET /oidc/session/end` con sesión muestra la página de la librería (sin `303 /salir`), `GET /v1/portal/logout` → 404, y `AUT-6-AC4` y toda la suite previa siguen en verde. | Registrar `logoutSource` propio en los dos modos. |

## 📎 Obligaciones para otras tarjetas

- **AUP-14:** consume `GET` y `POST /v1/portal/logout` y es dueña de `/salir` y `/sesion-cerrada`. **En la tanda de su
  merge, el orquestador pasa el default de `OIDC_LOGOUT_UI` a `portal`** (`src/shared/config.ts`, `.env.example` y el unit
  del default), corre `pnpm test` del Service y después la integración real.
- **AUT-19:** reusa `endCentralSession` con `reason: 'switch_account'`. **AUT-18:** suma `revokeAccount` a `revocation.ts`.
- **Brújula:** "Salir" es logout local con cookie efímera de salida y pantalla de salida propia ("Saliste de Brújula").
  Esa pantalla ofrece "Cerrar también en todas las apps": POST con `Origin` validado que redirige a `/oidc/session/end`
  con el `id_token` guardado (≤ 5 min, un solo uso), su URI registrada y un `state` que compara al volver.

## ❓ Decisiones para Juan

- Ninguna pendiente: confirmación solo sin hint válido (D2) y vuelta a la app (D9) las decidió Juan el 04/12.

## 📈 Progreso

- 2026-12-04: issue armado por el orquestador (Opus) al partir el AUT-17 original (crítica de Fable, I4). Aplicado
  además: B2 (AC5 en dos ventanas), I1 (D2, D3, D4 y AC6), I3 (D1 y AC8), M1 (contrato), M3 (D8) y decisiones 1 y 2 de Juan.

- 2026-12-04: v2 aprobada por Fable con correcciones: N1 (orden del cambio de flag, tests con el flag explícito), N2 (D2
  con `aud`, D3 reescrito, caso nuevo en AC1), N5 (D8 `clientId: string | null`), N6 (cita del ADR d4 y d5; D1 aclara
  que el cierre funciona en `library`).
- 2026-12-04: decisión 4 de Juan ("Salir" de la app es local; cerrar Nexo es la opción "Cerrar también en todas
  las apps" de la app, AUTH-011 d9). Cambian el contrato "Para las apps", el diagrama y la obligación de Brújula. El
  Service no cambia. Crítica de Fable (CHANGES REQUIRED, liviano) aplicada: cookie efímera de salida, POST con `Origin`.

## Desvíos respecto del issue

- 2026-12-04: implementado (back-bd). `revocation.ts` recibe además `ip` (auditoría con `ctx.req.clientIp`, nunca `ctx.ip`; AC2 afirma
  `203.0.113.7` con `X-Forwarded-For: 198.51.100.1, 203.0.113.7`). `endCentralSession` devuelve `boolean` (false sin sesión con cuenta) y el
  `redirectTo` (D9) lo arma la ruta con el pedido leído antes; `getLogoutRequest` no filtra por vencimiento (D4 lo aplica la ruta).
  `revokeSsoSession` ahora acepta `Queryable` para correr dentro de la transacción. Con `library` las rutas se registran igual y dan 404.
  Test AUT-17-AC4 de valores inválidos: `portal` deja de ser inválido (el unit del default no cambia).
- 2026-12-04: ajustes de la revisión (APPROVED): `revokeCentralSession` borra primero la `Session` y con `rowCount` 0 hace ROLLBACK y devuelve
  `false` (`endCentralSession` también), así dos POST simultáneos dan [200, 404] y una sola fila `auth.logout`. Constante `SESSION_COOKIE_OPTIONS`
  compartida por el provider y el borrado de cookie. Comentario de `getLogoutRequest` corregido (no consulta `sso_sessions`).
  Informativo: `additionalProperties:false` con el `removeAdditional:true` por defecto de Fastify quita los campos extra del body del POST en vez
  de rechazarlos.
