# AUT-7 · Sin acceso a la app, no se entra · señal explícita para el Portal y URL pública de la app

<!-- Issue detallado de la tarjeta de Brújula AUT-7. No es una spec del pipeline (va después del MVP). Fecha: 2026-12-03.
Rama: feat/AUT-7-sin-acceso, sacada de `dev` DESPUÉS de que AUT-14 y AUT-15 estén mergeadas en `dev`.
Orquestado por Opus; lo revisa el crítico (Fable) antes de implementar; lo implementa Sonnet; lo revisa Opus. -->

**Sprint:** S1 · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`, `docs/issues/AUT-6.md` (login OIDC,
`authorizeClient`, `denyInteraction`) y `docs/issues/AUT-8.md` (auditoría, timing, estilo de tests).
Estándares: `~/.claude/standards/backend-architecture-standards.md` y `database-architecture-standards.md`.
**Trazabilidad:** FR-05, FR-06 · AUTH AC 3 · AUTH-001, AUTH-007 · AUP-3 "Obligaciones para AUP-4, AUP-5" · AUP-4 y AUP-5
(consumen este contrato) · diseño vigente `nexo-auth-portal/docs/diseno/pantallas/plano-riel/` (README y
`sin-acceso-y-errores.html`).
**Commits:** el implementador no commitea. Cuando la revisión de Opus aprueba, el orquestador commitea en la rama y la
mergea a `dev`.

**🔀 Orden de merge (obligatorio, son dos repos y no hay merge atómico): AUT-7 → AUP-4 → AUP-5.** AUT-7 solo no rompe el
Portal actual: el login `granted` sigue trayendo `continuation` (`nexo-auth-portal/src/login/api.ts:76-78`) y un `denied`
cae en la alerta "servidor" hasta que entre AUP-4. Al revés sí se rompe: AUP-4 trata un 200 sin `access` como error.

---

## 🎯 Objetivo

La regla de negocio **ya existe** desde AUT-6: sin `ApplicationAccess` activo no hay `code` ni token (test `AUT-6-AC5` en
`test/db/oidc-login.test.ts:393`), y la policy vuelve a comprobar el acceso aunque haya sesión central (Check
`nexo_session` en `src/oidc/index.ts`; test M6 en `oidc-login.test.ts:410`). Lo que falta es que **el Portal pueda
mostrarlo**:

1. Hoy, con acceso denegado, `POST /v1/portal/sessions` responde **200 con una `continuation` igual a la de un login
   exitoso** (`src/portal/routes.ts:180-185`). El Portal no puede distinguirla, muestra "Listo" un instante y la app recibe
   `error=access_denied`. → El POST tiene que decir `access: "denied"` y **no** resolver la interacción.
2. "Volver a Brújula" del diseño lleva a la **portada pública de la app**, y esa URL no existe en ningún lado. Nunca se arma
   con datos del request (sería un open redirect). → `applications.home_url`, cargada por quien administra, expuesta en el
   GET de la interacción.

## 🗺️ El flujo

```mermaid
flowchart TD
  A[App: /oidc/auth] --> B{Check nexo_session}
  B -->|sin sesión, o sesión sin acceso a esta app| L[Portal /login/uid<br/>GET interacción: clientName + homeUrl]
  B -->|sesión con acceso| OK[code a la app]
  L --> P[POST /v1/portal/sessions]
  P -->|401 / 429 / 404| L
  P -->|200 access=granted + continuation| R[finishLogin → code a la app]
  P -->|200 access=denied, SIN continuation<br/>interacción sin result, sin sesión nueva| D[Portal: Sin acceso<br/>Volver a App → homeUrl]
```

## 📜 Contrato (lo consumen AUP-4 y AUP-5: no lo cambies sin anotarlo en Desvíos)

### `GET /v1/portal/interactions/:interactionId` (campo nuevo)

```jsonc
{ "data": { "interactionId": "abc", "clientName": "Brújula", "mode": "login", "signupAllowed": true,
            "homeUrl": "https://brujula.example.com/" } }   // string | null
