# AUT-24 · Conectar una app desde la consola: alta con tope, email verificado y secreto que se ve una vez

<!-- Issue de la épica "Consola de NEXO" (código PROVISORIO). Fecha: 2026-12-09. Rama: feat/AUT-24-alta-app, sacada de `dev`
DESPUÉS de que AUT-23 esté mergeada. Decisión: ADR AUTH-012 d1 a d5, d7 a d10, d19, d20.
Orquestado por Opus; crítico Fable; implementa Sonnet; revisa Opus. -->

**Sprint:** a definir (épica Consola) · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`docs/adr/AUTH-012-self-service-app-console.md`, `docs/issues/AUT-22.md`, `docs/issues/AUT-23.md`, `docs/issues/AUT-5.md`
(T8: secreto y hash) y `docs/issues/AUT-8.md` (GCRA). Estándares: `~/.claude/standards/backend-architecture-standards.md`,
`database-architecture-standards.md`.
**Trazabilidad:** AUTH-012 · reemplaza en parte FR-01 (`docs/specs/active/AUTH-MVP-001-identity-access.md:13`) · diseño G y H
(`_consola-canvas/project/G-Agregar-app.dc.html`, `H-Credenciales.dc.html`, `I-Guia-conexion.dc.html` y sus `Tab-*`/`Desk-*`).
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** AUT-22 → AUT-23 → AUT-28 → **AUT-24** → (AUT-25 ∥ AUT-26). **Bloquea a** AUT-25, AUT-26 y AUP-19. **Bloqueado
también por AUT-28, que se mergea antes que esta** (decisión de Juan del 2026-12-09, AUTH-012 d21: sin AUT-28, cualquier
app nueva abierta recibiría altas silenciosas por SSO apenas exista).

---

## 🎯 Objetivo

Que una persona con email verificado pueda conectar hasta 3 apps propias: elige nombre, dirección de la app, vuelta
después de entrar, vuelta después de salir (opcional) y si acepta personas nuevas, y recibe su `client_id` y su secreto,
que se le muestra una sola vez. Y que pueda volver a ver los datos (menos el secreto) de cada app suya.

**Qué hay hoy (verificado):** el único alta es el seed (`src/cli/seed-dev.ts:53-135`), que ya hace los INSERT que esta
ruta necesita (tenant, application, client con `clientSecret.hash`, URIs) y es la referencia de orden. `clientSecret`
genera 32 bytes base64url y hashea con SHA-256 (`src/oauth/client-secret.ts:5-8`). La constraint exige hash de 32 B para un
confidencial (`migrations/1795798773002_oauth-clients.sql:17-20`). `linkApplication` suma Membership y acceso
(`src/access/link-application.ts:3-20`).

## 📜 Contrato

Comunes: `Cache-Control: no-store`, envelope de errores. **Orden de errores** (el primero que aplica gana): 403 `ACCESS_DENIED` por Origin (`requirePortalOrigin`, primer `onRequest`, solo mutaciones) → 401 `UNAUTHENTICATED` / 403 `ACCESS_DENIED` sin acceso a la consola (`requireAccount`, segundo `onRequest`, AUT-23 D4) → 429 `RATE_LIMITED` (`account_write`, tercer `onRequest`, solo mutaciones, ver D7) → 400 de schema (Fastify) → 404 `NOT_FOUND` → 409. En el POST, después del 400 de schema vienen el 400 `VALIDATION_FAILED`, el 403 `EMAIL_NOT_VERIFIED` y el 409 (detalle abajo); el GET no tiene Origin ni freno.

**`POST /v1/portal/account/apps`** (Origin del issuer → si no, 403 `ACCESS_DENIED`)

```jsonc
// body (additionalProperties: false; strings con maxLength holgado: 200 el nombre, 4096 las URLs)
{ "name": "Brújula", "homeUrl": "https://brujula.example.com", "redirectUri": "https://brujula.example.com/api/v1/auth/nexo/callback",
  "postLogoutRedirectUri": null /* o "" o una URL */, "acceptsNewPeople": true }
// 201
{ "data": { "app": AppDetail, "clientSecret": "base64url de 43 caracteres" } }
```

