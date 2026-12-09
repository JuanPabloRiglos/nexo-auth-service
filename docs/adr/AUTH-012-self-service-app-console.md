# AUTH-012 — Consola de NEXO: cada cuenta conecta y administra sus propias apps

**Estado:** PROPUESTO — redactado por el orquestador el 2026-12-09 sobre el diseño de la Consola que Juan aprobó
(`_consola-canvas/project/*.dc.html`, mobile, tablet y desktop). Pasa a ACORDADO cuando Juan apruebe AUT-22. Las dos
decisiones de producto que quedaban abiertas las resolvió Juan el 2026-12-09 (d21 y d22), y el mismo día, tras la
crítica, decidió D-1 (d14) y D-2 (AUP-18).
**Fecha:** 2026-12-09
**Categoría:** Alcance, modelo de dominio, seguridad y contrato con el Portal
**Reemplaza parcialmente:** AUTH-MVP-001 FR-01 (`docs/specs/active/AUTH-MVP-001-identity-access.md:13`: solo "un
operador" crea Application y cliente técnico) y el **Supuesto** de AUTH-010 d9 (`docs/adr/AUTH-010-open-signup-from-app.md:56`:
"`self_signup` solo lo prende el operador de plataforma"). **Matiza:** AUTH-009 d5 (aparece un rol nuevo, el dueño de la
app, distinto de `tenant_admin`), AUTH-005 §5 y §14 (la persona dueña administra su app desde la consola de NEXO, no por
API de su app) y la fila "Estado sesión central `GET /v1/portal/session`" de `docs/api/mvp-contracts.md:39` y `:75`, que
nunca se implementó y queda reemplazada por `GET /v1/portal/account`. **Amplía:** AUTH-011 d4 (el logout de la consola,
`POST /v1/portal/account/logout`, es una segunda forma de cerrar la sesión central, con `reason: 'account_logout'`).
**Completa:** AUTH-008 §10 (cómo se registra y configura una Application y su ciclo de vida). El resto de esos documentos
sigue vigente.

## Contexto

Hoy una app solo entra a NEXO si Juan la carga a mano: el seed crea tenant, application, client, secreto y URIs
(`src/cli/seed-dev.ts:53-135`), y el contrato de alta es una API de operador que nunca se construyó
(`docs/api/mvp-contracts.md:25-27`, `/v1/platform/...`, con token de management de audiencia `nexo-auth-management`,
`mvp-contracts.md:9`). La bienvenida del Portal ya promete "la Consola para registrar tus propias apps" como
"Próximamente" (`nexo-auth-portal/src/pages/index.astro:228-231`, AUP-16).

Juan aprobó el diseño de una pantalla única "Tu cuenta NEXO" para toda persona que entra: ve las apps donde entra con
NEXO y, si quiere, conecta hasta 3 apps propias, obtiene su `client_id` y su secreto, administra direcciones, acceso de
personas nuevas, pausa, borrado y la lista de personas de cada app (con bloqueo por app). En el login, una persona
bloqueada en una app y una app en pausa ven pantallas propias (L1, L2).

Lo que ya existe y condiciona el diseño (verificado en `dev` @ `4a018e6`):

- **Modelo:** Tenant 1:N Application (AUTH-008), Membership por Tenant, ApplicationAccess por Membership y Application
  (`migrations/1795798773001_organization.sql`). `applications.status` admite `active`/`suspended` (`:38`). El acceso lo
  decide UNA función, `authorizeClient`, que exige User, Tenant, Application, Membership, ApplicationAccess y client
  `active` (`src/access/authorize-client.ts:15-40`); la usan el `POST /v1/portal/sessions`, el `Check` de la policy y el
  canje de code y refresh (`src/oidc/index.ts:121`, `:165`).
- **Clients desde la base:** el `ClientStore` solo devuelve clients confidenciales con client, app y tenant `active`
  (`src/oidc/adapter.ts:157-167`); el secreto es SHA-256 de 32 bytes aleatorios (`src/oauth/client-secret.ts:3-8`,
  `migrations/1795798773002_oauth-clients.sql:17-20`) y se compara contra la base en CADA canje, sin caché
  (`src/oidc/adapter.ts:204-217`). La librería cachea la instancia de Client por hash de sus propiedades
  (`oidc-provider/lib/models/client.js:591-600`): un cambio de URIs en la base vale en el request siguiente.
