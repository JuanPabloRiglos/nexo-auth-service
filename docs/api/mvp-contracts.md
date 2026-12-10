# Contratos MVP — APIs de Auth

**Estado:** propuesta de contratos para revisión. Los nombres y campos propios son un perfil de portfolio; no afirman implementación. Los endpoints del protocolo OIDC pertenecen a la biblioteca seleccionada en AUTH-SPIKE-001 y deben publicarse según OIDC Discovery/OIDC Core, no inventarse aquí.

## Convenciones HTTP

JSON UTF-8 en APIs propias con envelope de éxito `{ "data": { ... } }`; errores `{ "error": { "type": "validation_error|authentication_error|authorization_error|conflict|rate_limit|internal_error", "code": "SCREAMING_SNAKE_CASE", "message": "...", "details": [{"field":"...","code":"...","message":"..."}], "requestId": "..." } }`. Éxitos y errores propios incluyen el header `X-Request-Id`; errores conservan además `error.requestId`. Respuestas 204 no llevan body. `details` se omite cuando no aporta; nunca incluir stack, SQL ni valores sensibles. Códigos HTTP: 400 request inválido, 401 falta/invalidación de autenticación, 403 principal autenticado sin permiso, 404 recurso scoped inexistente, 409 conflicto/uso, 202 trabajo aceptado con delivery pendiente, 429 límite, 5xx falla interna. Login, aceptación de invitación antes de validar token y recovery usan respuestas genéricas donde diferenciar identidad permitiría enumeración. Errores OIDC no usan este envelope. Categorías y shape siguen [engineering baseline](../../../nexo-architecture/docs/engineering-baseline.md).

APIs de administración requieren `Authorization: Bearer <access_token>` emitido para audiencia `nexo-auth-management`, expiración corta y scopes/roles requeridos validados server-side con estado actual. El token debe ser access token, nunca ID token.

## Autorización OIDC desde una app

`GET /oidc/auth` acepta `prompt=create` junto con los parámetros habituales de Authorization Code con PKCE. El provider
redirige a `/registro/<uid>` para iniciar esa interacción. Discovery en `/oidc/.well-known/openid-configuration` publica
`prompt_values_supported: ["none", "login", "create"]`. Combinar `create` con `none` devuelve `invalid_request`.
Con `prompt=none`, sin sesión central válida o sin acceso a la app (y sin posibilidad de alta en una app abierta de NEXO, AUT-21; en una app de terceros la primera vez siempre pide login, AUT-28) el callback trae `error=login_required` (antes `interaction_required`).

## APIs propias propuestas

| Operación | Método/ruta propuesta | Actor | Efecto y status |
|---|---|---|---|
| Bootstrap operador | Procedimiento local one-shot | Operador inicial | Crea grant y marca en transacción; sin endpoint/master secret |
| Crear Tenant | `POST /v1/platform/tenants` | `platform_operator` | Crea organización; 201 |
| Suspender/reactivar Tenant | `PATCH /v1/platform/tenants/{tenantId}` | `platform_operator` | Cambia estado; 200 |
| Crear Application | `POST /v1/platform/tenants/{tenantId}/applications` | `platform_operator` | App dentro de Tenant; 201. El autoservicio de una persona va por la consola (`POST /v1/portal/account/apps`, AUT-24); esta API de operador sigue en S3 |
| Suspender/reactivar Application | `PATCH /v1/platform/tenants/{tenantId}/applications/{applicationId}` | `platform_operator` | Cambia estado; 200 |
| Crear OAuth client | `POST /v1/platform/tenants/{tenantId}/applications/{applicationId}/clients` | `platform_operator` | Cliente técnico y redirects exactos |
| Provisionar app administrativa Tenant | `POST /v1/platform/tenants/{tenantId}/management-application` | `platform_operator` | Crea una Application reservada `nexo-tenant-admin` + client/BFF administrado por plataforma |
| Dar acceso al panel admin Tenant | `PUT /v1/platform/tenants/{tenantId}/memberships/{membershipId}/management-access` | `platform_operator` | Asegura Membership + ApplicationAccess a app admin; no concede rol |
| Conceder/revocar tenant admin | `PUT/DELETE /v1/platform/tenants/{tenantId}/memberships/{membershipId}/roles/tenant-admin` | `platform_operator` | Grant auditado; 200/204 |
| Suspender/reactivar User global | `PATCH /v1/platform/users/{userId}` | `platform_operator` | Cambia estado global |
| Crear invitación | `POST /v1/tenants/{tenantId}/invitations` | `platform_operator` o `tenant_admin` scoped | Persiste scopes y delivery pending; post-commit intenta envío; 202 |
| Contexto de invitación | `POST /v1/invitations/context` | Portador de token | Modo NEW/EXISTING y contexto mínimo tras validar token; no consume; 200 |
| Aceptar invitación NEW/EXISTING | `POST /v1/invitations/accept` | Portador link; EXISTING además password actual | NEW crea Credential; EXISTING añade acceso sin sesión/tokens; 200 |
| Reenviar invitación | `POST /v1/tenants/{tenantId}/invitations/{invitationId}/resend` | operador/admin scoped | Rotación + envío post-commit; 202 |
| OIDC interaction status | `GET /v1/portal/interactions/{interactionId}` | Cookie central de Auth | Contexto mínimo de interacción válida; 200/404 genérico |
| Continuar login OIDC | `POST /v1/portal/sessions` | Cookie central + interactionId | No es login OAuth alternativo; autentica dentro de interacción; 200 con `access`; `continuation` opaca solo si es `granted` |
| Registro abierto | `POST /v1/portal/signups`, `POST /v1/portal/signups/verify`, `POST /v1/portal/signups/complete` | Cookie `_interaction` + interactionId | Solicita código, verifica y vincula la cuenta o completa el alta |
| Estado sesión central | ~~`GET /v1/portal/session`~~ | — | Reemplazada por `GET /v1/portal/account` (AUT-23); ver la sección "Consola (AUTH-012)" |
| Otra cuenta | `POST /v1/portal/interactions/{interactionId}/switch-account` | Cookie `_interaction` + interactionId + Origin del issuer | "Entrar con otra cuenta" desde "Sin acceso": cierra la sesión central (si hay) y devuelve la `continuation` que reinicia la autorización de la misma app (AUT-19); ver la sección "Otra cuenta" |
| Logout central | `GET` y `POST /v1/portal/logout` | Cookie host-only de Auth (el POST suma Origin del issuer) | Reemplaza a `DELETE /v1/portal/session` (AUTH-011, AUT-20). Solo con `OIDC_LOGOUT_UI=portal`; ver la sección "Logout" |
| Solicitar recovery | `POST /v1/portal/password-recovery-requests` (AUT-29) | Origin del issuer; `{email}` | Genérico y token anterior invalidado; 202; ver la sección "Recuperar la contraseña" |
| Verificar el link | `POST /v1/portal/password-recoveries/check` (AUT-29) | Origin del issuer; `{token}` | No lo consume; 200 o 400 `RECOVERY_TOKEN_INVALID` |
| Completar recovery | `POST /v1/portal/password-recoveries` (AUT-29) | Origin del issuer; `{token,newPassword}` | Cambia credential y cierra todo lo abierto; 204 sin cuerpo |
| Suspender Membership / acceso | `PATCH /v1/tenants/{tenantId}/memberships/{membershipId}`, `PUT/DELETE /v1/tenants/{tenantId}/memberships/{membershipId}/applications/{applicationId}` | operador/admin scoped | Cambio auditado y linealizado; 200/204 |