Errores, en este orden: 403 `ACCESS_DENIED` (Origin, primer `onRequest`) → 401 / 403 `ACCESS_DENIED` sin acceso a la
consola (`requireAccount`, segundo `onRequest`, AUT-23 D4) → 429 `RATE_LIMITED` (D7, tercer `onRequest`) → 400 de
Fastify por schema (campo extra, tipo incorrecto) → 400 `VALIDATION_FAILED` con `details` → 403 `{ type: "authorization_error", code: "EMAIL_NOT_VERIFIED" }` → 409 `{ type: "conflict", code:
"APP_LIMIT_REACHED" }`.

`details`: `[{ "field": "name" | "homeUrl" | "redirectUri" | "postLogoutRedirectUri", "code": "REQUIRED" | "TOO_LONG" |
"INVALID" | "INVALID_URL" | "HTTPS_REQUIRED" }]`, uno por campo con problema, en el orden de los campos.

**`GET /v1/portal/account/apps/:clientId`** → 200 `{ "data": { "app": AppDetail } }`; 404 `NOT_FOUND` si no existe **o
no es de la persona** (mismo cuerpo: no se revela que existe).

```jsonc
// AppDetail
{ "clientId": "brujula-k3x9qa", "name": "Brújula", "status": "active" /* | "paused" | "suspended" */,
  "acceptsNewPeople": true, "homeUrl": "https://brujula.example.com/" /* string | null: revalidada con parseHomeUrl;
                                                                        null si falta o es inválida (Brújula del seed
                                                                        puede no tenerla, seed-config.ts:111-115) */,
  "redirectUri": "https://brujula.example.com/api/v1/auth/nexo/callback", // siempre una: las apps de la consola nacen
                                                                          // con una y AUT-27 solo asigna dueño a clients con una
  "postLogoutRedirectUri": "https://brujula.example.com/",
  "issuer": "https://auth.localhost/oidc",          // config.oidc.issuer, para la guía (pantalla I)
  "people": { "total": 4, "blocked": 1 } }          // accesos de la app, incluido el dueño
```

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Validación pura** en `src/account/validation.ts`: `validateAppInput(body)` → `{ ok: true, value }` o `{ ok: false, details }`. Nombre: `trim`, 1 a 60 code points, sin controles C0/DEL ni saltos (`REQUIRED`, `TOO_LONG`, `INVALID`). URLs (`parseConsoleUrl`): `REQUIRED` si vacía (salvo la de salir); `INVALID_URL` si no parsea, tiene `#`, credenciales, espacios/controles, no es `http(s)` o supera 2048 normalizada; `HTTPS_REQUIRED` si es `http:` con host distinto de `localhost`. Devuelve `url.href` normalizado. `postLogoutRedirectUri` `null` o `""` → la `homeUrl` normalizada. | AUTH-012 d7. Pura: se prueba con unit y la reusa AUT-25. |
| D2 | **`client_id`** en `src/account/client-id.ts`: slug = NFKD, sin diacríticos, minúsculas, `[^a-z0-9]+` → `-`, sin `-` en los bordes, ≤ 24 (vacío → `app`), + `-` + 6 caracteres de `[a-z0-9]` con `crypto.randomInt`. Si el INSERT del client da `23505` sobre `oauth_clients_client_id_key`, se reintenta con otro sufijo hasta 3 veces (en un `SAVEPOINT`); después, 500. | AUTH-012 d8. |
| D3 | **`createOwnedApp(db, { userId, input, now, requestId, ip })`** en `src/account/apps.ts`, **una transacción**: `SELECT status FROM users WHERE id = $1 FOR UPDATE`; email primario verificado (si no, `EMAIL_NOT_VERIFIED`); `count(*) FROM applications WHERE owner_user_id = $1` ≥ 3 → `APP_LIMIT_REACHED`; INSERT tenant (`name` = nombre), application (`slug` = client_id, `name`, `home_url`, `self_signup` = `acceptsNewPeople`, `owner_user_id`), client confidencial con `clientSecret.hash(secret)`, redirect URI, post-logout URI; `linkApplication(client, userId, app)` para el dueño; auditoría `app.created` `{ clientId, via: 'console' }` con `tenant_id` de la app. Devuelve `{ app, secret }`. | AUTH-012 d2 a d5, d9, d10. El lock del user serializa el tope (orden de `data-model-mvp.md:76`). |
| D4 | El secreto sale **solo** en el body del 201. No se loguea (Fastify no loguea bodies; el objeto de dominio no se pasa a ningún log) ni va a la auditoría. | AUTH-012 d10. |
| D5 | **`getOwnedApp(db, userId, clientId)`** en `src/account/apps.ts`: busca por `client_id` **y** `owner_user_id`; si no, `undefined` → 404. `redirectUri` es la única fila de `oauth_redirect_uris` del client; `postLogoutRedirectUri` la primera de las post-logout (por orden) o `null`. `homeUrl` por `parseHomeUrl`. | Un 404 igual para "no existe" y "no es tuya". |
| D6 | **Rutas** en `src/account/routes.ts`. Parámetro `:clientId` con schema `^[a-z0-9-]{3,64}$` (otro formato → 400 de Fastify, nunca 500). | — |
| D7 | **Frenos:** en el POST, como **tercer `onRequest`** (después de `requirePortalOrigin` y `requireAccount`, antes de la validación por schema de Fastify), `consume(db, 'account_write', sha256('user:' + userId), ACCOUNT_WRITE_LIMIT, ACCOUNT_WRITE_WINDOW_S)` y después `consume(db, 'app_create', sha256('user:' + userId), APP_CREATE_LIMIT, APP_CREATE_WINDOW_S)`. Config opcional con defaults 60 / 900 s y 10 / 86400 s (validada en `loadConfig`, comentada en `.env.example`). Rechazo → `sendRateLimited`. | AUTH-012 d20. El freno de alta se gasta aunque después falle la validación: no se puede sondear gratis. |
| D8 | **Un client nuevo funciona de punta a punta** sin pasos extra: el `ClientStore` lo encuentra por la base (`grant_types` con `refresh_token`), y el `defaultResource` sale de `applicationIdOf` (`src/oidc/index.ts:102-108`, `:318-323`). | Lo prueba AC4. |
| D9 | Docs: `docs/api/mvp-contracts.md` (sección Consola: las dos rutas y AppDetail; nota en la fila `POST /v1/platform/tenants/{tenantId}/applications` de que el autoservicio va por la consola y la API de operador sigue en S3), `docs/data-model-mvp.md` (un tenant por app de la consola, dueño con acceso). | — |

