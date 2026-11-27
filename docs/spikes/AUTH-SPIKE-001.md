# AUTH-SPIKE-001 — Librería OIDC para Auth MVP

**Tarjeta:** AUT-2 · **Fecha:** 2026-11-27 · **Estado:** gate PASA (pendiente de aprobación de Juan)
**Prototipo:** `spikes/oidc/` (descartable, sin commitear). **Issue:** `docs/issues/AUT-2.md`.

## 1. Elección

**`oidc-provider` (panva) `9.15.1`**, montado en Fastify 5.12.8 con `@fastify/middie` 9.4.0, con **adapter propio de ~90 líneas** sobre `pg` 8.23.1 (tabla única JSONB `oidc_payloads`, decisión D2). Se usa además `jose` 6.2.18 (verificación del consumidor) y `openid-client` 6.9.1 (solo el BFF de prueba).

Motivo: es la única candidata evaluada y cubrió en pruebas reales contra PostgreSQL, sin mocks y sin tocar internals, Code + PKCE S256 estricto, redirect exacto, rotación + reuse detection, carrera de refresh concurrente, revocación, revalidación de estado en code/refresh, JWKS con rotación y montaje en Fastify. Las piezas que la librería deja a la aplicación (consume atómico, idle de sesión, estado del usuario, binding de la interacción) se resuelven con hooks públicos (§2).

**Better Auth descartada de entrada y sin prototipar** (decisión del issue): `@better-auth/oauth-provider` 1.7.28 es un plugin de `better-auth` y `@better-auth/core` (peerDependencies); el framework se adueña de users, sessions y credentials, lo que choca con el modelo propio (`data-model-mvp.md`, AUTH-007/008) y con FR-04 (Argon2id). No se evaluó en papel más allá de eso.

## 2. Resultado del gate

**El gate PASA.** Regla (issue §3): Q1–Q9 y Q11–Q13 en verde. Los 46 tests corren en verde (`pnpm test`), ninguno requirió parchear ni importar internals de la librería. Q10, Q14 y Q15 se documentan.

Hay tres cosas que la **aplicación** debe poner (no son rojos, pero sin ellas el gate no pasa): el `consume()` atómico del adapter (Q6) y la revalidación de estado y ApplicationAccess en `findAccount` y en la policy (Q8). Además, `clockTolerance: 0` (afecta a Q10, que no está en el gate, pero sin eso la sesión absoluta tiene 15 s de gracia). Están implementadas en el spike y dejan de ser opcionales en la implementación real.

### Matriz Q1–Q15

Leyenda: **S** soportado de fábrica · **C** soportado con config/hook (ver "Cómo") · **A** lo pone nuestro código · **D** documentado.