Todas las operaciones listadas pertenecen al alcance MVP, sujetas a la biblioteca OIDC para rutas estándar. `platform_operator` administra Tenant, Application, clients y grants de roles; solo él puede suspender/reactivar User global. Cada Tenant recibe una Application administrativa reservada y client/BFF gestionado por plataforma. Para otorgar `tenant_admin`, primero existe Membership y ApplicationAccess vigentes al cliente administrativo de ese Tenant; luego `platform_operator` hace grant separado. Emitir un token de management y cada request de consola/API requieren Membership, app administrativa activa, ApplicationAccess y role grant vigentes en servidor. No hay endpoint que confiera rol al aceptar invitación ordinaria. No se confía en role claims antiguos. Esto cubre el control plane acotado del portfolio, no IAM general.

### Matriz mínima de autorización administrativa

Los scopes se asignan en servidor únicamente según rol vigente, aplicación administrativa y contexto autorizado; solicitar un scope no concede permisos. Las rutas `/v1/platform/*` requieren `platform_operator` y `platform:manage`, incluidas todas las operaciones sobre Applications administrativas reservadas, sus clients, accesos y roles.

| Rutas tenant-scoped | Scope requerido | Actor y restricciones |
|---|---|---|
| `POST /v1/tenants/{tenantId}/invitations` y `POST .../invitations/{invitationId}/resend` | `tenant:invitations:write` | `tenant_admin` de ese Tenant o `platform_operator` con grant vigente y contexto explícito autorizado; scopes de invitación limitados a apps ordinarias |
| `PATCH /v1/tenants/{tenantId}/memberships/{membershipId}` | `tenant:members:write` | Mismos actores; `tenant_admin` no puede mutar su Membership administrativa ni otra Membership con rol administrativo vigente; operador responsable |
| `PUT/DELETE /v1/tenants/{tenantId}/memberships/{membershipId}/applications/{applicationId}` | `tenant:access:write` | Mismos actores; app ordinaria del Tenant; nunca acceso a app administrativa reservada por esta ruta |

`tenant_admin` no administra User global, OAuth clients ni roles y no opera fuera de su Tenant. Tampoco puede concederse acceso a una app administrativa ni invitar a ella: las rutas platform son el único camino para esos recursos y requieren operador. No puede modificar Memberships con rol administrativo vigente, propia o ajena; evita escalamiento y bloqueo de administradores. El operador mantiene las mismas comprobaciones de estados vigentes y auditoría.

## Campos de requests y responses propias

Todos los campos de ejemplo son propuestas del contrato NEXO, no extensiones al protocolo OIDC.

