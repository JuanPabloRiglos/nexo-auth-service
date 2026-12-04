# AUTH-011 — Ciclo de vida de la sesión: refresh, logout central y suspensión

**Estado:** PROPUESTO — redactado por el orquestador el 2026-12-04 para la épica S2 (tarjeta AUT-9), con las tres
decisiones de Juan del 04/12 ya incorporadas (d3, d4) y la cuarta, del mismo día (d9: "Salir" de una app es local). Pasa a ACORDADO cuando Juan apruebe AUT-16.
**Fecha:** 2026-12-04
**Categoría:** Seguridad, sesiones y contrato con las apps
**Completa:** AUTH-009, decisión 6 (no la reemplaza). **Reemplaza:** la fila "Logout central `DELETE /v1/portal/session`"
de `docs/api/mvp-contracts.md`, que nunca se implementó.

## Contexto

AUTH-009 (decisión 6) fijó los defaults: access token de 300 s, sesión central de 8 h absolutas y 30 min de inactividad,
refresh con rotación y detección de reuse, logout central que bloquea el refresh y suspensión que revoca los grants. S1
dejó el provider sin refresh (`src/oidc/adapter.ts:155` declara solo `authorization_code`) y con el logout de la
librería en su página por defecto, en inglés (`src/oidc/index.ts:189`). AUTH-SPIKE-001 probó rotación, reuse, carrera y
revocación (Q4 a Q7), pero no probó el logout RP-Initiated (`docs/spikes/AUTH-SPIKE-001.md:66`).

Tres datos de la librería (`oidc-provider` 9.15.1) condicionan el diseño:

1. Por defecto solo emite refresh con el scope `offline_access` (`lib/helpers/defaults.js:307-312`), y ese scope se
   descarta si no viene `prompt=consent` (`lib/actions/authorization/scopes.js:33-36`). Nosotros sacamos `consent`
   (T7 de AUT-6). Además, `offline_access` significa "sobrevive al cierre de sesión", que contradice FR-08.
2. La confirmación del logout es un formulario HTML que se postea a `/oidc/session/end/confirm` y redirige a la app. La CSP
   del Portal tiene `form-action 'self'` (`nexo-auth-portal/astro.config.mjs`), y los navegadores aplican `form-action`
   también a la redirección que sigue al envío. Un formulario del Portal que termine en el dominio de Brújula queda
   bloqueado.
3. El `id_token_hint` se acepta aunque esté vencido (`lib/models/id_token.js:259`, `ignoreExpiration: true`).

## Decisiones

1. **Refresh sin `offline_access`.** Todo client confidencial recibe un refresh token en cada canje de code
   (`issueRefreshToken` propio, `grant_types` con `refresh_token`). El refresh queda atado a la sesión central
   (`expiresWithSession`). Nunca sobrevive a un logout.
2. **Rotación en cada uso y sin período de gracia.** Usar dos veces el mismo refresh token, aunque sea por una carrera
   entre dos pedidos simultáneos, revoca toda la familia, incluido el Grant y el hijo del pedido ganador (AC 8). El BFF es
   responsable de serializar sus refresh entre todas sus instancias (singleflight, FR-07). **El reuse no cierra la sesión
   central:** con la sesión viva, el próximo `/oidc/auth` crea un Grant nuevo (`loadExistingGrant` cae a la creación si el
   Grant de la sesión ya no existe) y la app recibe code sin pedir contraseña. Sin eso, la persona queda en un bucle de
   `access_denied`. Un fallo de `consume()` por fila ausente (la borró un logout o una suspensión) no se audita como reuse.
3. **Vida del refresh token.** El refresh token vive lo que le queda a la sesión absoluta (8 h desde el login, contado
   desde `authTime`). El corte por inactividad de 30 min lo aplica `sso_sessions`. **Un refresh exitoso cuenta como
   actividad** y renueva `last_seen_at`, con tope en las 8 h (decisión 3 de Juan, 04/12; `docs/data-model-mvp.md:75`). El
   refresh tiene que salir de un request de la persona, nunca de un timer. Una familia de refresh solo vale con la fila de
   `sso_sessions` que existía cuando nació: si la persona vuelve a entrar, las familias anteriores no reviven.
