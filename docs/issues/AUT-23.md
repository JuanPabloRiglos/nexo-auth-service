# AUT-23 · Entrar a "Tu cuenta NEXO": sesión de la consola, perfil y listas de apps

<!-- Issue de la épica "Consola de NEXO" (código PROVISORIO). Fecha: 2026-12-09. Rama: feat/AUT-23-sesion-consola, sacada de
`dev` DESPUÉS de que AUT-22 esté mergeada. Decisión: ADR AUTH-012 d6 (la decisión de arquitectura de la épica).
Orquestado por Opus; crítico Fable; implementa Sonnet; revisa Opus. -->

**Sprint:** a definir (épica Consola) · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`docs/adr/AUTH-012-self-service-app-console.md` (d6 completa), `docs/issues/AUT-20.md` (`readSession`, `endCentralSession`,
`requirePortalOrigin`), `docs/issues/AUT-21.md` (alta en apps abiertas) y `docs/issues/AUT-19.md` (sesión vencida).
Estándares: `~/.claude/standards/backend-architecture-standards.md`, `operability-standards.md` (config y CLI).
**Trazabilidad:** AUTH-012 d1, d6 · diseño D y K (`_consola-canvas/project/D-Clara-con-app.dc.html`,
`D-Clara-sin-app.dc.html`, `K-Tope-y-pausa.dc.html` y sus `Tab-*`/`Desk-*`) · `mvp-contracts.md:39` y `:75` (la fila
`GET /v1/portal/session` que se reemplaza) · `data-model-mvp.md:36` (consola como Application reservada).
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** AUT-22 → **AUT-23** → AUT-28 → AUT-24. **Bloquea a** AUT-28 (modifica `ensureAccountClient`), AUT-27
(rechaza `ACCOUNT_CLIENT_ID`, que nace acá), AUT-24 y AUP-18 (que se trabaja en paralelo contra el fixture y se mergea
después).

---

## 🎯 Objetivo

Que una persona pueda entrar a su cuenta NEXO (con las pantallas de login y registro que ya existen, o directo si ya
tiene la sesión abierta) y que la consola sepa quién es, qué apps administra y en cuáles entra. Y que pueda cerrar sesión
desde ahí.

**Qué hay hoy (verificado):**

- No hay forma de iniciar sesión fuera de una interacción OIDC de una app: el login solo resuelve interacciones
  (`finishLogin`, `src/oidc/index.ts:419-426`).
- AUT-20 ya lee la `Session` de la librería desde una ruta propia (`readSession`, `src/oidc/index.ts:390-393`) y la cierra
  con `endCentralSession` (`:461-480`). `reason` admite `'rp_logout' | 'switch_account'` (`:59`).
- `GET /v1/portal/session` figura en el contrato pero nunca se implementó (`docs/api/mvp-contracts.md:39`, `:75`;
  `grep "portal/session'" src/` no encuentra nada).
- `listOtherApps` (`src/signup/accounts.ts:11-24`) ya arma "apps donde entrás" para el registro (solo nombres, tope 10).

## 🗺️ El flujo

```mermaid
sequenceDiagram
  participant N as Navegador
  participant P as Portal /cuenta
  participant S as Auth /v1/portal/account
  participant O as Auth /oidc
  N->>P: /cuenta
  P->>S: GET /v1/portal/account (cookie central)
  S-->>P: 401 UNAUTHENTICATED
  P->>N: location.assign(/v1/portal/account/login)
  N->>S: GET /v1/portal/account/login
  S-->>N: 303 /oidc/auth?client_id=nexo-cuenta&…&code_challenge=…
  N->>O: /oidc/auth → /login/<uid> (o SSO directo)
  Note over N,O: login, registro con código u "otra cuenta": pantallas de hoy
  O-->>N: 303 <origen>/v1/portal/account/callback?code&state
  N->>S: GET callback (no canjea el code)
  S-->>N: 303 /cuenta?entrada=1
  N->>P: /cuenta?entrada=1 → GET /v1/portal/account → 200
```

## 📜 Contrato