## 🚫 Fuera de alcance

- Editar, renovar el secreto, pausar, borrar (AUT-25); personas (AUT-26). Editar el nombre.
- Más de una `redirect_uri`, clients públicos, logo o descripción de la app.
- Verificar un email no verificado (no hay flujo; hoy toda cuenta nace verificada, ver Riesgos).

## 🧱 Límites duros

- El secreto nunca en logs, auditoría, URL ni respuesta que no sea el 201 del alta.
- Todo el alta es una transacción: o queda la app completa (con el acceso del dueño y la auditoría), o nada.
- Sin dependencias nuevas.

## 🪜 Pasos (tests primero)

1. **Unit en rojo:** `test/unit/account-validation.test.ts` (D1), `test/unit/client-id.test.ts` (D2).
2. **DB en rojo:** `test/db/account-create-app.test.ts` (AC1 a AC7).
3. D1 a D8. Docs (D9), `docs/CHANGELOG.md`, `CLAUDE.md`.
4. `pnpm typecheck`, `pnpm lint`, `pnpm test`.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Validación (unit).** Aceptan: `https://a.example.com/cb`, `http://localhost:5173/api/cb`, con query propia. Rechazan: `http://a.example.com/cb` (`HTTPS_REQUIRED`), `http://127.0.0.1/cb` (`HTTPS_REQUIRED`), `https://a.example.com/#x`, `https://u:p@a.example.com/`, `javascript:alert(1)`, `https://a .com`, una de 2049 (`INVALID_URL`); nombre vacío o de espacios (`REQUIRED`), de 61 (`TOO_LONG`), con `\n` (`INVALID`). `postLogoutRedirectUri: ""` → la `homeUrl`. El slug de `"Brújula Ñandú!!"` es `brujula-nandu`; de `"!!!"`, `app`. | Aceptar `http://` fuera de localhost; aceptar el `#` (se pierde en `new URL`). |
| AC2 | **Alta feliz.** Persona verificada con 0 apps: 201 con `clientSecret` de 43 caracteres y `app.clientId` que matchea `^brujula-[a-z0-9]{6}$`; en la base: tenant nuevo, app con `owner_user_id`, `self_signup` según el body, client con `secret_hash = sha256(clientSecret)`, una redirect URI y una post-logout, Membership y acceso **activos del dueño**, y un `app.created` sin el secreto en `metadata`. `GET /v1/portal/account` la lista en `ownedApps`. | No crear el acceso del dueño (no puede probar su app). |
| AC3 | **Tope.** Con 3 apps (una `paused`, una `suspended`) → 409 `APP_LIMIT_REACHED` y ninguna fila nueva. **Carrera:** con 2 apps, dos POST simultáneos → uno 201 y otro 409; quedan 3. | Contar sin `FOR UPDATE` del user (la carrera deja 4). |
| AC4 | **El client sirve.** Con la app creada (abierta): `/oidc/auth` con su `client_id`, la `redirect_uri` registrada, PKCE y login del dueño → callback con `code`; `POST /oidc/token` con `client_secret_basic` y el secreto del 201 → 200 con `id_token`, `access_token` (audiencia `urn:nexo:app:<id>`) y `refresh_token`; con otro secreto → `invalid_client`. Con una `redirect_uri` distinta → error de la librería sin redirigir. | Client sin `refresh_token` en `grant_types`. |
| AC5 | **Email no verificado** (`verified_at = NULL`): 403 `EMAIL_NOT_VERIFIED`, sin filas. **Validación:** body con nombre vacío y vuelta `http://x.example.com/cb` → 400 con `details` `[{field:"name",code:"REQUIRED"},{field:"redirectUri",code:"HTTPS_REQUIRED"}]`, sin filas. Campo extra → 400 `VALIDATION_FAILED`. Sin Origin → 403 antes de todo (sin consumir frenos). | Validar después del tope (se filtra el conteo). |
| AC6 | **Frenos.** Con `APP_CREATE_LIMIT=2` en el test: el 3.º POST del día (aunque los anteriores fallaran por validación) → 429 con `Retry-After`. | Consumir el freno solo en altas exitosas. |
| AC7 | **Detalle.** `GET /v1/portal/account/apps/<suyo>` → AppDetail con `issuer` = `config.oidc.issuer`, `people: { total: 1, blocked: 0 }` y **sin** ningún campo de secreto. El de otra persona y uno inexistente → el mismo 404. `:clientId` con `../x` → 400. | Buscar solo por `client_id` (se ve la app de otro). |
| AC8 | La suite previa sigue en verde. | — |