4. **Logout central = RP-Initiated Logout de OIDC** (`GET /oidc/session/end`). La librería valida `id_token_hint`, client y
   `post_logout_redirect_uri` registrada. Después redirige al Portal (`/salir`). **Confirmación (decisión 1 de Juan):** solo
   si el pedido no trae un `id_token_hint` válido **de la sesión actual** (mismo `sub` e `iat` posterior al login de esa
   sesión). **Destino (decisión 2 de Juan):** la persona vuelve a la app por su `post_logout_redirect_uri`; "Cerraste sesión"
   de Nexo es solo para cuando la app no pide volver. **El pedido pendiente vence a los 5 min.** El Portal lo muestra solo
   con `OIDC_LOGOUT_UI=portal`; con `library` (default hasta que entra el Portal) sigue la página de la librería. La confirmación y el cierre efectivo los
   hace el Service con un endpoint JSON propio (`POST /v1/portal/logout`). El Portal navega con `location.assign`, así no
   choca con `form-action`. El cierre revoca en **una transacción**: todos los Grants de la sesión, sus tokens y codes,
   la `Session` de la librería y la fila de `sso_sessions`. Ese commit es el `t0` de AC 9.
5. **Los tokens ya emitidos no se retiran.** Un access token emitido antes del logout, de la suspensión o del reuse sigue
   valiendo hasta su `exp` (como máximo 300 s más 30 s de skew). No hay back-channel ni front-channel logout. Las otras apps
   se enteran en su próximo refresh. El Portal no lo presenta como "cierre instantáneo en todas partes".
6. **Suspender a un usuario** sube `users.security_version` y, en la misma transacción, revoca sus filas de
   `sso_sessions` y borra todos sus artefactos de la librería (Session, Grant, codes y tokens). Reactivarlo solo cambia el
   `status`: tiene que volver a iniciar sesión. En el MVP se hace por CLI. El endpoint `PATCH /v1/platform/users/{id}` llega
   con las APIs de administración (S3).
7. **"Entrar con otra cuenta"** cierra la sesión central (igual que la decisión 4) y reinicia la misma autorización de la
   app con `prompt=login`, a partir de los parámetros que la librería ya validó para esa interacción. La app no se entera:
   recibe su callback con el mismo `state`.
8. **Endpoint de revocación (RFC 7009) apagado.** El BFF que quiere soltar su refresh token lo borra. El logout central es
   el único camino de revocación desde las apps.
9. **"Salir" de una app cierra solo esa app; cerrar Nexo es una elección explícita** (decisión 4 de Juan, 04/12). El
   botón "Salir" de la app hace logout **local**: el BFF borra su sesión y sus tokens (access y refresh), y no llama a Auth. La sesión de
   Nexo sigue abierta, así que un "Entrar" posterior en esa app (o en otra) entra sin contraseña mientras la sesión viva
   (hasta 30 min sin uso o 8 h desde el login). Por eso la pantalla de salida **de la app** ofrece "Cerrar también en
   todas las apps", que es el logout central de la decisión 4 (`/oidc/session/end`). Para que ese botón cierre sin la
   confirmación de Nexo, el BFF guarda el último `id_token` **del lado del servidor** solo para esa pantalla (como máximo
   5 min, de un solo uso) y lo manda como `id_token_hint`. La única clave de ese `id_token` es una **cookie efímera de
   salida** que reemplaza a la de sesión (host-only, `HttpOnly`, `Secure`, `SameSite=Lax`, ≤ 5 min); nunca va en la URL.
   "Cerrar también en todas las apps" es un **POST** con chequeo de `Origin` (o token CSRF atado a esa cookie). Sigue siendo válido porque el Grant de la app sobrevive al
   logout local (la app sigue en `session.authorizations`). Si ya no lo tiene, el pedido va sin hint y Nexo pregunta
   (decisión 1). Auth no cambia: el logout local no le llega.

## Consecuencias

- Brújula tiene contrato estable: refresh con rotación, `invalid_grant` significa "login de nuevo", logout por
  `/oidc/session/end` con `post_logout_redirect_uri` registrada (lo detalla AUT-20).
- Una sola tabla (`oidc_payloads`) sigue representando las familias: la familia es el `grantId`. No se crean
  `refresh_token_families` ni `refresh_tokens` de `data-model-mvp.md`. Se actualiza ese documento.