| Q | Resultado | Cómo / test que lo prueba (`test/...`) |
|---|---|---|
| Q1 | **C** verde | `features.resourceIndicators` con un RS (`getResourceServerInfo` → `accessTokenFormat: 'jwt'`, `audience`, `accessTokenTTL: 300`). `q1-q3`: "Q1 openid-client: code + PKCE S256 + client_secret…" (iss/aud/exp del ID token, `aud`=resource en el AT, `typ at+jwt`) y "Q1 un resource no permitido…" (`invalid_target`, vía `throw new errors.InvalidTarget()`). |
| Q2 | **C** verde | `pkce.required: () => true`. `q1-q3` Q2a (sin challenge y `plain` → `invalid_request` por redirect al callback), Q2b–Q2f (`invalid_grant`, `invalid_client` 401). Q2d: el replay revoca los tokens del primer canje. |
| Q3 | **C** verde | `allowOmittingSingleRegisteredRedirectUri: false`. `q1-q3` Q3: no registrado / query extra / trailing slash / otro puerto → 400 mostrado por el provider, sin `Location`, 0 filas `AuthorizationCode`. `redirect_uri` omitido en authorize → 400. `redirect_uri` distinto en token → `invalid_grant`. **N1 documentado (fuera de gate):** si el token omite `redirect_uri` bajo PKCE S256 se acepta (200): comportamiento OAuth 2.1 de `lib/actions/grants/authorization_code.js`. Test: "Q3 [documentado, fuera de gate]…". |
| Q4 | **C** verde | `rotateRefreshToken: true`. `q4-q8` Q4. |
| Q5 | **S** verde | Reuse → `invalid_grant` y el hijo también falla (la librería hace `destroy` + `revoke` por grant). `q4-q8` Q5. |
| Q6 | **A** verde | Barrera determinista en `adapter.find` (`afterFind` hook de test) asegura que ambas requests leen `consumed=false`; resultado **un 200 y un 400 `invalid_grant`** (N3: nunca `server_error`); el hijo del ganador falla en su siguiente refresh y el **Grant queda destruido** (N4). Requiere `consume()` atómico en el adapter (`UPDATE … WHERE consumed_at IS NULL RETURNING`) que al perder revoca la familia y tira `errors.InvalidGrant`. **Mutación comprobada:** con `consume()` no atómico el mismo test da `[200, 200]`, o sea dos descendientes. `q4-q8` Q6. |
| Q7 | **S** verde | (a) `POST /oidc/token/revocation` con el refresh (`features.revocation.enabled: true`) → refresh siguiente falla y el Grant se destruye (N4). (b) `revokeGrantFamily` (`Grant.adapter.destroy` + `revokeByGrantId` de AccessToken/RefreshToken/AuthorizationCode, APIs públicas) bloquea refresh y el code pendiente. (c) el AT JWT ya emitido sigue verificando hasta `exp` (los AT JWT no se guardan: no hay revocación inmediata, consistente con AUTH-009 §6). `q4-q8` Q7a–c. |
| Q8 | **C** verde | (a) Policy de interacción propia (`interactions.policy`, un `Check` en `login` que vuelve a pedir interacción si el usuario está suspendido o sin acceso al client, aun con sesión SSO) + el Portal responde `access_denied`: no se emite code. (b) y (c) `findAccount(ctx, sub, token)` con token presente se llama desde `validateAccount()` en code exchange y en cada refresh; devolver `undefined` da `invalid_grant`. En code exchange el code ya se consumió; en refresh la validación va **antes** del consume (ver hallazgo 3). `findAccount` sin token (carga de sesión) debe devolver la cuenta: devolver `undefined` ahí rompe `/auth` (por eso se distingue por `token`). `q4-q8` Q8a (4 tests, incluido el SSO **sin `prompt`**, que es el que protege el `Check`: el test con `prompt=consent` lo cubre el Portal y no detecta su ausencia), Q8b y Q8c por suspensión, y Q8b/Q8c por **ApplicationAccess** quitado entre code y canje (FR-06) y entre dos refresh (FR-07), que protegen el chequeo de acceso dentro de `findAccount` con token. |
| Q9 | **C** verde | Hook que corre entre decisión y cálculo: **`features.resourceIndicators.getResourceServerInfo`** (async, se llama desde `resolveAndApplyResource`, después de `findAccount` y antes de `AccessToken.save()`). **No sirven** `extraTokenClaims` ni `adapter.upsert`: corren *después* de calcular `iat`/`exp` (`lib/models/formats/opaque.js`). `ttl.AccessToken = 300 - (ahora - t_decision)`, con `t_decision` guardado en `ctx.state` por `findAccount`. Con 20 s inyectados: `t_decision=T`, `iat=T+20`, `exp=T+300` (`exp - t_decision = 300`), **`iat - t_decision = 20 s`** (acotada por la demora inyectada). Nota: `expires_in` de la respuesta sale 280. También vale en refresh. `q9-q11` Q9 (2 tests). |
| Q10 | **D** | (a) AT = 300 s (`exp-iat`=300, `expires_in`=300). (b) **Absoluta 8 h:** `ttl.Session: 28800` + `expiresWithSession: async () => true` (sin esto `offline_access` sobrevive a la sesión). Con refresh cada 20 min durante 7 h 40 min sigue andando; a las 8 h 0 min 1 s falla `invalid_grant`. Requiere `clockTolerance: 0`: el default es **15 s** de gracia sobre `exp` de artefactos guardados (a +8 s todavía aceptaba). **Idle 30 min:** la librería tiene un único `ttl.Session`; idle vive en **nuestro** código (en el spike, `findAccount` + tabla `spike_sso_sessions` por `sessionUid`; en el servicio real, `sso_sessions.last_seen_at`). Probado: refresh a 29 min y de nuevo a 29 min más sigue (deslizante); +31 min sin uso falla. (c) `jose` `clockTolerance: 30` acepta en `exp+29` y rechaza en `exp+30` (N2). `q9-q11` Q10a, Q10b×2, Q10c. |
| Q11 | **S** verde | Discovery → `jwks_uri`; JWKS expone `kid` y nunca `d`. Con `jwks.keys = [nueva, vieja]` el token viejo verifica y los nuevos (AT e ID token) salen con la nueva (el provider firma con la primera clave del alg). `q9-q11` Q11. |
| Q12 | **A** verde | Adapter propio `src/adapter.ts` (`pg`, tabla única JSONB con `kind,id,payload,grant_id,uid,user_code,expires_at,consumed_at`). Probado con **proceso OS real** (`src/main.ts`, PID distinto): un code sin canjear y un refresh sobreviven al reinicio, y la rotación también persiste. `q12-q14` Q12. **Adapter de terceros mantenido: no hay.** La búsqueda en npm solo encontró uno de Firebase de 2021 sin mantenimiento; el repo oficial trae solo `example/my_adapter.js` (ejemplo, no paquete). Se escribe y se testea el propio. |
| Q13 | **C** verde | `/oidc` vía `app.use('/oidc', provider.callback())` con `@fastify/middie` en Fastify 5. (a) un `onRequest` registrado **antes** de `register(middie)` corre antes de `/oidc/*` y corta con 429 en GET y POST. (b) error OIDC conserva `{error, error_description}` sin envelope; `/v1/ping` conserva `{data, meta}`; `/v1/no-existe` da el 404 de Fastify. (c) `request.raw.reqId = request.id` en `onRequest` y los eventos del provider (`grant.success`, `server_error`) loguean ese `reqId`, que coincide con el `incoming request` de Fastify. **`provider.proxy = true`**: con `X-Forwarded-Proto: https` las cookies salen `Secure`; sin el header, no. `q12-q14` Q13a–c + proxy. |
| Q14 | **D** (las dos salidas sirven) | Ver §5. `q12-q14` Q14 (4 tests). |
| Q15 | **D** | Ver §4. `scripts/q15-maintenance.mjs`. |