- **Sesión central:** cookie `__Host-nexo_session`, host-only, `path=/`, `HttpOnly`, `SameSite=Lax`
  (`src/oidc/index.ts:87`, `:265-270`), con idle de 30 min y absoluta de 8 h en `sso_sessions`
  (`src/sessions/sso-sessions.ts:7-8`, `:55-80`). AUT-20 ya lee la `Session` de la librería fuera del contexto OIDC
  (`readSession`, `src/oidc/index.ts:390-393`) y la cierra en una transacción (`endCentralSession`, `:461-480`).
- **El Portal es la UI del issuer en el mismo origen** (AUTH-009 d4, `docs/adr/AUTH-009-mvp-profile.md:16`) y "no maneja
  tokens" (`docs/api/mvp-contracts.md:183`). Sus islas llaman a `/v1/portal/*` desde el navegador; el SSR no habla con
  Auth (`nexo-auth-portal/CLAUDE.md`, sección Estado). El modelo de datos ya preveía que "la consola platform es una
  Application reservada dentro del Tenant de sistema" (`docs/data-model-mvp.md:36`, `:78`).
- **Apertura:** en una app con `self_signup`, toda cuenta activa que entra recibe Membership y acceso, por contraseña o
  **en silencio por SSO** (AUT-21; `src/oidc/index.ts:166-193`, `src/access/open-access.ts:13-33`). AUTH-010 d9 lo
  aceptó bajo el supuesto de que `self_signup` solo lo prende el operador en apps propias de confianza. **La consola
  rompe ese supuesto**: cualquier cuenta va a poder prender "Acepta personas nuevas" en su app.
- **Suspensión global** de una persona (AUT-18): CLI, sube `security_version`, revoca `sso_sessions` y borra sus artefactos
  de `oidc_payloads` por `account_id`; reactivar no revive nada (`src/identity/user-status.ts`, AUTH-011 d6).
- **Email verificado:** `user_emails.verified_at` (`migrations/1795798773000_identity.sql:22`). Hoy toda cuenta nace
  verificada (registro por código, AUT-15; seed con `now()`), pero el dato existe y la regla de Juan del 08/12 lo exige
  para crear apps.
- **Recuperación de contraseña (FR-09)** sigue sin implementar (`docs/specs/active/AUTH-MVP-001-identity-access.md:29`;
  `grep -ri recover src/` solo encuentra un comentario de `logger.ts`). No bloquea la consola: queda como issue aparte.

## Decisión

### Propiedad y datos

1. **El dueño de una app es una cuenta NEXO global.** `applications.owner_user_id` (nullable, FK a `users`). `NULL` =
   app de la plataforma (las del seed y la app reservada de la consola). La persona nunca ve "tenant" ni "proyecto".
2. **Un Tenant técnico por cada app creada desde la consola**, con el nombre de la app. Respeta AUTH-008 (toda
   Application pertenece a un Tenant) y FR-12 (aislamiento) sin conceptos nuevos: las Memberships de ese Tenant son
   exactamente las personas de esa app, así que "personas de la app", "bloquear en esta app" y "borrar la app" son
   operaciones sobre un Tenant chico y aislado. Se descarta un Tenant personal por dueño (ver Alternativas).
3. **Al crear la app, el dueño recibe Membership y ApplicationAccess** en ella (puede probar el login, paso 4 de la
   guía, y aparece como "vos" en Personas). **El dueño no se puede bloquear** en su app (409).
4. **Tope de 3 apps por cuenta.** Cuentan todas las apps con ese `owner_user_id` en cualquier estado (activa, en pausa o
   suspendida por NEXO); borrar una libera el lugar. La creación toma `SELECT … FROM users WHERE id = $1 FOR UPDATE`
   (primer eslabón del orden de locks de `docs/data-model-mvp.md:76`) antes de contar: dos altas simultáneas con 2 apps
   dan una 201 y una 409. Asignar dueño por CLI (decisión 17) no mira el tope: es una acción del operador.
5. **Para crear apps hace falta el email primario verificado** (decisión de Juan del 08/12): si no, `403
   EMAIL_NOT_VERIFIED`. Ver la app y la lista de apps donde entra no lo exige.