Todas las respuestas llevan `Cache-Control: no-store` y el envelope de `mvp-contracts.md`. Errores comunes de las rutas
autenticadas: **`401 { error: { type: "authentication_error", code: "UNAUTHENTICATED" } }`** sin sesión central válida;
en las mutaciones, **`403 ACCESS_DENIED`** sin `Origin` del issuer (antes de leer el body y antes del 401); y **`403
ACCESS_DENIED`** con sesión válida pero el acceso a `nexo-cuenta` (o la Membership en el Tenant de sistema) no `active`
(D4). Orden en toda ruta de la consola: 403 Origin → 401 → 403 acceso → recién después la validación del body (400).

**`GET /v1/portal/account/login?crear=1`** (navegación del navegador; `crear` opcional, solo el valor `1`)
→ `303 Location: /oidc/auth?client_id=<ACCOUNT_CLIENT_ID>&response_type=code&scope=openid&redirect_uri=<origen>/v1/portal/account/callback&state=<aleatorio>&code_challenge=<S256>&code_challenge_method=S256[&prompt=create]`.
Otro valor de `crear` → se ignora (sin `prompt`). Nunca toma un destino del request.

**`GET /v1/portal/account/callback`** (cualquier query) → `303 Location: /cuenta?entrada=1`, `Referrer-Policy:
no-referrer`. No lee ni canjea el `code`, no escribe nada.

**`GET /v1/portal/account`**

```jsonc
{ "data": {
  "user": { "name": "Juan" /* string | null */, "email": "juan@example.com", "emailVerified": true },
  "ownedApps": [   // apps con owner_user_id = la persona, orden created_at, id
    { "clientId": "brujula-k3x9qa", "name": "Brújula", "status": "active" /* | "paused" | "suspended" */,
      "acceptsNewPeople": true, "homeUrl": "https://brujula.example.com/" /* revalidada con parseHomeUrl, o null */ }
  ],
  // usedApps[].homeUrl además es el texto debajo del nombre en "Apps donde entrás" (decisión de Juan del 2026-12-09, AUTH-012 d22)
  "usedApps": [    // apps donde entra: acceso, Membership, app, client y tenant `active`; sin la app reservada; orden name, id
    { "clientId": "brujula", "name": "Brújula", "homeUrl": "https://brujula.example.com/" /* o null */ }
  ],
  "limits": { "maxOwnedApps": 3 }
} }
```