### Hallazgos de comportamiento a tener presentes en la implementación

1. **`consume()` ignorado por la librería:** sin el consume atómico del adapter, la carrera de Q6 da dos 200 (verificado por mutación).
2. **`clockTolerance` default 15 s** (config del provider, no del consumidor): hay que fijarlo en 0 para que `exp` de sesión/grant/refresh sea exacto.
3. **Un refresh rechazado por suspensión no consume el token** (`validateAccount` va antes de `consume`): al reactivar al usuario, el mismo refresh vuelve a servir (probado al final de Q8c). Es coherente con "suspensión bloquea", pero si se quiere que una suspensión mate la familia hay que revocar el grant explícitamente al suspender. Decidir en la implementación.
4. **El TTL del refresh se reinicia con cada rotación** (`ttl.RefreshToken` por rotación): el tope absoluto de 8 h lo da la atadura a la sesión (`expiresWithSession`), no el refresh.
5. **Los AT JWT no pasan por el adapter:** ni se listan ni se revocan; su validez la limita solo `exp` (300 s).
6. **Q2a/Q3:** los errores de PKCE se devuelven por redirect al `redirect_uri` ya validado (`error=invalid_request`), es el comportamiento estándar.

## 3. Evidencia

- Fecha: 2026-11-27. Node `v24.22.2`, pnpm `12.11.2`, PostgreSQL `17.12` (imagen `postgres:17-alpine`, puerto 55432).
- Versiones exactas: `oidc-provider 9.15.1`, `fastify 5.12.8`, `@fastify/middie 9.4.0`, `jose 6.2.18`, `openid-client 6.9.1`, `pg 8.23.1`, `vitest 5.1.2`.
- `pnpm test`:

```
 Test Files  4 passed (4)
      Tests  46 passed (46)
```

Por archivo: `q1-q3` 16 · `q4-q8` 14 · `q9-q11` 7 · `q12-q14` 9. `pnpm typecheck` (tsc --noEmit) da 0. Los IDs `Q1`…`Q14` están en cada nombre de test.
- Mutaciones hechas para confirmar que los tests no son decorativos (M6: sacar el `Check` de policy → falla el Q8a SSO sin prompt; M9: sacar el acceso de `findAccount` → fallan los dos tests de ApplicationAccess): `consume()` no atómico → Q6 falla (`[200,200]`); quitar `suspended` de `findAccount` → Q8b y Q8c fallan.
- `pnpm audit --prod`: *No known vulnerabilities found*.

**No probado:** carga/performance; límite de tamaño de body de `/oidc/*` (Fastify no parsea ese body, lo parsea el provider: el límite hay que ponerlo en `onRequest` por `content-length` o en el proxy); logout RP-Initiated y back-channel; DPoP/mTLS; múltiples réplicas del proceso contra la misma DB (la atomicidad de Q6 está en SQL, así que debería sostenerse, pero no se corrió con dos procesos concurrentes); expiración/limpieza de filas (`expires_at` solo se guarda); rendimiento del `Check` de policy por request.