### Cómo se autentica la consola (la decisión de arquitectura)

6. **La consola usa la sesión central de NEXO, en el mismo origen, y entra por una app reservada.**
   - **Entrar:** `GET /v1/portal/account/login` (navegación de primer nivel) responde `303` a `/oidc/auth` de un client
     reservado `nexo-cuenta` (config `ACCOUNT_CLIENT_ID`), con PKCE S256 y `redirect_uri =
     <origen del issuer>/v1/portal/account/callback`. La persona pasa por las pantallas que ya existen: login, registro
     con código (con `?crear=1` se pide `prompt=create`), "Entrar con otra cuenta", aviso de sesión vencida, o nada si
     ya tiene la sesión abierta (SSO). El callback **no canjea el code**: responde `303 /cuenta?entrada=1`. La sesión
     ya la dejó la interacción en la cookie central; el code queda sin uso, vence a los 60 s
     (`CODE_TTL_S`, `src/oidc/index.ts:21`) y nadie lo puede canjear, porque el secreto de `nexo-cuenta` es el hash de
     32 bytes aleatorios que se descartan al crearlo.
   - **Cada pedido de la consola** (`/v1/portal/account/*`) se autentica con la cookie `__Host-nexo_session`: una
     fachada nueva del módulo `oidc` (`getCentralAccount`) lee la `Session` de la librería como ya lo hace AUT-20, y
     `isSsoSessionValid(..., touch: true)` exige la fila de `sso_sessions` vigente (idle, absoluta, `security_version`
     y User `active`). Usar la consola cuenta como actividad. Sin sesión válida: `401 UNAUTHENTICATED`. Además,
     `requireAccount` llama a `authorizeClient(db, userId, ACCOUNT_CLIENT_ID)`: una persona con el acceso a `nexo-cuenta`
     suspendido (o su Membership en el Tenant de sistema) no usa la consola aunque tenga sesión central (`403
     ACCESS_DENIED`). Así la consola respeta el mismo bloqueo por app que cualquier otra app. Si la persona todavía no
     tiene ningún acceso a `nexo-cuenta` (abrió la sesión en otra app), la respuesta es `401`: el Portal la manda a
     `/v1/portal/account/login` y el SSO le suma el acceso (AUT-21).
   - **Orden de los hooks:** en las rutas de la consola, `requireAccount` va como **segundo `onRequest`**, después de
     `requirePortalOrigin` y antes de la validación del body por schema; así un pedido sin sesión da 401 y no 400.
   - **Las mutaciones** exigen `Origin` igual al del issuer (`requirePortalOrigin`, `src/portal/routes.ts:51-57`, antes de
     leer el body) y JSON; la cookie es `SameSite=Lax`. Es la misma defensa CSRF que hoy protegen login, registro y logout.
   - **Salir de la consola** = cerrar la sesión central (`POST /v1/portal/account/logout` → `endCentralSession` con
     `reason: 'account_logout'`) y mostrar `/sesion-cerrada`, que ya existe.
   - **La app reservada** vive en el Tenant de sistema "NEXO", con `self_signup = true` (cualquiera entra a su cuenta;
     AUT-21 le suma la Membership), `owner_user_id = NULL` y nunca aparece en "Apps donde entrás con NEXO". La crea, de
     forma idempotente, `pnpm account:setup` (y el seed en desarrollo).

   **Por qué esta y no otra.** El Portal ya es la UI del issuer y ya usa la sesión central por cookie para el logout
   (AUT-20); el contrato de MVP ya preveía leer la sesión central desde `/v1/portal/session` y que el Portal "no maneja
   tokens" (`mvp-contracts.md:39`, `:183`). Esta opción reusa entero el login, el registro con código, los frenos, el SSO,
   la expiración por inactividad, la suspensión y el logout, y **no agrega dependencias, secretos ni estado al Portal**.
   La consola muere exactamente cuando muere la sesión de NEXO: no hay una segunda sesión que se desincronice.

   **Tradeoffs aceptados.** (a) La consola queda atada al mismo origen que Auth: si algún día vive en otro dominio,
   tiene que pasar a ser un client OIDC con tokens (alternativa A). (b) Una XSS en el origen del Portal compromete la
   consola; con la alternativa A también (los dos viven en el mismo origen), así que la defensa sigue siendo la CSP
   estricta sin `unsafe-inline` y sin terceros. (c) No hay reautenticación para acciones sensibles (borrar, renovar el
   secreto): el borrado pide escribir el nombre y la sesión vence a los 30 min sin uso. Pedir la contraseña de nuevo
   (`max_age`) queda para cuando haya MFA. (d) La fachada lee internos de la `Session` de la librería; queda encerrada en
   `src/oidc/index.ts`, la única pieza que importa `oidc-provider`, igual que AUT-20.