```

- `homeUrl` = `applications.home_url` **pasada otra vez por `home-url.ts`** (D3): si no valida (una fila cargada a mano
  con `http://evil…` pasa el CHECK de la base), se devuelve `null`. `null` también si la columna es `NULL`.

### `POST /v1/portal/sessions` (cambia el 200)

```jsonc
// credenciales correctas y acceso a la app
{ "data": { "access": "granted", "continuation": "/oidc/auth/abc" } }
// credenciales correctas SIN acceso (membresía, access, app o tenant no activos, o sin access)
{ "data": { "access": "denied" } }
```

- Un user `suspended` sigue dando **401** (falla `authenticate`, `oidc-login.test.ts:352`): no llega a `denied`.
- Con `denied` **no se llama** a `denyInteraction` ni a `finishLogin`: el payload `Interaction` queda **sin `result`** y
  **no se crea sesión central nueva**. Si la persona se va, la interacción vence sola (1800 s).
- `401`, `429`, `404`, `400` y el envelope de error **no cambian**. El 200 `denied` llega **solo** después de una
  contraseña correcta (`routes.ts:160-173`): no enumera cuentas.

## 🧭 Decisiones técnicas (tomadas)

- **D1. `access: "denied"` sin resolver la interacción.** Alternativa descartada: llamar a `denyInteraction` y devolver
  igual la `continuation`. **Por qué:** con el Portal mostrando "Sin acceso", mandarle a la app un `error=access_denied` que
  la persona no pidió solo agrega una segunda pantalla de error (y el riesgo de que el callback de la app reinicie el login
  en bucle). Verificado por el crítico ejecutando el harness: un POST sin `interactionResult` no emite `Set-Cookie` ni
  toca la sesión. **El registro (AUT-15 D6) no cambia**: mantiene `denyInteraction` y su `continuation`.
- **D2. Auditoría igual que hoy**: `auth.login.succeeded` con `metadata.access: 'denied'` (ya existe). No hay action nueva.
- **D3. `applications.home_url`**: migración **nueva**, `text NULL`, con el constraint nombrado
  `applications_home_url_check`: `CHECK (home_url IS NULL OR (char_length(home_url) <= 2048 AND home_url ~ '^https?://[^[:space:]]+$'))`.
  La regla fina va en código (`src/access/home-url.ts`, función pura `parseHomeUrl(valor): string | null`): parsea con
  `new URL`; `https:` siempre; `http:` **solo** con host `localhost`, `127.0.0.1` o terminado en `.localhost`; sin
  usuario ni contraseña; **rechaza si el valor contiene `#`** (`new URL('https://x.com/#').hash` es `''`; igual que `checkRedirectUri` en `src/cli/seed-config.ts:48`); ≤ 2048; **devuelve `url.href` normalizado** (así `HTTPS://X.com` se guarda
  `https://x.com/` y no choca con la regex case-sensitive del CHECK). Se usa en el seed y en el GET.
- **D4. Seed:** `SEED_APP_HOME_URL` opcional. **Default:** el origen (`scheme://host:port/`) de la **primera**
  `SEED_CLIENT_REDIRECT_URIS` (hoy `http://localhost:5173/`). Vacío explícito (`SEED_APP_HOME_URL=`) → `NULL`. Se reconcilia
  con `UPDATE` si la app ya existía (como `SEED_APP_SELF_SIGNUP`). Error de config nombra el campo, nunca el valor.
- **D5. El GET lee `home_url` en la misma query** que ya arma `clientName` y `signupAllowed`
  (`findApplicationSignupInfo`): no hay segunda query.
- **D6. SSO a otra app sin acceso (criterio 2 de la tarjeta):** ya lo hace el Check `nexo_session`; no se cambia. **Aceptado
  para el MVP:** la persona con sesión ve el form de login sin explicación y recién al poner su contraseña ve "Sin acceso".
  Mostrar "Sin acceso" directo desde el GET queda fuera de alcance.

## 🚫 Fuera de alcance

- Pantallas (AUP-4, AUP-5). Pedir acceso desde Nexo. Admin de `home_url`.
- "Entrar con otra cuenta": el diseño vigente (Plano × Riel) lo deja fuera del MVP.
- Señalar "sin acceso" en el GET para la sesión SSO (D6). Cambiar el camino de registro (AUT-15).