| Ruta | Request (campos) | Response de éxito (campos) |
|---|---|---|
| `POST /v1/tenants/{tenantId}/invitations` | `email`, `applicationIds[]`, `Idempotency-Key` | `{data:{invitationId,deliveryStatus}}`; 202 |
| `POST /v1/invitations/context` | `token` | `{data:{mode:"NEW"\|"EXISTING",maskedEmail,tenantName,applications[]}}`; 200; no consume; no-store |
| `POST /v1/invitations/accept` | NEW: `token`, `newPassword`, `passwordConfirmation`; EXISTING: `token`, `currentPassword` | `{data:{accepted:true}}`; 200, sin sesión/tokens; rechaza campos de credencial de la otra rama |
| `POST .../invitations/{id}/resend` | `Idempotency-Key` | `{data:{invitationId,deliveryStatus}}`; 202 |
| `GET /v1/portal/interactions/{interactionId}` | cookie central Auth | `{data:{interactionId,clientName,mode,signupAllowed,homeUrl,sessionExpired,appPaused}}`; 200 (`appPaused`: booleano siempre presente, `true` solo si `applications.status = 'paused'` con client y tenant `active` (el Portal muestra "App en pausa", AUT-22); `sessionExpired`: booleano siempre presente, `true` solo si la interacción nació con una sesión de Nexo y esa sesión venció por tiempo (inactividad > 30 min, pasada la absoluta o `revoke_reason = 'expired'`), AUT-19; `mode`: `"login"` \| `"signup"` con `prompt=create`; `signupAllowed`: `self_signup` y app+tenant `active`; `homeUrl`: `applications.home_url` revalidada (https, o http solo a localhost, sin credenciales ni fragment) o `null`, nunca derivada del request, AUT-7) |
| `POST /v1/portal/sessions` | `interactionId`, `email`, `password` | `{data:{access:"granted",continuation}}` o `{data:{access:"denied",reason?}}` (`reason`, AUT-22: `"blocked"` si su acceso a esa app está `suspended` con la Membership activa, `"paused"` si la app está en pausa (gana sobre `blocked`); sin `reason` para cualquier otro motivo, y nunca sale antes de autenticar; un `reason` desconocido se trata como "Sin acceso"). Credenciales correctas sin acceso a la app, solo si la app NO es abierta (`self_signup = false`) o el acceso/la Membership están suspendidos; en una app abierta el login suma Membership y acceso y responde `granted` (AUT-21): sin `continuation`, la interacción queda sin resolver y no se crea sesión central; AUT-7); 200; response no token/cookie de app |
| `POST /v1/portal/signups` | `interactionId`, `email` | `{data:{expiresInS:600,resendAfterS:60}}`; 202; igual para emails nuevos y existentes |
| `POST /v1/portal/signups/verify` | `interactionId`, `code` (exactamente seis dígitos) | `{data:{next:"profile"}}` para email nuevo o `{data:{next:"continue",continuation,account:{access,reason?,addedApp,otherApps}}}` para cuenta existente (`reason` con el mismo contrato que en `POST /v1/portal/sessions`, solo con `access: "denied"` y tras verificar el código; AUT-22); 200 |
| `POST /v1/portal/signups/complete` | `interactionId`, `name`, `password` | `{data:{continuation}}`; 200 |
| ~~`GET /v1/portal/session`~~ | — | Reemplazada por `GET /v1/portal/account` (AUT-23, sección "Consola (AUTH-012)") |
| `POST /v1/portal/interactions/{interactionId}/switch-account` | cookie `_interaction`, Origin del issuer, body `{}` (se ignora) | `{data:{continuation}}`; 200; 403 `ACCESS_DENIED` sin Origin; 404 (interacción inexistente, vencida o distinta de la cookie) |
| `GET /v1/portal/logout` | cookie Auth | `{data:{clientName,homeUrl,confirm}}`; 200 o 404 (sin pedido pendiente, vencido o `library`) |
| `POST /v1/portal/logout` | cookie Auth, Origin del issuer, body `{}` | `{data:{redirectTo}}`; 200; 403 `ACCESS_DENIED` sin Origin; 404 como el GET |
| `POST /v1/portal/password-recovery-requests` (AUT-29; desvío consciente de la ruta `/v1/password-recovery-requests` propuesta: lo consume el Portal) | `email` | `{data:{expiresInS:1800}}`; 202, mismo cuerpo exista o no la cuenta |
| `POST /v1/portal/password-recoveries/check` (AUT-29) | `token` | `{data:{valid:true}}`; 200 o 400 `RECOVERY_TOKEN_INVALID` |
| `POST /v1/portal/password-recoveries` (AUT-29) | `token`, `newPassword` | 204 sin cuerpo; rota credential y cierra sesión central, codes, grants y refresh |
| `POST /v1/platform/tenants` | `name` | `{data:{tenant:{id,status}}}`; 201 |
| `PATCH /v1/platform/tenants/{tenantId}` | `status` (`active`/`suspended`) (en el MVP no hay endpoint: es CLI, `pnpm user:suspend`/`user:reactivate`, AUT-18) | `{data:{tenant:{id,status,updatedAt}}}`; 200 |
| `POST /v1/platform/tenants/{tenantId}/applications` | `name`, `slug` | `{data:{application:{id,tenantId,status}}}`; 201 |
| `PATCH /v1/platform/tenants/{tenantId}/applications/{applicationId}` | `status` (`active`/`suspended`) (en el MVP no hay endpoint: es CLI, `pnpm app:suspend`/`app:reactivate`/`app:owner`, AUT-27) | `{data:{application:{id,tenantId,status,updatedAt}}}`; 200 |
| `POST /v1/platform/tenants/{tenantId}/applications/{applicationId}/clients` | `name`, `clientType`, `redirectUris[]`, `postLogoutRedirectUris[]` | `{data:{client:{clientId,applicationId,clientType,status},clientSecret?}}`; 201 |
| `POST /v1/platform/tenants/{tenantId}/management-application` | `adminBffRedirectUris[]` | `{data:{application:{id,tenantId,status},client:{clientId,status}}}`; client secret se entrega solo a BFF de Auth, nunca al tenant admin |
| `PUT /v1/platform/tenants/{tenantId}/memberships/{membershipId}/management-access` | sin body | `{data:{applicationAccess:{membershipId,applicationId,status}}}`; 200 |
| `PUT /v1/platform/tenants/{tenantId}/memberships/{membershipId}/roles/tenant-admin` | sin body; requiere management ApplicationAccess vigente | `{data:{grantId,status}}`; 200 |
| `DELETE /v1/platform/tenants/{tenantId}/memberships/{membershipId}/roles/tenant-admin` | sin body | 204 |
| `PATCH /v1/platform/users/{userId}` | `status` (`active`/`suspended`) | `{data:{user:{id,status,updatedAt}}}`; 200 |
| `PATCH /v1/tenants/{tenantId}/memberships/{membershipId}` | `status` (`active`/`suspended`) | `{data:{membership:{id,tenantId,userId,status,updatedAt}}}`; 200 |
| `PUT/DELETE /v1/tenants/{tenantId}/memberships/{membershipId}/applications/{applicationId}` | PUT/DELETE sin body inicial | `{data:{applicationAccess:{membershipId,applicationId,status}}}` o 204 |

La operación de roles tiene actor/endpoint explícito separado de la invitación. El bootstrap inicial crea grant de `platform_operator` y marca one-shot en una transacción. Grants posteriores requieren procedimiento seguro y auditado con actor platform; no se configura un master secret HTTP. La herramienta de administración puede ser un cliente confidencial con scopes limitados; cada operación valida grant y Membership/ApplicationAccess vigentes.

Los responses deben tener DTOs explícitos; `clientSecret` se entrega exactamente una vez y no vuelve a consultarse. Si el cliente se recrea, se rota el secreto por procedimiento administrativo auditado. Paginación para listados que se agreguen después: `limit` acotado, `cursor` opaco y `nextCursor` nullable; no agregar listados abiertos si el MVP no los necesita.

## Campos de dominio y límites

IDs opacos (formato se decide en implementación), timestamps UTC ISO-8601. `email` se normaliza para lookup y unicidad; no se devuelve en listas cross-tenant sin necesidad. `applicationIds` se valida que pertenezcan al path Tenant. Password solo en requests TLS, nunca response/log. Token de invitación y recovery solo se aceptan por flujo correspondiente, expiran y son de un uso. La aceptación NEW verifica email mediante la invitación; no hay endpoint de verificación aparte.

`POST /v1/invitations/context` devuelve 200 y modo/contexto mínimo solo con token válido; token inexistente, expirado, usado o revocado devuelve 400 `INVITATION_INVALID` genérico. Context y accept usan `Cache-Control: no-store`, `Referrer-Policy: no-referrer` y el mismo limitador compartido propuesto: 30 solicitudes/IP/15 min y 5/token hash/15 min, con almacén de claves acotado y rechazo al saturarse. No exponer el token ni sus hashes en logs. Context no consume el token ni garantiza la rama de aceptación.

El modo mostrado por el cliente nunca es autoritativo: aceptación decide bajo transacción y unicidad de email normalizado. NEW requiere password y confirmación coincidentes; EXISTING exige `currentPassword` contra Credential actual, User activo y email verificado coincidente. No necesita sesión SSO ni interacción OIDC; no cambia Credential ni crea sesión/tokens. Se rechazan otros campos de credencial. Si desde context NEW el email pasó a existir, devolver 409 `INVITATION_CONTEXT_CHANGED` sin consumir invitación ni sobrescribir password; la UI vuelve a consultar contexto y solicita `currentPassword`. Nunca convertir automáticamente NEW en EXISTING. Cuenta o Membership suspendida no se reactiva por invitación.

Claims/campos OIDC no se redefinen como protocolo NEXO propietario. Perfil requerido: issuer configurado, `sub` opaco estable para User, `aud` acorde al cliente/resource, `exp`, `iat`, `nonce` cuando corresponda, `auth_time` si requerido por biblioteca y claims Tenant/Application solo cuando autorización se verificó. No incluir roles de negocio. Access token: audiencia de API consumidora; ID token: audiencia del cliente y solo prueba login. Firmas/algoritmos según biblioteca/política; validar `iss`, `aud`, `exp`, `nbf`, `alg`, `kid`, sin `alg=none` y con allowlist.