**`POST /v1/portal/account/logout`** (Origin del issuer, body `{}`) → 200 `{ "data": { "redirectTo": "/sesion-cerrada" } }`.
Sin sesión → 401.

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Config `ACCOUNT_CLIENT_ID`** (opcional, default `nexo-cuenta`, regex `^[a-z0-9-]{3,64}$`) en `loadConfig`. `.env.example` con el comentario. | Un solo lugar; el error nombra el campo, nunca el valor. |
| D2 | **`ensureAccountClient(db, { clientId, issuerOrigin })`** en `src/account/account-client.ts`, idempotente, en una transacción: si el client existe, deja su `redirect_uri` en `<issuerOrigin>/v1/portal/account/callback` y su post-logout en `<issuerOrigin>/sesion-cerrada` (reemplaza las filas si cambiaron) y devuelve `updated` o `unchanged`; si no existe, crea Tenant "NEXO", Application (`slug` `cuenta`, `name` `Tu cuenta NEXO`, `self_signup = true`, `home_url = <issuerOrigin>/cuenta`, `owner_user_id = NULL`), client confidencial con `secret_hash = sha256(randomBytes(32))` **descartado** y las dos URIs; devuelve `created`. CLI `pnpm account:setup` (`src/cli/account-setup.ts`, `node --env-file=.env`), que imprime solo `account client <created\|updated\|unchanged>`; el seed la llama al final. | AUTH-012 d6. Nadie conoce el secreto: el code del callback no se puede canjear. |
| D3 | **Fachada `oidc.getCentralAccount(req, res): Promise<{ userId; sessionUid } \| undefined>`** en `src/oidc/index.ts` (con `readSession`; `undefined` si la Session no tiene `accountId` o `uid` string). | La librería sigue encerrada en `src/oidc/`. |
| D4 | **`requireAccount`** en `src/account/session.ts`: hook **`onRequest`** (no `preHandler`) que llama a D3 y a `isSsoSessionValid({ uid, userId, now, touch: true })`; si falla, 401 `UNAUTHENTICATED`. Después llama a `authorizeClient(db, userId, ACCOUNT_CLIENT_ID)`: si da acceso, deja `request.account = { userId, sessionUid }` (declaración de tipo de Fastify); si no, mira si existe alguna Membership de la persona en el Tenant de `nexo-cuenta` o algún ApplicationAccess suyo a esa app (en cualquier estado): si existe → `403 ACCESS_DENIED` (bloqueada en la consola); si no existe → 401 (nunca entró a la consola: el login le suma el acceso por SSO). El logout es la excepción: valida solo la sesión (D3 + `isSsoSessionValid`), sin `authorizeClient`, para que una persona bloqueada en la consola pueda cerrar su sesión. En las mutaciones va como **segundo `onRequest`**, después de `requirePortalOrigin(issuerOrigin)`: `onRequest: [requirePortalOrigin(issuerOrigin), requireAccount]`. Como Fastify valida el body por schema después de `onRequest` y antes de `preHandler`, así un pedido sin sesión da 401 y no 400. | AUTH-012 d6: usar la consola es actividad; misma vara que el refresh (idle, absoluta, `security_version`, user `active`). El chequeo de `authorizeClient` hace que bloquear a alguien en `nexo-cuenta` le cierre la consola, como en cualquier app (M3 de la crítica). |
| D5 | **Login de la consola:** `state` = 16 bytes aleatorios base64url; `code_verifier` = 32 bytes aleatorios **descartados** y `code_challenge` = base64url(SHA-256(verifier)). El `state` no se guarda ni se verifica (documentado en el código): el callback no tiene efectos y la sesión la deja la interacción en el mismo origen, no el callback. La ruta arma la URL con `URLSearchParams` y el path del issuer (`new URL(issuer).pathname + '/auth'`), como `restartAuthorization` (`src/oidc/index.ts:455`). | La librería exige PKCE (`pkce.required`, `src/oidc/index.ts:249`); el resto no aporta seguridad. |
| D6 | **Rutas** en `src/account/routes.ts` (`registerAccountRoutes(app, deps)`, registrada en `src/app.ts` junto a las del Portal). Consultas en `src/account/queries.ts`: `getProfile` (nombre, email primario, `verified_at IS NOT NULL`), `listOwnedApps`, `listUsedApps` (como `listOtherApps`, sin tope de 10, excluye `ACCOUNT_CLIENT_ID`, devuelve `clientId`, `name`, `home_url` crudo). `homeUrl` sale siempre por `parseHomeUrl`. | Módulo nuevo por feature (estándar de backend). |
| D7 | **Logout:** `endCentralSession(req, res, 'account_logout')`; el tipo de `reason` suma `'account_logout'` (el de auditoría ya lo sumó AUT-22). Si devuelve `false` → 401. | Reusa el cierre en una transacción de AUT-20 (`auth.logout` con `reason: 'account_logout'`). |
| D8 | `docs/api/mvp-contracts.md`: sección nueva "Consola (AUTH-012)" con estas 4 rutas; la fila `GET /v1/portal/session` (líneas 39 y 75) se marca reemplazada por `GET /v1/portal/account`. `README.md`: `pnpm account:setup` en el arranque local. `ops/local-proxy/README.md`: correr `account:setup` con el `OIDC_ISSUER` del proxy. | — |

## 🚫 Fuera de alcance

- Alta, administración y personas (AUT-24 a AUT-26). Pantallas (AUP-18). "Uso una app".
- Editar el perfil (nombre, email), cambiar la contraseña, recuperación (AUT-29).
- Reautenticación (`max_age`) para entrar a la consola.

## 🧱 Límites duros

- Ninguna ruta toma un destino del request (ni `redirect`, ni `return_to`, ni `Referer`).
- La CLI nunca imprime el secreto (ni existe para imprimir), el email ni la config.
- Sin dependencias nuevas. `src/account/` no importa `oidc-provider`.