## 🧱 Límites duros

- Nunca devolver `homeUrl` ni nada derivado del request (`redirect_uri`, `Referer`, `Origin`).
- `denied` nunca crea sesión ni grant, nunca emite code ni resuelve la interacción. Ningún dato de la cuenta en la
  respuesta (ni tenant ni apps).
- Migración nueva; no editar migraciones aplicadas. Sin dependencias nuevas.

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Unit en rojo:** `test/unit/home-url.test.ts` (acepta `https://brujula.example.com/`, `http://localhost:5173/`,
   `http://brujula.localhost/`; normaliza `HTTPS://X.com` → `https://x.com/`; rechaza `http://brujula.example.com/`,
   `javascript:alert(1)`, `https://u:p@x.com/`, `https://x.com/#a`, `https://x.com/#`, relativa, > 2048, con espacios o caracteres de control)
   y `test/unit/seed-config.test.ts` (default desde la redirect URI, vacío → null, inválida → error con el nombre del campo
   y sin el valor).
2. **Migración** `home_url` + test en `test/db/` del CHECK (inserta `javascript:x` → `23514` con
   `applications_home_url_check`) y del down.
3. **Seed** con `SEED_APP_HOME_URL` y reconciliación; test en `test/db/seed.test.ts`. Actualizar `.env.example`.
4. **GET** con `homeUrl` (D3 y D5) y **POST** con `access` (D1). Tests db (AC2 a AC4).
5. Actualizar `docs/api/mvp-contracts.md`, `docs/data-model-mvp.md`, `docs/CHANGELOG.md` y `CLAUDE.md` (estado del repo).
6. `pnpm typecheck`, `pnpm lint`, `pnpm test` en verde.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | `home-url.ts` y el seed aceptan, normalizan y rechazan lo del paso 1; el CHECK de la base rechaza `javascript:x` con `applications_home_url_check`. | Permitir `http:` con cualquier host; aceptar URLs con credenciales; no normalizar. |
| AC2 | **Denegado por contraseña.** User del seed sin access a la app (y, en casos separados, con access o membresía `suspended`; app y tenant se suspenden **después** de abrir la interacción y antes del POST, porque suspendidos antes la librería no abre interacción): `POST /sessions` con la contraseña correcta → 200 `{data:{access:"denied"}}` sin `continuation`. **Después, en este orden:** primero el payload `Interaction` de ese uid en `oidc_payloads` no tiene `result`; recién entonces `GET /oidc/auth/<uid>` responde 303 a `/login/<otro uid>` (nunca al `redirect_uri` con `error=access_denied`; ese GET destruye la interacción original, por eso va segundo); no hay fila nueva en `sso_sessions` ni grant para ese user; la auditoría tiene `access:'denied'`. Con contraseña incorrecta, el 401 idéntico de AUT-8. El 200 `granted` lleva `access` y `continuation` y termina en `code`. | Llamar a `denyInteraction` y solo ocultar la `continuation`; crear la sesión antes de autorizar. |
| AC3 | **SSO sin acceso.** User A con sesión central válida en la app X (con access) entra con `/oidc/auth` a la app Y sin access → redirect a `/login/<uid>` del Portal, nunca `code` (fija M6). Pone **su contraseña correcta** → 200 `denied`, y la fila de A en `sso_sessions` sigue sin revocar (no se cierra su sesión de X). | Que el Check devuelva `NO_NEED_TO_PROMPT` con sesión sin acceso; revocar la sesión de A en el `denied`. |
| AC4 | **GET** devuelve `homeUrl` con el valor de un `SEED_APP_HOME_URL` **distinto del origen de la redirect URI** (por ejemplo `https://brujula.example.com/`); `null` si la columna es `NULL`; `null` si la fila tiene `http://evil.example.com/` cargado a mano (pasa el CHECK, no pasa D3). El resto del cuerpo de AUT-14 no cambia. | Armar `homeUrl` desde `redirect_uris`; devolver la columna cruda. |
| AC5 | `AUT-6-AC5`, M6 y todos los tests existentes (login, registro, frenos) siguen en verde, con asserts de forma actualizados solo donde el 200 suma `access`. | — |