## Perfil OIDC

La aplicación inicia Authorization Code + PKCE S256; cliente confidencial BFF genera/valida `state`/`nonce`, registra PKCE verifier de manera server-side y callback exacto. Provider Auth valida client, redirect URI exacta y PKCE en autorización/code exchange. Code es corto y de un uso; exchange vuelve a comprobar estado actual de User/Tenant/Application/Membership/Access. La biblioteca procesa interacción del usuario por un `interactionId` opaco, corto, vinculado en servidor al request OIDC y no reusable; `POST /v1/portal/sessions` autentica dentro de esa interacción. Si no hay interacción OIDC válida, la ruta no emite sesión ni continuación. La continuación es opaca, ligada a la interacción y validada por Auth; nunca un redirect URL arbitrario. Endpoints estándar (discovery, authorize, token, JWKS, logout si soportado) y parámetros exactos los determina el spike. No mantener login propietario que emita tokens OAuth al margen del protocolo.

El JWT válido no elimina la necesidad de que cada operación administrativa valide access token audience/scopes y relaciones vigentes en servidor. Para API de negocio, el consumidor valida access token (audience incluida) y permisos locales. Con token de 300 s + leeway 30 s, 330 s es límite nominal solo con relojes issuer/consumer alineados; el bound real agrega el desfase entre ellos. Para prometer 330 s real, presupuesto combinado de leeway+clock drift debe ser <=30 s. Cache u offline validation añade su propia ventana y no queda cubierta.

## Refresh (AUT-16)

Para que el BFF de una app renueve su access token sin pasar por el login, durante la vida de la sesión central.

- **Canje de code** (`POST /oidc/token`, `client_secret_basic`): igual que siempre, más `refresh_token`. Sin `offline_access`: el refresh
  no sobrevive al logout. Discovery: `grant_types_supported = ["authorization_code","refresh_token"]`; `scopes_supported` sin `offline_access`.
- **Refresh:** `grant_type=refresh_token&refresh_token=<R>` (opcional `scope`, solo un subconjunto). 200 con `access_token` (JWT,
  `aud` = `urn:nexo:app:<appId>`), `id_token`, `refresh_token` **nuevo siempre**, `expires_in` (tiempo restante, no 300 fijo) y
  `token_type`. El refresh anterior deja de servir en el acto (rotación en cada uso, sin gracia).
- **Cualquier falla es `400 invalid_grant`:** refresh viejo o reusado, sesión vencida por inactividad o por las 8 h, logout, usuario o
  acceso suspendido. El BFF no las distingue: **siempre manda a `/oidc/auth`**. Si la sesión central sigue viva (por ejemplo, después
  de un reuse), vuelve con code sin pedir contraseña.
- **Reuse o carrera:** se revoca la familia entera (Grant y todos sus tokens), incluido el refresh que acaba de ganar la carrera, y se
  audita `auth.refresh.reuse_detected`. La sesión central **no** se cierra.
- **Inactividad:** un refresh exitoso cuenta como actividad y extiende los 30 min, con tope en las 8 h desde el login. Un re-login en la
  misma sesión (`prompt=login`, `prompt=create`, o volver tras vencer por inactividad) corta los refresh de las familias anteriores.
- **Obligaciones del BFF (Brújula):**
  - Guardar el último `refresh_token` y el último `id_token` server-side.
  - **Singleflight entre instancias** (no solo dentro del proceso): un lock por sesión del BFF en su store compartido. Dos instancias
    que refrescan a la vez desloguean a la persona.
  - El refresh sale **siempre de un request de la persona**, nunca de un timer ni de un keep-alive de Realtime: cuenta como actividad
    y uno automático anularía los 30 min de inactividad.
  - Ante `invalid_grant` o una respuesta perdida (timeout), **no reintentar**: mandar a `/oidc/auth`.

## Logout (AUT-20)

### Para las apps (BFF)

- **"Salir" es logout local y nada más** (AUTH-011 d9): el BFF borra su sesión y sus tokens y pone una cookie efímera de salida (host-only, `HttpOnly`, `Secure`, `SameSite=Lax`, ≤ 5 min). Auth nunca borra cookies de la app. La app muestra su pantalla de salida con la opción "Cerrar también en todas las apps".
- **El logout central es esa opción.** El BFF usa el `id_token` que guardó del lado del servidor (≤ 5 min, un solo uso), buscado **solo** por la cookie de salida (nunca un id en la URL). El botón es un **POST** con chequeo de `Origin` o token CSRF atado a esa cookie. Sin `id_token`, va sin hint y Nexo pregunta. Entonces redirige el navegador a `GET {issuer}/session/end?id_token_hint=<último id_token>&post_logout_redirect_uri=<URI registrada>&state=<opaco>` (`client_id` es opcional si va el hint). Mandar **siempre** `post_logout_redirect_uri`: la persona vuelve a la app; sin ella termina en "Cerraste sesión" de Nexo.
- **Confirmación:** con un hint válido de **esta** sesión (misma persona, emitido después del login de la sesión y para una app que esta sesión autorizó) Auth cierra directo y vuelve a la app. Sin hint, o con uno que no es de la sesión actual, el Portal pregunta antes. Riesgo aceptado: un `id_token` filtrado de la misma persona, emitido después del login y para una app de la sesión, sirve de hint también si salió de otro dispositivo; el daño es cerrar la sesión (molestia, no acceso).
- `post_logout_redirect_uri` tiene que coincidir **exacto** con una registrada (AUT-17); si no, error OIDC `invalid_request`. Auth vuelve con `?state=<el mismo>`.
- **Efecto:** se cierra la sesión central y se revocan los Grants de **todas** las apps de esa sesión, en una transacción. Sus refresh tokens y sus codes sin canjear dejan de servir en el acto (`invalid_grant`).
- **Lo que no hace:** los access tokens ya emitidos siguen valiendo hasta su `exp` (≤ 300 s más 30 s de skew). No hay back-channel ni front-channel: las otras apps se enteran en su próximo refresh. El endpoint de revocación sigue apagado.

### Para el Portal (solo con `OIDC_LOGOUT_UI=portal`; con `library` ambas rutas dan siempre 404)

`GET /v1/portal/logout` (cookie `__Host-nexo_session`, `Cache-Control: no-store`):

```jsonc
{ "data": { "clientName": "Brújula", "homeUrl": "https://brujula.example.com/", "confirm": true } }
// clientName: string | null (pedido sin client); homeUrl: string | null (revalidada con parseHomeUrl)
```

`POST /v1/portal/logout` (Origin igual al del issuer, cookie de sesión, body `{}`):