### Alta, credenciales y administración

7. **Alta:** nombre (1 a 60 caracteres sin controles), dirección de la app (`home_url`), vuelta después de entrar
   (UNA `redirect_uri`, comparación exacta), vuelta después de salir (opcional; vacía = la dirección de la app) y
   "Acepta personas nuevas" (`self_signup`). **Regla de las tres URLs:** absoluta, `https:`, o `http:` **solo** con host
   `localhost`; sin credenciales, sin `#`, sin espacios ni controles, ≤ 2048. Es más estricta que `parseHomeUrl`
   (`src/access/home-url.ts:10-28`, que además acepta `127.0.0.1` y `*.localhost`), así que todo lo que guarda la consola
   sigue pasando la regla de lectura existente.
8. **`client_id` = `<slug del nombre, ≤ 24>-<6 caracteres aleatorios [a-z0-9]>`** (por ejemplo `brujula-k3x9qa`),
   inmutable. El sufijo evita colisiones entre personas, que alguien "reserve" el nombre de otra app y que el `client_id`
   revele qué apps existen. Las pantallas muestran `brujula` como ejemplo.
9. **Client confidencial** con `client_secret_basic` (el único método habilitado, `src/oidc/index.ts:256`), grant types
   `authorization_code` y `refresh_token` (los que ya declara el `ClientStore`, `src/oidc/adapter.ts:178`).
10. **El secreto** son 32 bytes aleatorios en base64url y se guarda solo su SHA-256, como el seed (T8 de AUT-5: con 256
    bits de entropía Argon2 no agrega nada y cuesta CPU en cada `/token`). **Se devuelve una sola vez**, en la respuesta
    del alta y en la de la renovación, con `Cache-Control: no-store`; nunca se loguea ni se audita. **Renovar** reemplaza
    el hash en la misma fila: el anterior deja de servir en el acto (el canje compara contra la base cada vez). **Las
    sesiones abiertas no se cortan**: no se toca `oidc_payloads`; los refresh tokens siguen vivos, pero el backend de la
    app necesita el secreto nuevo para usarlos. Sin período de gracia con dos secretos (ver Alternativas).
11. **Editar direcciones** aplica las mismas reglas que el alta y reemplaza las filas de `oauth_redirect_uris` y
    `oauth_post_logout_redirect_uris` en una transacción. "Acepta personas nuevas" se cambia sola, en el momento; apagarla no
    saca a nadie (las personas con acceso siguen entrando). El nombre no se edita en esta tanda.

### Bloqueo, pausa, borrado y suspensión

12. **Bloquear a una persona en una app ≠ suspenderla en NEXO.** Bloquear = `application_accesses.status = 'suspended'`
    para esa app (AUTH-005 §6.1), `application_accesses.security_version + 1` y, en la misma transacción, borrar los
    artefactos de esa persona **para ese client** (Grant, codes y tokens: `oidc_payloads` con su `account_id` y `payload->>'clientId'`). Así "se le
    cierra la sesión" en esa app (su próximo refresh da `invalid_grant`) y **reactivarla no revive nada**: entra de
    nuevo (igual que AUTH-011 d6 para la suspensión global). Su cuenta NEXO, su sesión central y sus otras apps no se
    tocan. Un acceso bloqueado no se reabre solo aunque la app acepte personas nuevas (`linkApplication` usa `ON CONFLICT
    DO NOTHING`, `src/access/link-application.ts:15-19`; AUTH-010 d9). **Qué corta el acceso:** el `status` (que
    `authorizeClient` exige `active`) y el borrado de artefactos (`revokeClientArtifacts`). Los `security_version` de
    `applications` y `application_accesses` (`migrations/1795798773001_organization.sql:35`, `:51`) hoy son solo
    contadores: el código lee únicamente el de `users` (`src/sessions/sso-sessions.ts:69`). Se suben igual, para que el
    dato quede coherente cuando algo los lea, pero ninguna garantía de este ADR depende de ellos.