## ⚠️ Riesgos

- **Phishing por nombre:** una persona puede llamar a su app "Brújula". Mitigación del MVP: tope, frenos, auditoría y
  `pnpm app:suspend` (AUT-27). Antes de AUT-13, revisar (AUTH-012, Consecuencias).
- **Email no verificado sin salida:** hoy no hay cuentas sin verificar, pero si aparecen (invitaciones, S3), no tienen cómo
  verificar desde la consola. La pantalla muestra un aviso (AUP-18).

## ❓ Decisiones para Juan

- Ninguna. La del SSO silencioso la resolvió Juan el 2026-12-09 (opción B, AUT-28).

## 📈 Progreso

- 2026-12-09: issue armado por el orquestador (Opus) sobre AUTH-012.
- 2026-12-09 (implementador): tests primero y D1 a D9 hechos. Sin migración (los scopes `account_write`/`app_create` y la acción `app.created` ya existían de AUT-22). Un test por AC, con la mutación que lo hizo fallar:
  - AC1 (`test/unit/account-validation.test.ts`, `client-id.test.ts`): aceptar `http://` fuera de localhost (`if (false)` en `parseConsoleUrl`) -> fallan 3 tests; no rechazar el `#` -> falla el de `INVALID_URL`.
  - AC2 (`test/db/account-create-app.test.ts`): sacar `linkApplication` -> fallan AC2, AC4 y AC7; meter el secreto en la `metadata` de `app.created` -> falla AC2.
  - AC3: sacar el `FOR UPDATE` del user -> falla la carrera (quedan 4).
  - AC4: client sin `refresh_token` en `grant_types` (`src/oidc/adapter.ts`) -> falla AC4.
  - AC5: sacar el chequeo de email verificado -> falla; sacar `requirePortalOrigin` -> fallan "sin Origin" y el orden completo; saltear la validación -> falla el de detalles (y AC6); pasar el freno de `onRequest` a `preHandler` -> falla el orden completo (el 400 le ganaba al 429).
  - AC6: consumir solo `account_write` (no `app_create`) -> fallan AC6 y el orden completo.
  - AC7: buscar solo por `client_id` -> falla el 404 de la app ajena.
  - Orden completo de AUT-23 (403 Origin -> 401 -> 403 acceso suspendido -> 429 `account_write` -> 400, con `[1]`, `"texto"` y JSON roto) probado en el POST real; además `AUT-24-D2` (colisión de `client_id`, reintento y 500 sin filas) y `AUT-24-D7` (config) en unit.
  - Verificación: typecheck y lint limpios; suite completa, ver el reporte de la entrega.