```jsonc
{ "data": { "redirectTo": "http://localhost:5173/?state=abc" } }   // la URI registrada + state
{ "data": { "redirectTo": "/sesion-cerrada" } }                     // la app no mandó post_logout_redirect_uri
```

- `404 NOT_FOUND` si no hay sesión con cuenta, si no hay pedido pendiente o si el pedido tiene más de 300 s; un segundo POST da 404. `403 ACCESS_DENIED` sin Origin o con otro.
- La barrera es este endpoint: `redirectTo` solo puede ser `/sesion-cerrada` o una URI que la librería validó contra las registradas del client. El GET nunca devuelve el `xsrf`, el hint, el `accountId` ni el email, y el POST nunca redirige a una URL del body o de headers.
- Sin sesión central, la librería no pasa por `/salir`: auto-postea su confirmación y vuelve a la `post_logout_redirect_uri` o a `/sesion-cerrada`.

## Consola (AUTH-012)

La consola ("Tu cuenta NEXO") usa la sesión central de NEXO, en el mismo origen que Auth, y entra por una app reservada (`ACCOUNT_CLIENT_ID`, default `nexo-cuenta`; la deja lista `pnpm account:setup`). Todas las respuestas llevan `Cache-Control: no-store` y el envelope de errores de siempre. Orden en toda ruta autenticada: `403 ACCESS_DENIED` sin Origin del issuer (solo mutaciones, antes de leer el body) -> `401 UNAUTHENTICATED` -> `403 ACCESS_DENIED` -> validación del body (`400`).

- **`401 { error: { type: "authentication_error", code: "UNAUTHENTICATED" } }`**: sin sesión central válida (cookie ausente, inactiva más de 30 min, vencida a las 8 h, `security_version` distinta o persona suspendida), o con sesión válida pero sin ningún acceso a `nexo-cuenta` todavía (abrió la sesión en otra app: el Portal manda a `/v1/portal/account/login` y el SSO le suma el acceso).
- **`403 ACCESS_DENIED`**: sesión válida pero el acceso a `nexo-cuenta` (o su Membership en el Tenant "NEXO") está suspendido: esa persona está bloqueada en la consola. El logout sigue funcionando.
- Usar la consola cuenta como actividad: cada pedido autenticado mueve `last_seen_at` de la sesión.

| Ruta | Respuesta |
|------|-----------|
| `GET /v1/portal/account/login` (navegación; `?crear=1` opcional, cualquier otro valor se ignora) | `303 Location: /oidc/auth?client_id=<ACCOUNT_CLIENT_ID>&response_type=code&scope=openid&redirect_uri=<origen>/v1/portal/account/callback&state=<aleatorio>&code_challenge=<S256>&code_challenge_method=S256[&prompt=create]`. Nunca toma un destino del request. |
| `GET /v1/portal/account/callback` (cualquier query) | `303 Location: /cuenta?entrada=1`, `Referrer-Policy: no-referrer`. No lee ni canjea el `code` (el secreto del client se descartó al crearlo) y no escribe nada. |
| `GET /v1/portal/account` | `200` con el cuerpo de abajo. Reemplaza a `GET /v1/portal/session`, que nunca se implementó. |
| `POST /v1/portal/account/logout` (Origin del issuer, body `{}`) | `200 { "data": { "redirectTo": "/sesion-cerrada" } }`; cierra la sesión central (`auth.logout`, `reason: "account_logout"`), revoca los refresh de esa sesión y borra la cookie. Valida solo la sesión (no el acceso a `nexo-cuenta`). Sin sesión: `401`. |

```jsonc
{ "data": {
  "user": { "name": "Juan" /* string | null */, "email": "juan@example.com", "emailVerified": true },
  "ownedApps": [ { "clientId": "brujula-k3x9qa" /* o null: app propia sin client, cuenta para el tope */, "name": "Brújula", "status": "active" /* | "paused" | "suspended" */,
                   "acceptsNewPeople": true, "homeUrl": "https://brujula.example.com/" /* revalidada con parseHomeUrl, o null */ } ],
  "usedApps": [ { "clientId": "brujula", "name": "Brújula", "homeUrl": "https://brujula.example.com/" /* o null */ } ],
  "limits": { "maxOwnedApps": 3 }
} }
```

`ownedApps`: apps con `owner_user_id` = la persona, en cualquier estado, orden `created_at, id`. `usedApps`: apps donde entra (acceso, Membership, app, client y tenant `active`), sin la app reservada, orden `name, id`. No hay parámetro para pedir las de otra persona.

### Conectar una app (AUT-24)

Tope de 3 apps propias (`limits.maxOwnedApps`, en cualquier estado) y email primario verificado. Cada app nace con su propio Tenant, un client confidencial con una `redirect_uri` y una vuelta de salir, y el acceso activo del dueño.

| Ruta | Respuesta |
|------|-----------|
| `POST /v1/portal/account/apps` (Origin del issuer) | `201 { "data": { "app": AppDetail, "clientSecret": "<43 caracteres base64url>" } }`. El secreto sale **solo** en este 201: se guarda hasheado (SHA-256) y no se puede volver a ver; tampoco va a logs ni a auditoría (`app.created` lleva `clientId` y `via: "console"`). |
| `GET /v1/portal/account/apps/:clientId` (`^[a-z0-9-]{3,64}$`, otro formato `400`) | `200 { "data": { "app": AppDetail } }`; `404 NOT_FOUND` si no existe **o no es de la persona** (mismo cuerpo). Nunca devuelve el secreto. |

```jsonc
// body del POST (strings: name hasta 200, URLs hasta 4096 en el schema; las reglas finas abajo)
{ "name": "Brújula", "homeUrl": "https://brujula.example.com", "redirectUri": "https://brujula.example.com/api/v1/auth/nexo/callback",
  "postLogoutRedirectUri": null /* o "" o una URL: vacía = la homeUrl */, "acceptsNewPeople": true /* ausente = false */ }
// AppDetail
{ "clientId": "brujula-k3x9qa", "name": "Brújula", "status": "active" /* | "paused" | "suspended" */, "acceptsNewPeople": true,
  "homeUrl": "https://brujula.example.com/" /* string | null (revalidada con parseHomeUrl) */,
  "redirectUri": "https://brujula.example.com/api/v1/auth/nexo/callback", "postLogoutRedirectUri": "https://brujula.example.com/",
  "issuer": "https://auth.localhost/oidc", "people": { "total": 4, "blocked": 1 } /* accesos de la app, incluido el dueño */ }
```

Reglas: nombre `trim`, 1 a 60 code points, sin controles ni saltos. URLs sin `#`, credenciales ni espacios, `https:` (o `http:` solo a `localhost`), hasta 2048 caracteres normalizadas. `client_id` = slug del nombre (hasta 24) + `-` + 6 `[a-z0-9]`.