## 4. Q15 — mantenimiento y advisories

- `pnpm audit --prod`: sin vulnerabilidades conocidas.
- GitHub Advisory Database (`gh api advisories?ecosystem=npm&affects=oidc-provider`) y security advisories del repo: **0 resultados** al 2026-11-27.
- Cadencia: **30 releases en los últimos 12 meses** (de 9.6.0 el 2025-12-07 a 9.15.1 el 2026-11-20; último push 2026-11-20). Solo línea v9.x con soporte.
- Maintainers: **1** en npm (`panva`); en GitHub 30 contributors, `panva` con 2866 commits, el segundo con 49 (dependabot).
- Suite de tests y CI: repo `panva/node-oidc-provider` con ~75 directorios de tests y workflows activos `Test`, `CodeQL`, `Conformance Checks`, `Release`, `Dependabot Updates`; último run de `Test` en `main` en verde (2026-11-23).
- Certificación: OpenID Certified según el README del repo (Basic, Config, RP-Initiated y Back-Channel Logout, FAPI); se verificó el texto y la existencia del workflow de conformance, **no** el registro en openid.net.
- Dependencias de runtime: `debug`, `jose`, `koa` (más las bundleadas); `koa` queda dentro de Fastify.

## 5. Q14 — cómo continúa la interacción el Portal

Rutas de `mvp-contracts.md:29-30`: `GET /v1/portal/interactions/{interactionId}` y `POST /v1/portal/sessions`. La cookie `_interaction` toma el path de la URL de interacción (`/v1/portal/interactions/{uid}`), así que **al GET le llega y al POST no** (probado). Las dos salidas funcionan:

- **A. Override del path de la cookie:** `cookies.short.path = '/v1/portal'` (config pública; el provider hace `{ path: <url de la interacción>, ...cookies.short }`, así que el override gana). La cookie llega al `POST /v1/portal/sessions`, y se usa `provider.interactionDetails(req, res)` + `interactionFinished`. **La interacción queda atada al navegador que inició el flujo**: otro navegador con el `interactionId` recibe 404 (probado).
- **B. Resolver por `interactionId` del body** (`provider.Interaction.find(id)`, asignar `interaction.result`, `save`, devolver `returnTo`): funciona sin cookie, pero **no ata la interacción al navegador**: otro navegador que conozca el `interactionId` la completó (probado). Solo es aceptable si además se exige la cookie central de Auth, como ya dice el contrato ("Cookie central + interactionId").

**Recomendación: A** (cookie `_interaction` con path `/v1/portal`), sin cambio de contrato. Efecto colateral aceptado: la cookie viaja a todas las rutas `/v1/portal/*`. B queda como plan de respaldo con la cookie central como binding.

## 6. Limitaciones y riesgos

- **Maintainer único** (panva): aceptado por D3, con versión exacta + lockfile y la librería detrás de un adaptador reemplazable (`architecture-mvp.md:24` y `:40`). Mitigación adicional: el contrato HTTP externo es estándar OIDC, así que migrar a otro servidor OIDC (D1: Hydra u otro) solo cambia el montaje y el adapter, no a los BFF.
- **Koa dentro de Fastify:** el provider es una app Koa montada como middleware. Fastify no parsea ni valida su body, ni lo cubren `bodyLimit` ni los schemas; sus errores no pasan por el handler global de Fastify. Solo los hooks `onRequest` (y proxy) lo cubren. Aceptable: así lo pide la arquitectura ("rutas OIDC delegan a la biblioteca").
- **Adapter propio:** ~90 líneas, pero críticas para seguridad (consume atómico). Necesita sus propios tests permanentes (los de Q6 y Q12 migran al servicio) y un job de limpieza por `expires_at`.
- **Qué queda en nuestro código:** (a) `consume()` atómico + revocación de familia (FR-07/AC8); (b) idle 30 min de sesión y su `last_seen_at` (Q10b); (c) estado del usuario / ApplicationAccess en `findAccount` y en la policy de interacción (FR-06/FR-07, AC3/AC4); (d) la UI y rutas del Portal, y el binding browser↔interacción (Q14); (e) logout central que destruye Grant + tokens (`revokeGrantFamily`); (f) límites de body/rate (Q13).
- **Revocación inmediata de AT JWT no existe** (consistente con AUTH-009: ventana de 330 s).

## 7. Impacto en otros docs

### Mapeo de modelos de la librería contra `data-model-mvp.md`