## 🪜 Pasos (tests primero)

1. **Tests en rojo:** `test/db/account-session.test.ts` (AC1 a AC6 y AC9), `test/db/account-client.test.ts` (AC7),
   `test/unit/config.test.ts` (D1).
2. D1, D2 y la CLI; D3, D4, D5, D6, D7.
3. Docs (D8), `docs/CHANGELOG.md`, `CLAUDE.md` (estado).
4. `pnpm typecheck`, `pnpm lint`, `pnpm test`.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Entrar sin sesión.** `GET /v1/portal/account/login` → 303 a `/oidc/auth` con `client_id=nexo-cuenta`, `redirect_uri` exacta, `code_challenge_method=S256` y sin `prompt`; seguir el redirect → `/login/<uid>`; login con el usuario del seed → `continuation` → resume → 303 al callback con `code`; callback → `303 /cuenta?entrada=1`; `GET /v1/portal/account` con la cookie resultante → 200 con su email. Con `?crear=1` el `/oidc/auth` lleva `prompt=create` y termina en `/registro/<uid>`. | Callback que intenta canjear (falla) o redirige a un destino del query. |
| AC2 | **SSO.** Con sesión central abierta por login en Brújula, `GET /v1/portal/account/login` termina en el callback **sin** pasar por `/login` y la cuenta suma Membership y acceso a `nexo-cuenta` (AUT-21, `via: 'sso'`). | — |
| AC3 | **Sin sesión o vencida.** Sin cookie → 401 `UNAUTHENTICATED`. Con la fila de `sso_sessions` con `last_seen_at` de hace 31 min → 401. Con el user suspendido (`suspendUser`) → 401. Con sesión válida, un GET mueve `last_seen_at` a ahora. | `touch: false` (la consola no cuenta como actividad) o validar solo la `Session` de la librería. |
| AC4 | **Listas.** User dueño de 2 apps (una `paused`) y con acceso activo a Brújula (de la plataforma) y suspendido en otra: `ownedApps` trae las 2 con su `status` y `acceptsNewPeople`; `usedApps` trae Brújula (y las propias si tiene acceso activo y están `active`), **no** la suspendida, **no** `nexo-cuenta`, **no** una app en pausa. `homeUrl` inválida en la base (por ejemplo `http://evil.example.com`) sale `null`. `user.emailVerified` refleja `verified_at`. | Listar `nexo-cuenta` en `usedApps`; devolver `home_url` crudo. |
| AC5 | **Aislamiento.** Dos users: cada uno ve solo sus apps; no hay forma de pedir las de otro (no hay parámetro). | — |
| AC6 | **Logout.** `POST /v1/portal/account/logout` sin Origin → 403 (la sesión sigue); con Origin y sesión → 200 `redirectTo: "/sesion-cerrada"`, cookie de sesión borrada, `sso_sessions` revocada (`logout`), un `auth.logout` con `reason: 'account_logout'`, y un refresh vigente de Brújula de esa sesión → `invalid_grant`. Segundo POST → 401. | Logout que solo borra la cookie (el refresh sigue sirviendo). |
| AC7 | **`account:setup`.** Base sin el client → `created`, con tenant, app `self_signup`, `owner_user_id` NULL, client confidencial con hash de 32 B y las dos URIs; segunda corrida → `unchanged`; con otro `OIDC_ISSUER` → `updated` y las URIs nuevas reemplazan a las viejas. La salida no tiene el email ni secretos. `pnpm db:seed` deja el client creado. | CLI que no es idempotente (falla la segunda vez por unique). |
| AC8 | La suite previa sigue en verde. | — |
| AC9 | **Acceso a la consola.** Sesión válida y ApplicationAccess a `nexo-cuenta` con `status = 'suspended'` → `GET /v1/portal/account` da `403 ACCESS_DENIED`; `POST .../logout` con Origin sigue dando 200 y cierra la sesión. Con la Membership del Tenant "NEXO" suspendida → 403. Con sesión abierta en Brújula y **ningún** acceso a `nexo-cuenta` → 401 (y el login por SSO de AC2 lo resuelve). Una mutación de la consola (AUT-24 en adelante; acá, con una ruta de prueba registrada con los mismos hooks) con Origin, body inválido y sin cookie → 401, no 400. | `requireAccount` sin `authorizeClient` (la persona bloqueada en la consola la sigue usando); `requireAccount` como `preHandler` (400 antes de 401). |