**Orden de errores del POST:** `403 ACCESS_DENIED` (Origin) -> `401 UNAUTHENTICATED` / `403 ACCESS_DENIED` (sin acceso a la consola) -> `429 RATE_LIMITED` (frenos `account_write` y `app_create` por persona, `ACCOUNT_WRITE_*` y `APP_CREATE_*`, se gastan aunque el body sea inválido) -> `400` de schema o de JSON roto (`BAD_REQUEST`) -> `400 VALIDATION_FAILED` (con `details: [{ field, code }]`, `code` en `REQUIRED`, `TOO_LONG`, `INVALID`, `INVALID_URL`, `HTTPS_REQUIRED`; un campo extra falla sin `details`) -> `403 { type: "authorization_error", code: "EMAIL_NOT_VERIFIED" }` -> `409 { type: "conflict", code: "APP_LIMIT_REACHED" }`. El GET no tiene Origin ni freno.

### Administrar una app (AUT-25)

Todas operan sobre una app **propia** (`owner_user_id` = la persona) y llevan `Cache-Control: no-store`. Las mutaciones piden Origin del issuer y gastan el freno `account_write` (no el de alta). Validan con el compilador estricto: un tipo incorrecto (`"true"` donde va un booleano), un campo extra o un body vacío es `400 VALIDATION_FAILED` sin `details`. El `400` de schema es `VALIDATION_FAILED`; un JSON roto es `BAD_REQUEST`. `secret`, `pause`, `resume` y el DELETE **sin body** dan `400`: los tres primeros llevan `{}` y el DELETE lleva `{ "confirmName": "…" }`.

| Ruta | Body | Respuesta |
|------|------|-----------|
| `PATCH /v1/portal/account/apps/:clientId` | subconjunto no vacío de `homeUrl`, `redirectUri`, `postLogoutRedirectUri` (`null`/`""` = la `homeUrl` resultante), `acceptsNewPeople`; `name` no se edita | `200 { "data": { "app": AppDetail } }` |
| `POST .../secret` | `{}` | `200 { "data": { "clientSecret": "<43 caracteres>" } }`: **sale solo acá**; el anterior deja de servir en el request siguiente y las sesiones abiertas siguen |
| `POST .../pause` / `POST .../resume` | `{}` | `200 { "data": { "app": AppDetail } }`. Idempotentes (sin cambio: 200 sin auditoría). Pausar borra los Grants, codes y tokens del client; reactivar **no** los revive |
| `DELETE /v1/portal/account/apps/:clientId` | `{ "confirmName": "Brújula" }` (con `trim`, igual al nombre) | `204`. Borra la app, su client, sus accesos y desafíos de registro; el Tenant y sus Memberships solo si quedó sin applications. Las cuentas no se tocan |

**Orden de errores** (el primero que aplica gana): `403 ACCESS_DENIED` (Origin) -> `401`/`403` (sesión de la consola) -> `429 RATE_LIMITED` (`account_write`) -> `400` de schema -> `404 NOT_FOUND` (no existe **o no es tuya**, mismo cuerpo) -> `409 { type: "conflict", code: "APP_SUSPENDED" }` (la suspendió NEXO: ninguna operación del dueño, tampoco el DELETE) -> `400 VALIDATION_FAILED` con `details` (los de AUT-24 y `[{ "field": "confirmName", "code": "MISMATCH" }]`; un PATCH que deja la post-logout vacía en una app sin `homeUrl` da `[{ "field": "homeUrl", "code": "REQUIRED" }]`). Las auditorías (`app.updated` con `fields` = nombres de lo que cambió, `app.secret_rotated`, `app.paused`, `app.resumed`, `app.deleted`) llevan `clientId` y nunca valores de URL ni el secreto.

### Personas de una app (AUT-26)

Solo del dueño de la app (`owner_user_id`): ve únicamente a quienes tienen acceso a SU app, nunca un listado global ni sus otras apps. Todas llevan `Cache-Control: no-store`; `404 NOT_FOUND` (mismo cuerpo) si la app no existe o no es tuya, o si la persona no tiene acceso a esa app. Validan con el compilador estricto: un tipo incorrecto o un parámetro o campo extra es `400 VALIDATION_FAILED`; un JSON roto es `400 BAD_REQUEST`.

**`GET /v1/portal/account/apps/:clientId/people?filter=all|active|blocked&q=<texto>`** (`filter` default `all`, otro valor `400`; `q` de 1 a 100 caracteres, `ILIKE` sobre nombre y email con el `%`, el `_` y la barra invertida literales). Sin Origin ni freno; funciona también con la app suspendida (es lectura).

```jsonc
{ "data": {
  "people": [
    { "userId": "0193…", "name": "Juan" /* o null */, "email": "juan@example.com", "access": "active" /* | "blocked" */, "isOwner": true, "lastLoginAt": "2026-12-09T13:00:00.000Z" /* | null */ }
  ],
  "counts": { "total": 4, "active": 3, "blocked": 1 },  // de toda la app, sin filtro ni búsqueda (incluye al dueño)
  "truncated": false                                      // true si había más de 200 que cumplían filtro y búsqueda
} }
```

Orden: el dueño primero; después `lastLoginAt` descendente (sin ingreso al final), nombre y `userId`. Máximo 200 filas. `access` es `blocked` solo si el acceso a ESTA app está suspendido.

**`PATCH /v1/portal/account/apps/:clientId/people/:userId`** con `{ "access": "blocked" }` o `{ "access": "active" }` (obligatorio; `:userId` uuid) -> `200 { "data": { "person": Person } }` (mismo shape que en la lista). Origin del issuer y freno `account_write`. Bloquear marca el acceso `suspended`, borra los Grants, codes y tokens de esa persona en ESA app (`revokeClientArtifacts`) y audita `app.person.blocked` (`clientId`, `targetUserId`); no toca su Membership, su sesión central ni sus otras apps. Reactivar solo vuelve a `active` y audita `app.person.reactivated`: no revive nada, hay que entrar de nuevo. Pedir el estado que ya tiene: `200` sin cambios ni auditoría. El UUID de `:userId` se acepta en mayúsculas o minúsculas; "es el dueño" se resuelve en la base, así que el dueño en mayúsculas también da `409 OWNER_NOT_BLOCKABLE`, y la respuesta y la auditoría llevan el id en minúsculas. Con la app suspendida por NEXO el `409 APP_SUSPENDED` llega antes de mirar a la persona (coherente con AUT-25): una persona sin acceso en esa app suspendida da `409`, no `404`.

**Orden de errores:** `403 ACCESS_DENIED` (Origin) -> `401`/`403` (sesión de la consola) -> `429 RATE_LIMITED` (`account_write`) -> `400` de schema -> `404 NOT_FOUND` -> `409 { type: "conflict", code: "APP_SUSPENDED" }` (la suspendió NEXO) o `409 { type: "conflict", code: "OWNER_NOT_BLOCKABLE" }` (el dueño pide `blocked`).