El spike guarda todo en `oidc_payloads(kind, id, payload jsonb, grant_id, uid, user_code, expires_at, consumed_at)` (D2). Mapeo a las tablas relacionales de la implementación:

| Modelo `oidc-provider` | Tabla de `data-model-mvp.md` | Notas |
|---|---|---|
| `Session` (cookie `_session`, `uid`, `accountId`, `loginTs`, `authorizations`) | `sso_sessions` | El provider guarda su Session propia; `sso_sessions` es la fuente de verdad de idle/absoluta/`security_version`. `Session.uid` ↔ `sso_sessions.id`. Idle (30 min) y revocación por logout viven en nuestro código. `ttl.Session` = 8 h absoluta. |
| `Grant` (`accountId`, `clientId`, scopes, resources) | `oauth_authorizations` | Un Grant por (usuario, client). Destruir el Grant mata la familia entera (N4): el logout central y la reuse detection convergen en `revoked_at` de la autorización. |
| `AuthorizationCode` (`consumed`, `codeChallenge`, `redirectUri`, `grantId`) | `authorization_codes` | `consumed_at` atómico. Guardar hash del code (invariante 5): el adapter recibe el id en claro; hay que hashear dentro del adapter. |
| `RefreshToken` (`consumed`, `grantId`, `rotations`, `iiat`, `sessionUid`) | `refresh_tokens` + `refresh_token_families` | La "familia" es el `grantId` (+ `iiat`); `reuse_detected_at` se escribe en `consume()` perdido o al ver `consumed`. `parent_id` hay que derivarlo al guardar (la librería no lo da). Hash del token, ídem. |
| `Interaction`, `ReplayDetection`, `AccessToken` opaco | sin tabla propuesta | `Interaction` es efímera (TTL 10 min en el spike): tabla/JSONB con limpieza. Con AT en JWT no se guarda `AccessToken`. |

El adapter real puede seguir siendo la tabla JSONB genérica con columnas indexables (D2); el schema relacional completo es decisión de la implementación.

### Cambio de contrato (Q14)
Ninguno con la salida A. Sugerencia menor para `mvp-contracts.md`: aclarar que la cookie `_interaction` de la librería debe tener path `/v1/portal` y que `POST /v1/portal/sessions` resuelve la interacción por esa cookie (y por `interactionId` solo como validación cruzada).

## 8. Propuesta para AUTH-009 (sin editarlo)

1. **§3:** completar: "Integrar OIDC Authorization Code + PKCE S256 con `oidc-provider` (panva) `9.15.1` (versión exacta, lockfile), montado en Fastify con `@fastify/middie`, storage en PostgreSQL con adapter propio de consume atómico. No se implementa protocolo propio."
2. **"Fuera de esta decisión":** sacar "biblioteca/versión OIDC".
3. **Estado:** de PROPUESTO a **ACORDADO** para el punto de la biblioteca (gate AUTH-SPIKE-001 pasado, 2026-11-27), pendiente de aprobación de Juan.
4. **Decisión 6 (defaults):** agregar que `clockTolerance` del provider se fija en 0, que idle de sesión vive en el servicio (`sso_sessions`) y que la sesión absoluta se aplica con `ttl.Session` + `expiresWithSession`.
5. **Desvío menor de FR-06 sobre `iat` (D5):** con `ttl.AccessToken` atado a la decisión, `exp <= t_decision + 300` siempre, pero `iat` es el instante de firma, que puede ser posterior a `t_decision` (medido: 20 s con una demora inyectada de 20 s; en operación normal es 0 o 1 s). El consumidor debe validar con `exp`, no con `iat + max-age`. Efecto colateral: `expires_in` de la respuesta (280 en el test) refleja el tiempo restante, no 300 fijo.
6. **Consecuencias:** sumar el maintainer único con mitigación D3, y que Koa corre dentro de Fastify (los controles HTTP globales aplican en `onRequest`, no hay validación de schema sobre rutas OIDC).
7. **Q14:** fijar la salida A (cookie `_interaction` con path `/v1/portal`).

## 9. Para QA

- Re-correr `pnpm test` varias veces: ninguna prueba usa `sleep`; las demoras van en hooks async y el reloj es solo `Date` falseado.
- Verificar que el Q6 sigue siendo determinista: debe dar siempre `[200, 400]` y `arrived === 2`.
- Probar a mano con dos procesos del servicio reales contra la misma DB (no cubierto).
- Revisar que ninguna config del spike se copie tal cual al servicio: claves de firma, `cookies.keys` y secretos de los clients están hardcodeados con valores de prueba.