## ⚠️ Riesgos

- **Pendiente futuro: la regla 401/403 de `requireAccount` (D4) supone que `nexo-cuenta` es la única Application del Tenant
  "NEXO".** Hoy "existe una Membership en ese Tenant" equivale a "ya entró a la consola". Si alguna vez se agrega otra
  Application a ese Tenant, una persona con Membership por esa otra app y sin acceso a `nexo-cuenta` recibiría 403 en vez
  de 401 y no podría entrar a la consola: hay que revisar la regla (mirar solo el ApplicationAccess a `nexo-cuenta`).

## 📎 Obligaciones para otras tarjetas

- **AUT-24 a AUT-26:** usan `requireAccount` y `requirePortalOrigin`; ninguna ruta suya acepta sesión por otro medio.
- **AUT-28:** modifica `ensureAccountClient` para que `nexo-cuenta` sea `first_party` (al crear y al actualizar), así el
  SSO a la consola sigue siendo silencioso.
- **Orquestador, al mergear:** correr `pnpm account:setup` en el stack de integración y anotarlo en el README del proxy.

## ❓ Decisiones para Juan

- Ninguna. La de arquitectura está tomada con argumentos en AUTH-012 d6.

## 📈 Progreso

- 2026-12-09: issue armado por el orquestador (Opus) sobre AUTH-012.
- 2026-12-09 (back-bd, sin commitear): tests primero y después D1 a D8. Archivos: `src/account/{account-client,session,queries,limits,routes}.ts`, `src/cli/account-setup.ts`, `getCentralAccount` y `'account_logout'` en `src/oidc/`, `ACCOUNT_CLIENT_ID` en `src/shared/config.ts`, ruta en `src/app.ts`, script `account:setup`, `.env.example`, docs (`mvp-contracts.md`, README, README del proxy, CHANGELOG, `CLAUDE.md`). Tests: `test/db/account-session.test.ts` (AC1 a AC6, AC9), `test/db/account-client.test.ts` (AC7), `test/unit/config.test.ts` (D1, y el `toEqual` de la config suma `accountClientId`). Sin migraciones: no se tocó ningún conteo de `migrate('down', N)`; ningún `toEqual` literal de contratos previos se rompió.
- Mutaciones (cada una hizo fallar el test del AC y se revirtió):
  - AC1: el callback redirige a `?redirect=` en vez de `/cuenta?entrada=1` -> falla `AC1: login sin sesión…`; `crear` acepta cualquier valor (`!== undefined`) -> falla `AC1: ?crear=1…`.
  - AC2 (el issue no trae mutación): el login siempre manda `prompt=login` (ya no es SSO silencioso) -> falla `AC2`.
  - AC3: `touch: false` -> falla `AC3: … mueve last_seen_at`; validar solo la `Session` de la librería (ignorar `isSsoSessionValid`) -> falla `AC3: sesión inactiva hace 31 min…`.
  - AC4: sacar la exclusión de `nexo-cuenta` de `usedApps` -> falla; `home_url` crudo -> falla; no exigir `aa.status = 'active'` -> falla.
  - AC5: `listOwnedApps` sin `owner_user_id = $1` -> falla; `listUsedApps` sin `m.user_id = $1` -> falla.
  - AC6: el logout solo borra la cookie (no llama a `endCentralSession`) -> falla; `reason: 'rp_logout'` en vez de `'account_logout'` -> falla.
  - AC7: `ensureAccountClient` que nunca toma la rama "existe" (no idempotente) -> fallan los 2 tests de idempotencia; no borrar las URIs viejas -> fallan los mismos 2; el seed sin `runAccountSetup` -> falla `AC7: pnpm db:seed…`.
  - AC9: sacar `authorizeClient` de `requireAccount` -> fallan 3 tests; `requireAccountSession` movido a `preHandler` -> falla `AC9: en una mutación… 401 (no 400)`; 403 siempre en vez de mirar la huella -> falla `AC9: …ningún acceso…-> 401`; el logout con `requireAccount` -> falla `AC9: acceso … suspendido -> 403 y el logout sigue andando`.
  - AC7 (revisión): sacar la guardia de `ensureAccountClient` (client de otra app) -> falla `AC7: un client existente de otra app no se modifica`.
  - D1: patrón de `ACCOUNT_CLIENT_ID` con `_` permitido -> falla `AUT-23-D1`.