## Otra cuenta (AUT-19)

`POST /v1/portal/interactions/{interactionId}/switch-account` (Origin igual al del issuer, cookie `_interaction` que coincide con el id, body `{}`; `Cache-Control: no-store`). Sirve desde el login (`denied` sin resolver) y desde el registro (`denied` ya resuelto con `access_denied`).

```jsonc
{ "data": { "continuation": "/oidc/auth?client_id=brujula&redirect_uri=…&response_type=code&scope=openid+email+profile&state=…&nonce=…&code_challenge=…&code_challenge_method=S256&prompt=login" } }
```

- La `continuation` empieza siempre con el path del authorization endpoint del issuer (`/oidc/auth?`), no tiene `#` y se arma solo con los params guardados en la interacción (nada del body, `Referer`, `Origin` ni query), con `prompt=login` (reemplaza `login` o `create`). Se omite `id_token_hint`: es de la cuenta que se abandona. La app no se entera: su `state`, `nonce` y PKCE siguen pendientes y recibe un solo callback.
- Si la interacción nació con una sesión central, se cierra con `endCentralSession` (`reason: 'switch_account'`: Grants, tokens, Session y `sso_sessions`, y la cookie `__Host-nexo_session` se borra en esta respuesta); si no, no se cierra ni audita nada. Después se destruye la interacción vieja (un segundo POST o un GET dan 404). Una sesión distinta en la cookie no se cierra.
- Límite aceptado (D7): al cumplirse las 8 h absolutas la Session de la librería vence a la vez, la interacción nace sin sesión y `sessionExpired` es `false`.

## Recuperar la contraseña (AUT-29)

Suspender a la persona (y cualquier llamador de `revokeEverythingForUser`) invalida su link vivo: aunque se la reactive dentro de los 30 minutos, ese link responde `RECOVERY_TOKEN_INVALID` y la auditoría `auth.recovery.failed` lleva `reason: invalidated` (el motivo `suspended` queda para casos sin esa revocación).

Las tres rutas llevan Origin igual al del issuer (403 `ACCESS_DENIED` si no), body estricto (`additionalProperties: false`, sin coerción de tipos: un campo extra o un tipo incorrecto es `400 VALIDATION_FAILED`) y `Cache-Control: no-store`.

```jsonc
// 1) Pedir el link. email: string <= 320.
POST /v1/portal/password-recovery-requests   { "email": "ana@ejemplo.test" }
202 { "data": { "expiresInS": 1800 } }        // SIEMPRE el mismo cuerpo: exista o no la cuenta, esté o no frenado el email
400 VALIDATION_FAILED  details: [{ "field": "email", "code": "EMAIL_INVALID" }]   // solo la forma del email
429 RATE_LIMITED (Retry-After)                 // solo el freno por IP

// 2) ¿El link sirve? (no lo consume). token: ^[A-Za-z0-9_-]{43}$
POST /v1/portal/password-recoveries/check    { "token": "…" }
200 { "data": { "valid": true } }
400 RECOVERY_TOKEN_INVALID                     // inexistente, vencido, usado, reemplazado o persona suspendida
429 RATE_LIMITED

// 3) Cambiar la contraseña. newPassword: string <= 1024 (la política la valida el servicio).
POST /v1/portal/password-recoveries          { "token": "…", "newPassword": "…" }
204                                            // sin cuerpo
400 RECOVERY_TOKEN_INVALID                     // mismo cuerpo que en (2)
400 VALIDATION_FAILED details: [{ "field": "newPassword", "code": "PASSWORD_TOO_SHORT" | "PASSWORD_TOO_LONG" | "PASSWORD_EQUALS_EMAIL" }]
429 RATE_LIMITED                               // freno por IP o cola de hashes llena
```

- **Orden del pedido:** Origin, schema, freno `recovery_ip` (se consume siempre, exista o no la cuenta), forma del email (400), freno `recovery_email` (si rechaza: 202 sin token ni mail, y el token válido anterior sigue valiendo), búsqueda: solo una persona `active` con credencial `password` activa recibe token y mail. Toda 202 sale no antes de 300 ms desde que empezó el handler (anti-enumeración por tiempo). El mail sale después de responder y sin esperarlo; si falla, queda el log `recovery.mail_failed` y se borra la fila `recovery_email` de esa clave para que un re-pedido inmediato vuelva a mandar.
- **Vocabulario del token:** *vivo* = sin consumir ni invalidar (un solo vivo por persona, índice único parcial); *válido* = vivo, no vencido y la persona `active`. Un pedido nuevo invalida el vivo anterior, también si ya había vencido.
- **Link del mail:** `<origen de OIDC_ISSUER>/recuperar/nueva#t=<token>`. El token va en el fragmento (el navegador no lo manda al servidor: no queda en logs ni en `Referer`); el origen sale de `OIDC_ISSUER`, nunca de `Host` ni `X-Forwarded-Host`. Se guarda solo el SHA-256 del token (32 bytes de `randomBytes`, 43 caracteres base64url, TTL 1800 s).
- **Completar:** freno `recovery_verify_ip`, token válido, política de contraseña (15 a 128 caracteres y distinta de sus emails), hash fuera de la transacción y una transacción que toma primero `FOR UPDATE` del user y después el token, lo revalida, cambia el hash, consume el token, suma `security_version`, revoca `sso_sessions` y borra Session, Grants, codes, tokens e Interactions (`revokeEverythingForUser`), reemplaza los desafíos de registro vivos de sus emails y audita `auth.recovery.completed`. `user_emails.verified_at` no se toca. No queda sesión iniciada. Después sale el mail de confirmación (sin esperarlo).
- **Auditoría:** `auth.recovery.requested` (`emailHash`, `reason`: `sent`, `unknown_email`, `suspended`, `no_credential`, `throttled`), `auth.recovery.completed` y `auth.recovery.failed` (solo si el token existe pero no sirve: `expired`, `consumed`, `invalidated`, `suspended`). Un token inexistente no se audita: deja el log `recovery.token_unknown`. Frenos: `RECOVERY_IP_LIMIT` (3) y `RECOVERY_EMAIL_LIMIT` (1) por `RECOVERY_WINDOW_S` (3600; el `Retry-After` del pedido puede pasar de 900 s y el Portal lo topa), `RECOVERY_VERIFY_IP_LIMIT` (30) por `RECOVERY_VERIFY_WINDOW_S` (900) para check y cambio.
- **Mails** (texto plano): `Recuperá tu contraseña de NEXO` (con el link, vence en 30 minutos, un solo uso) y `Tu contraseña de NEXO cambió` (avisa que se cerraron las sesiones abiertas).