- 2026-12-09 (retrabajo tras CHANGES REQUIRED): (1) `strictValidatorCompiler` en las rutas de la consola; test `AUT-24-AC5` de tipos incorrectos (`acceptsNewPeople` `"true"`, `1`, `["true"]`; `name` `5`, `null`) y mutación que lo hizo fallar: volver al compiler por defecto en el POST (fallan ese test y el del campo extra, que ya no es rechazado por el schema). (2) Nombre rechaza `\p{Cc}` y `\p{Cf}` (test unit con U+202E, U+200B, U+0085). (3) `FOR NO KEY UPDATE` (la carrera de AC3 sigue pasando). (4) Client sin `redirect_uri` lanza error interno. (5) Desvíos alineados.

## 🔀 Desvíos respecto del issue

- **Validador estricto para la consola** (`src/account/strict-validator.ts`, `validatorCompiler` de cada ruta de `registerAccountRoutes`; lo heredan AUT-25 y AUT-26): el ajv por defecto de Fastify tiene `coerceTypes: 'array'` y `removeAdditional: true` (`"true"`, `1` o `["true"]` pasaban como `true`, `5` como `"5"`, `null` como `""`, y los extras se descartaban). Con `coerceTypes: false`, `removeAdditional: false` y `allErrors: false`, el schema del body lleva `additionalProperties: false` y un tipo incorrecto o un campo extra da 400 `VALIDATION_FAILED` sin `details` (AC5); `validateAppInput` repite el chequeo de extras. El schema no lleva `required`: un campo ausente es un `REQUIRED` con detalle, y `acceptsNewPeople` ausente vale `false`.
- **JSON roto** da 400 `BAD_REQUEST` (parser de Fastify, handler global existente), no `VALIDATION_FAILED`; ambos son 400 antes de la validación fina.
- **`sendError` suma el tipo `conflict`** (`src/portal/routes.ts`) para el 409 del contrato; el 404 usa el `not_found` que ya existía.
- **`getOwnedApp` devuelve el detalle sin `issuer`** (D5): la ruta lo suma desde la config; `createOwnedApp` lo reusa dentro de su transacción para devolver el `AppDetail`.
- **`people.blocked`** cuenta accesos de la app con el acceso o la Membership no `active`; el issue no lo define.
- **D2, reintentos:** 3 intentos en total; el 3.º fallido da 500.
- **Nombre:** también se rechazan `\p{Cc}` y `\p{Cf}` (C1 y formato invisible, como U+202E y U+200B); efecto lateral: el ZWJ (U+200D) de los emojis compuestos cae en `INVALID`.
- **Tope:** el lock del user es `FOR NO KEY UPDATE` (serializa igual y no bloquea los `FOR KEY SHARE` de las FK a `users`); un client sin `redirect_uri` lanza error interno en vez de devolver `''`.
- **Config**: `AuthConfig.account` (4 campos) y su aserción en el `toEqual` de `test/unit/config.test.ts` (AUT-1-AC2), que comparaba la config entera.