- AC8: ver el resultado de `pnpm test` en el reporte de la entrega.

## 🔀 Desvíos respecto del issue

- **D2, el seed llama al setup en su entrada de proceso, no dentro de `runSeed`.** `startStack` (harness de ~25 archivos db) y `seed.test.ts` usan `runSeed` y asumen una sola Application/client/tenant (`SELECT … FROM oauth_clients` sin `WHERE`, conteos, `applications LIMIT 1`): meter `nexo-cuenta` ahí rompe decenas de tests ajenos. `pnpm db:seed` (`import.meta.main` de `seed-dev.ts`) sí corre `runAccountSetup` después de un seed exitoso y loguea `account client: created|updated|unchanged` por stderr. Cubierto por `AUT-23-AC7` con el proceso real.
- **AC9, la "ruta de prueba con los mismos hooks"** no se registró: Fastify no deja sumar rutas después de `listen` y el stack de test ya escucha. El orden 403 Origin -> 401 -> 400 se prueba contra `POST /v1/portal/account/logout` (que tiene los mismos `onRequest`) con cuerpos inválidos (`[1]`, `"texto"`, JSON roto; ojo: `{"x":1}` NO sirve, el ajv de Fastify tiene `removeAdditional` y lo descarta en vez de fallar). AUT-24 en adelante heredan la garantía por usar el mismo patrón.
- **`src/account/limits.ts`** (`MAX_OWNED_APPS = 3`) no figura en el issue: constante compartida para `limits.maxOwnedApps` y el tope que hará valer AUT-24.
- **`request.account`** se decora con `null` en `registerAccountRoutes` (`decorateRequest`) y el tipo es `AccountContext | null`; las rutas autenticadas lo usan con `!`.
- **`createRequireAccount`** es una fábrica que devuelve `requireAccount` y `requireAccountSession` (el logout valida solo la sesión, D4); el issue nombra solo `requireAccount`.
- **Falla intermitente de migraciones en la suite (causa y corrección).** Aparecía un test por corrida con `Not run migration …identity is preceding…` (`console-apps-schema`, `schema`, `post-logout-uris`). Causa: el reloj de la VM de Docker Desktop (WSL2) retrocede (`dmesg`: "Time jumped backwards", ~800 veces en el día) y `test/db/ephemeral.ts` llamaba al runner de node-pg-migrate sin `singleTransaction`: cada migración tomaba su propio `NOW()` en `run_on` y un salto atrás desordenaba `pgmigrations`; el `checkOrder` del runner lo detecta. Corrección: `singleTransaction: true` en el runner de `ephemeral.ts` (como el default de la CLI; un solo `NOW()` y desempate por `id`), sin `checkOrder: false`. Cambio aislado en ese archivo.
- **Obligación de AUT-24:** el orden 401 -> 403 -> 400 de `requireAccount` en mutaciones (hook `onRequest` como segundo, después de `requirePortalOrigin`) lo prueba acá solo el logout; AUT-24 tiene que cubrirlo con el primer test de mutación propio.
- **Revisión (CHANGES REQUIRED):** (1) `ensureAccountClient` lanza `AccountClientConflictError` si el `client_id` existente es de otra app (la reservada es `slug = 'cuenta'` y `owner_user_id IS NULL`), sin tocar nada; la CLI sale con 1 sin imprimir el valor. (2) `listOwnedApps` usa `LEFT JOIN LATERAL` y `clientId` puede ser `null`.