## Origen, cookies, logout y CSRF

Propuesta de demo: `identity.example.test` es el origen público compartido de Portal y Auth; reverse proxy sirve las páginas Astro SSR del Portal y reenvía `/oidc/*` y `/v1/*` a Auth. Auth es dueño del cookie SSO host-only (sin `Domain` compartido), de su emisión y validación; Portal no maneja tokens, no crea sesión de negocio ni borra cookies de otros hosts. Las aplicaciones demo viven en orígenes separados: cada BFF guarda tokens server-side y usa su propia cookie host-only. Auth emite el resultado OIDC para el BFF; no comparte cookie entre dominios.

Mutaciones desde browser usan CSRF y validación Origin según perfil. Logout local pertenece a la aplicación/BFF y termina solo su cookie/sesión. Logout central revoca sesión/grants/refresh en Auth e impide canje/refresh; no puede borrar cookies host-only de otros BFFs. Ninguno retira criptográficamente access token ya emitido, que vence por `exp`.

### Modo expuesto (AUT-13, AUTH-013)

Los consumidores (BFF y apps) usan siempre la URL pública del issuer, también para el canje del code y el refresh; nunca llaman al contenedor de Auth. En
modo `proxied` (`HOST` no loopback o `NODE_ENV=production`) y fuera de `/livez` y `/readyz`, toda ruta (también `/oidc/*`) puede responder, con envelope
y `Cache-Control: no-store`, sin incluir nunca el valor de un encabezado recibido:

| Status | `error.type` / `code` | Cuándo |
|---|---|---|
| 403 | `authorization_error` / `UNTRUSTED_PEER` | el peer del socket no está en `TRUSTED_PROXIES` |
| 400 | `validation_error` / `INSECURE_TRANSPORT` | `X-Forwarded-Proto` ausente o distinto de exactamente `https` |
| 421 | `validation_error` / `MISDIRECTED_REQUEST` | el host efectivo (`X-Forwarded-Host`, o `Host` si no viene) no es el host del issuer, o trae varios valores, o el request-target no está en forma de origen (`GET http://otro/...`) |

## Errores y estados por operación

| Resultado | Status |
|---|---|
| Create Tenant/Application/client | 201 |
| Suspend/reactivate Tenant/Application/User | 200 |
| Invitation create/resend, recovery request postcommit | 202 genérico con delivery pending/failed sin bearer |
| Accept invite, portal interaction/session, membership/access mutation | 200; delete/revoke mantiene 204 |
| Recovery complete, logout, delete/revoke | 204 |
| Session status | 200 autenticada, 401 sin sesión |
| Invalid credentials / no autorizado / scoped resource | 401 / 403 o 404 según si revelar el recurso es seguro |
| Invalid/expired/replayed invitation/recovery token | 400 genérico tras token presentation; 409 cuando identidad/contexto autenticado está establecido |
| Throttled | 429 + `Retry-After` (segundos enteros >= 1), sin revelar email |

Cuerpo exacto del 429 (AUT-8; igual para IP, email, cuenta existente o no, cola de hashes llena y freno grueso por IP; con `Cache-Control: no-store`):
`{"error":{"type":"rate_limit","code":"RATE_LIMITED","message":"Too many attempts","requestId":"req_..."}}`. `Retry-After`: login por email
hasta `W/L` (180 s por defecto), por IP hasta 30 s, cola de hashes 5 s, freno grueso hasta 60 s. El 429 no se audita.

Ejemplos de códigos estables propios: `INVALID_REQUEST`, `INVALID_CREDENTIALS`, `INVITATION_INVALID`, `INVITATION_CONTEXT_CHANGED`, `TOKEN_EXPIRED`, `ACCESS_DENIED`, `RATE_LIMITED`, `CONFLICT`. No exponer si email existe antes de presentar secreto válido; tenant admin puede ver solo recursos scoped permitidos.

### Registro abierto (AUT-15)

Los tres POST requieren `Origin` igual al del issuer, envían `Cache-Control: no-store` y validan que
`interactionId` coincida con la interacción de la cookie `_interaction`. Aceptan JSON con topes brutos de
320 para `email`, 16 para `code`, 400 para `name` y 1024 para `password`. El servicio normaliza el email,
requiere una dirección individual y exige un código de seis dígitos sin transformar. El nombre se recorta y mide
de 1 a 80 code points. La contraseña se conserva tal como se envió, mide de 15 a 128 code points y difiere del email
al compararlos normalizados.

| Ruta | HTTP | Código y situación |
|---|---:|---|
| Las tres | 403 | `ACCESS_DENIED` si falta el Origin o difiere |
| Las tres | 404 | `NOT_FOUND` si la interacción es inválida o venció |
| Las tres | 403 | `SIGNUP_CLOSED` si la app tiene el registro cerrado o quedó suspendido su contexto |
| Las tres | 429 | `RATE_LIMITED` con `Retry-After`. En `/signups` incluye el reenvío al mismo email antes de 60 s. Cambiar el email reemplaza el desafío sin esa espera. En `/complete` incluye cola de hashes llena, con espera de 5 s. |
| `/signups` | 400 | `VALIDATION_FAILED` con `details: [{field:"email",code:"EMAIL_INVALID"}]` para email inválido |
| `/verify` | 400 | `VALIDATION_FAILED` con detalle de `code` si su formato es inválido |
| `/verify` | 400 | `CODE_INVALID` con `details: [{field:"code",code:"CODE_INVALID",attemptsLeft}]` (de 4 a 1) |
| `/verify` | 400 | `CODE_EXPIRED` si el desafío se agotó, venció, se verificó, fue reemplazado o dejó de estar disponible |
| `/verify` | 403 | `ACCOUNT_UNAVAILABLE` si el usuario está suspendido y el código es correcto |
| `/complete` | 400 | `VALIDATION_FAILED` con todos los campos inválidos. Códigos `NAME_REQUIRED`, `NAME_TOO_LONG`, `PASSWORD_TOO_SHORT`, `PASSWORD_TOO_LONG`, `PASSWORD_EQUALS_EMAIL`. |
| `/complete` | 400 | `CODE_EXPIRED` si el desafío verificado ya se consumió, se reemplazó o pasaron más de 900 s desde la verificación |
| `/complete` | 409 | `ACCOUNT_EXISTS` si el email se registró entre `/verify` y `/complete` |

En `/verify`, `account.access` es `granted` o `denied`. Con acceso concedido, `addedApp` trae el nombre
de la app si se vinculó en ese paso, y `otherApps` contiene hasta diez apps activas ordenadas por nombre y excluye la actual.
Sin acceso, la continuación devuelve `access_denied` a la app, `addedApp` es `null` y `otherApps` es `[]`.
El ID token incluye `name` con el nombre del perfil cuando el client pide `profile`.