13. **Pausar** (lo hace el dueño) = `applications.status = 'paused'` (valor nuevo), `applications.security_version + 1` (solo contador, ver d12) y borrar los
    artefactos de todo el client. Nadie entra mientras dura: `authorizeClient` exige `active`, así que fallan el login, el
    SSO, el canje y el refresh. **Reactivar** vuelve a `active` y no revive nada. No se borra ningún dato (direcciones,
    personas, bloqueos). **El `ClientStore` pasa a devolver también las apps en pausa**: si no, `/oidc/auth` termina en el
    error `invalid_client` de la librería y la persona nunca llega a la pantalla L2 del Portal.
14. **Suspender** (lo hace solo root, por CLI: `pnpm app:suspend`/`app:reactivate`) usa el valor `suspended` que ya
    existe. A diferencia de la pausa, el dueño **no** la puede deshacer y el `ClientStore` sigue sin devolverla (la
    persona ve el error de la librería, como hoy). **Decidido por Juan el 2026-12-09 (D-1): el dueño tampoco la puede
    borrar.** Toda mutación del dueño sobre una app suspendida, `DELETE` incluido, da `409 APP_SUSPENDED`; la consola la
    muestra sin controles. Así la suspensión sirve como mitigación de phishing: el dueño de una app trucha no puede
    borrarla para crear otra igual ni para hacer desaparecer el rastro; solo root la reactiva (un borrado por CLI queda fuera
    de esta tanda). La suspensión no
    libera el lugar del tope (d4). Al reactivar (`app:reactivate`) la app vuelve a `active` aunque antes de la suspensión
    estuviera en pausa.
15. **Eliminar** (confirmación escribiendo el nombre exacto, verificada también en el servidor; nunca con la app suspendida,
    d14) borra para siempre, en
    una transacción: artefactos del client en `oidc_payloads`, `signup_challenges` de la app, ApplicationAccesses, client
    (sus URIs caen por `ON DELETE CASCADE`), Application y, si su Tenant queda sin apps, sus Memberships y el Tenant. Las
    cuentas NEXO de las personas no se tocan. `audit_events` no tiene FK a tenant ni a application, así que la historia
    queda. Es un borrado físico, no lógico: lo pidió el diseño ("se borra la conexión para siempre").

### Login, datos de uso y auditoría

16. **Pantallas L1 y L2 del login.** `GET /v1/portal/interactions/:id` suma `appPaused` (que una app esté en pausa no es
    un dato de ninguna persona: se puede mostrar antes de pedir la contraseña). `POST /v1/portal/sessions` y la
    verificación del código para una cuenta existente suman `reason: 'blocked' | 'paused'` al `access: 'denied'`, **solo
    después de autenticar** (credenciales o código correctos), así no se filtra a un tercero si una persona está
    bloqueada. Una Membership suspendida o un client apagado siguen siendo el "Sin acceso" genérico.
17. **Root sin pantalla.** CLIs de operador: `app:suspend`, `app:reactivate` y `app:owner <clientId> <email>` (asigna el
    dueño de una app existente, por ejemplo Brújula a la cuenta de Juan, como muestra el diseño, y le suma acceso). `app:owner`
    exige que el client tenga exactamente una redirect URI y a lo sumo una post-logout (la consola edita una de cada una) y
    acepta `home_url` vacía.
18. **Último ingreso por app:** `application_accesses.last_login_at`, que se escribe en el canje del code (el momento en
    que la app recibió a la persona), dentro de la misma validación de `findAccount` (`src/oidc/index.ts:119-139`).
19. **Auditoría** (append-only, misma tabla): `app.created`, `app.updated` (con los nombres de los campos cambiados, nunca
    los valores), `app.secret_rotated`, `app.paused`, `app.resumed`, `app.deleted`, `app.suspended`, `app.unsuspended`,
    `app.owner_assigned`, `app.person.blocked`, `app.person.reactivated`; y `auth.logout` con `reason: 'account_logout'`.
    Actor = el dueño (o `NULL` con `via: 'cli'`), `tenant_id` = el de la app, `metadata.clientId` y, si aplica,
    `targetUserId`. Nunca el secreto, el email ni las URLs.