## 📎 Obligaciones para otras tarjetas

- **AUP-4:** pantalla "Sin acceso" con `access: "denied"` (login) y con `account.access: "denied"` (registro);
  "Volver a {App}" con `homeUrl` validada otra vez en el Portal. Se mergea **después** de AUT-7.
- **AUP-5:** "Ingreso no válido" con app conocida usa `homeUrl` del GET.
- **BRU-46 / BRU-25:** el callback de Brújula tiene que tolerar `error=access_denied` (sigue llegando por el registro) sin
  reiniciar el login solo.

## ❓ Decisiones para Juan

- Ninguna bloqueante. Tomadas por el orquestador (reversibles): sin "Entrar con otra cuenta" en el MVP (lo dice el diseño
  vigente) y aceptar que con sesión SSO sin acceso se vea el form antes de "Sin acceso" (D6). La URL pública de Brújula en
  producción se carga cuando exista (AUT-13).

## 📈 Progreso

- 2026-12-03: issue armado por el orquestador (Opus).
- 2026-12-03: crítica de Fable (CHANGES REQUIRED). Aplicado: orden de merge AUT-7 → AUP-4 → AUP-5, porqué de D1 corregido
  (`interactionResult` se puede pisar; el motivo es no mandar un error que nadie pidió), AC2 verifica que la interacción
  quede sin `result`, AC3 con contraseña correcta y sesión de A intacta, `href` normalizado y constraint nombrado, AC4 con
  URL distinta del origen y `homeUrl` revalidada en el GET, "user suspendido" sale del `denied` (da 401), sin "Entrar con
  otra cuenta". Pendiente de segunda vuelta e implementación.
- 2026-12-03: implementado por Sonnet (sin commits). Pasos 1 a 5 hechos con tests primero (unit y seed en rojo antes del código;
  el test de la migración se escribió con la migración, y su rojo se comprobó con la mutación de AC1). Mutaciones (aplicada,
  test en rojo, revertida):
  - AC1: permitir `http:` a cualquier host (4 tests rojos), aceptar credenciales (3), no normalizar y devolver el valor crudo (2),
    CHECK de la base sin la regex (`test/db/application-home-url.test.ts` rojo).
  - AC2: `denyInteraction` y ocultar la `continuation` (5 casos rojos), `finishLogin` antes de autorizar (5 rojos).
  - AC3: Check `nexo_session` con `NO_NEED_TO_PROMPT` sin acceso (rojo), revocar la sesión de A en el `denied` (rojo).
  - AC4: devolver la columna cruda (rojo en el caso `http://evil…`), armar `homeUrl` con el `Referer` (rojo).
  - AC5: asserts de forma actualizados en `oidc-login.test.ts` (`access` en el 200, `homeUrl` en el GET, y `AUT-6-AC5`
    ahora espera `denied` en vez de `error=access_denied`) y en `oidc-signup-prompt.test.ts` (`homeUrl` en el GET).
  - Docs: `mvp-contracts.md`, `data-model-mvp.md`, `CHANGELOG.md`, `CLAUDE.md` y `.env.example`.

## Desvíos respecto del issue

- **AC2, app o tenant suspendidos tras abrir la interacción:** reanudar `GET /oidc/auth/<uid>` da **400** (la librería rechaza
  el client inactivo), no el 303 a `/login/<otro uid>` del issue. El test exige en esos dos casos que la respuesta no vuelva a la
  `redirect_uri` ni contenga `access_denied`; el 303 a `/login/<otro>` se exige solo con access o membresía suspendidos y sin access.
- **AC2, "el payload `Interaction` de ese uid":** el adapter saca el `jti` del payload y la columna `uid` queda `NULL` para
  `Interaction`, así que el test la ubica por `payload->>'returnTo'`, que termina en el uid.
- **AC3:** la "app Y" es la misma app del seed con el access de A suspendido (no hay una segunda app sembrada); ejercita el mismo
  Check `nexo_session`.