- La detección de reuse no tiene gracia: un BFF sin singleflight desloguea a su usuario ante dos pestañas que refrescan a
  la vez. Es el costo aceptado de AC 8.
- Con "Salir" local (d9), el refresh token que el BFF borró sigue válido en Auth hasta que termine la sesión central, aunque
  ya nadie lo tiene. Es el costo de no prender RFC 7009 (d8). Si un BFF filtra sus tokens, el remedio es el logout central
  o la suspensión, no el "Salir".
- **Riesgo aceptado (d9):** durante los 5 min de la cookie de salida, un CSRF contra "Cerrar también en todas las apps"
  cerraría la sesión de Nexo sin preguntar. Lo frena el POST con `Origin` validado; si fallara, el daño es una molestia
  (cerrar la sesión), no acceso, igual que el riesgo del hint de AUT-20 D3.
- La inactividad la cuenta Auth, no la app: si la app no hace refresh (porque el access token sigue vigente), esos
  minutos cuentan como inactividad.

## Alternativas consideradas

- **"Salir" de una app siempre cierra Nexo (logout central directo):** descartada por Juan (04/12). La persona que toca
  "Salir" en Brújula espera salir de Brújula, no de todas sus apps. Era la opción más segura para una compu compartida;
  ese caso lo cubre el botón "Cerrar también en todas las apps" de d9.
- **"Salir" solo local, sin ofrecer el cierre de Nexo:** descartada. Durante la sesión de Nexo, cualquiera que toque
  "Entrar" en esa compu entra sin contraseña, y la persona no tiene cómo evitarlo desde la app.

- **`offline_access` con `prompt=consent`:** descartada. Reintroduce la pantalla de consentimiento que sacó AUT-6 y su
  semántica (el refresh sobrevive al logout) contradice FR-08.
- **Gracia de unos segundos para el refresh viejo:** descartada por AC 8 ("incluido el hijo de la petición ganadora").
- **Formulario nativo del Portal que postea a `/oidc/session/end/confirm`:** descartada. `form-action 'self'` bloquea la
  redirección final a la app, y abrir `form-action` a orígenes de apps la volvería dinámica.
- **Página de confirmación servida por el Service (`logoutSource` con HTML propio):** descartada. Duplica la UI fuera del
  Portal y del diseño Plano × Riel.
- **Atar el `id_token_hint` a la sesión por `sid`:** descartada. La librería solo incluye `sid` en el `id_token` si el
  client tiene back-channel logout (`lib/models/client.js:536-538`; verificado). Se usa `sub` igual, `iat >= loginTs` y `aud`
  entre las apps que la sesión autorizó (`session.authorizations`). **Riesgo aceptado:** cualquier `id_token` de la misma
  persona emitido después del login de esta sesión para una de esas apps, también desde otro dispositivo, permite cerrar
  esta sesión sin confirmación hasta que termine (≤ 8 h). El daño es una molestia (cerrar la sesión), no acceso.
- **Cerrar la sesión central ante un reuse:** descartada por el coordinador. La sesión no está comprometida por un refresh
  reusado del BFF; alcanza con revocar la familia.
- **Revocar solo por `security_version`, sin borrar artefactos, al suspender:** descartada como única barrera. Funciona
  (el refresh revalida `sso_sessions`), pero dejar Grants vivos depende de que nadie olvide ese chequeo. Se hacen las dos
  cosas.

## Referencias

- [AUTH-009](./AUTH-009-mvp-profile.md) decisión 6 y 7 · [AUTH-SPIKE-001](../spikes/AUTH-SPIKE-001.md) Q4-Q8, Q10.
- AUTH-MVP-001: FR-07, FR-08, AC 8, AC 9, AC 10.
- Issues: AUT-16 (refresh), AUT-17 (URIs de vuelta y flag), AUT-20 (logout central), AUT-18 (suspensión), AUT-19 (otra
  cuenta y sesión vencida); Portal AUP-13 (diseño), AUP-14, AUP-15.
- [OpenID Connect RP-Initiated Logout 1.0](https://openid.net/specs/openid-connect-rpinitiated-1_0.html), [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html) §4.14.