20. **Frenos y abuso:** además del freno grueso por IP (`REQUEST_LIMIT_PER_MIN`) y del tope de 3, GCRA en
    `login_throttle` por cuenta: `account_write` (toda mutación de la consola, 60 cada 15 min) y `app_create` (10 altas
    por día, para que crear y borrar en bucle no sirva para generar `client_id` sin fin). Mismo `429 RATE_LIMITED` con
    `Retry-After`. Lecturas sin freno propio.

### SSO silencioso en apps de terceros

21. **Decidida por Juan el 2026-12-09: opción B** (ver "Decisiones para Juan"). Con la consola, una app abierta puede ser de cualquiera. Si el
    alta silenciosa de AUT-21 sigue valiendo para todas, el dueño de una app maliciosa puede llevar a cualquier visitante
    con sesión de NEXO a su `/oidc/auth` con `prompt=none` y recibir en su `redirect_uri` el `sub`, el email y el nombre
    de esa persona **sin que toque nada**. Por eso el alta silenciosa queda solo para las apps de NEXO
    (`first_party`, que marca el operador) y en las apps creadas desde la consola la primera entrada pide la
    contraseña (o el código), que hace de consentimiento. Con acceso ya dado, el SSO vuelve a ser directo. Lo implementa
    AUT-28, que entra en la tanda y se mergea antes que AUT-24. Matiza AUTH-010 d9 y revierte en parte AUT-21 D3. La
    opción descartada (alta silenciosa para todas las apps) dejaba que el dueño de cualquier app abierta identificara en
    silencio a cualquier visitante con sesión de NEXO.

### Lista "Apps donde entrás con NEXO"

22. **Decidida por Juan el 2026-12-09: debajo del nombre de cada app va su dirección** (`home_url`, revalidada con
    `parseHomeUrl`, sin `https://` ni la `/` final), en el lugar donde el diseño muestra una descripción. No se agrega un
    campo de descripción: el alta aprobada (G) no lo pide y sería texto libre de un tercero mostrado a otras personas.
    Mostrar la dirección además ayuda a reconocer una app trucha con nombre parecido (ver Consecuencias). `GET
    /v1/portal/account` ya devuelve `usedApps[].homeUrl` (AUT-23); lo muestra AUP-18.

## Consecuencias

- NEXO pasa a tener un rol nuevo, **dueño de app**, que administra el acceso a SU app sin token de management ni
  `tenant_admin`. FR-11 y las APIs `/v1/platform/*` y `/v1/tenants/*` (S3) siguen siendo el camino para operadores y para
  apps que administren accesos por API; la consola es otra puerta, de autoservicio, sobre las mismas reglas de dominio.
- `applications.status` suma `paused`; `authorizeClient` no cambia (sigue exigiendo `active`). El `ClientStore` deja de
  ser "solo `active`" para la app (`paused` también), no para el client ni el tenant.
- El borrado físico de una app borra la lista de personas: no hay papelera. Lo dice la pantalla J3.
- Cualquiera con cuenta puede crear una app con un nombre parecido al de otra y mostrarse en el login como "Entrá a
  {nombre}" (phishing por nombre). Mitigación del MVP: el tope, los frenos, la auditoría, la suspensión por CLI (que el dueño no puede deshacer ni borrar,
  d14) y la dirección de la app debajo de su nombre en "Apps donde entrás" (d22). Antes de
  exponer NEXO afuera (AUT-13) hay que revisar si se muestra el dominio de la app en el login o se reservan nombres.
- Una persona bloqueada que pide "Ir a tu cuenta NEXO" desde L1 vuelve a pasar por el login: el login denegado no crea
  sesión central (AUT-7 D1). Se acepta.
- `docs/api/mvp-contracts.md` y `docs/data-model-mvp.md` se actualizan en cada issue (lista en cada uno). Al pasar este
  ADR a ACORDADO se agregan notas de reemplazo en AUTH-009 (d5), AUTH-010 (d9, supuesto) y en FR-01 de AUTH-MVP-001.

## Alternativas consideradas

- **A. El Portal como client OIDC de primera parte con BFF** (SSR de Astro guarda tokens; la consola llama a una API con
  `Authorization: Bearer`). Es lo que haría un servicio en otro dominio. Descartada para el MVP: el Portal hoy no tiene
  estado ni secretos y su SSR no habla con Auth; habría que sumar un store de sesión (o cookies cifradas a mano), el
  secreto del client en el Portal, refresh con singleflight, `openid-client` en el Portal y validación de JWT propios en
  Auth (`jose` como dependencia directa), para terminar en el mismo origen con la misma superficie XSS. Contradice
  `mvp-contracts.md:183` ("Portal no maneja tokens"). Se retoma si la consola se muda de dominio.
- **A'. La consola como SPA con client público y tokens en memoria** (modelo de la consola de cuentas de Keycloak).
  Descartada: tokens en el navegador, contra AUTH-009 d4; exige habilitar clients públicos y `token_endpoint_auth_method
  none`.
- **C. Login propio de la consola sin interacción OIDC** (un `POST` de email y contraseña que crea la sesión central).
  Descartada: duplica login, registro, frenos, SSO y "otra cuenta", y es justo el "login propietario al margen del
  protocolo" que prohíbe `mvp-contracts.md:110`.
- **Canjear el code del callback dentro de Auth.** No agrega nada: no se usa ningún token y la sesión ya existe. Se
  descarta y se documenta que el code muere sin canje.
- **Tenant personal por dueño (sus 3 apps en uno).** Descartada: una persona que usa dos apps del mismo dueño compartiría
  Membership, y borrar una app dejaría Memberships huérfanas o exigiría lógica para saber si siguen usándose.
- **Pausa sin revocar artefactos** (al reactivar, los refresh de menos de 8 h vuelven a servir). Descartada por
  consistencia con AUTH-011 d6: todo lo que corta el acceso revoca, y reactivar nunca revive.
- **Renovar el secreto con período de gracia (dos secretos válidos un rato).** Descartada: el diseño aprobado dice "deja
  de andar en el momento" y la columna guarda un solo hash. Si se pide rotación sin corte, va en otro ADR.
- **Argon2 para el secreto.** Descartada por la razón de T8 de AUT-5 (decisión 10).
- **Borrado lógico de la app.** Descartado: el diseño promete borrado para siempre; la auditoría ya conserva la historia.

## Decisiones para Juan

Resueltas por Juan el 2026-12-09:

1. Alta silenciosa por SSO: **solo en las apps de NEXO** (opción B; d21, `docs/issues/AUT-28.md`).
2. Debajo del nombre en "Apps donde entrás con NEXO": **la dirección de la app**, sin campo de descripción (opción A; d22,
   `nexo-auth-portal/docs/issues/AUP-18.md`).
3. (D-1) Una app suspendida por root **no la puede borrar su dueño**: `DELETE` también da `409 APP_SUSPENDED` (d14,
   `docs/issues/AUT-25.md`, `nexo-auth-portal/docs/issues/AUP-20.md`).
4. (D-2) **Una tarjeta por lugar libre** en "Tus apps": con 1 app, la tarjeta principal "Agregar una app" más el lugar
   "Agregar otra app"; con 2, solo la tarjeta principal; con 3, el aviso del tope (`nexo-auth-portal/docs/issues/AUP-18.md`).

## Fuera de esta decisión

"Uso una app" (detalle de una app que la persona usa, dejar de usarla), recuperación de contraseña (FR-09, AUT-29),
invitaciones, MFA y reautenticación para acciones sensibles, más de una `redirect_uri` por app, editar el nombre, clients
públicos, notificaciones por email al dueño o a las personas, y las APIs de administración de S3.

## Referencias

- Diseño: `_consola-canvas/project/` (D, E, F, G, H, I, J1, J2, J3, K, L1, L2 y sus variantes `Tab-*` y `Desk-*`).
- [AUTH-005](./AUTH-005-access-administration.md), [AUTH-008](./AUTH-008-tenant-application-ownership.md),
  [AUTH-009](./AUTH-009-mvp-profile.md), [AUTH-010](./AUTH-010-open-signup-from-app.md),
  [AUTH-011](./AUTH-011-session-lifecycle.md).
- Issues: AUT-22 a AUT-29 (Service) y AUP-18 a AUP-23 (Portal).
