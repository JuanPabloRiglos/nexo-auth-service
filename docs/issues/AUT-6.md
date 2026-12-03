# AUT-6 · Login de punta a punta (lado servicio)

<!-- Issue detallado de la tarjeta de Brújula AUT-6 (borrador previo: HU-02 service en planificacion/auth-sprints-tarjetas.md; su rama
feat/HU-02-login-oidc no se usa). No es una spec del pipeline (va después del MVP). Fecha: 2026-11-27. Rama: feat/S0-cimientos.
Revisión 2 tras CHANGES REQUIRED del crítico (C1, I1-I6, R1-R3, O1-O2). Rutas de la librería relativas a spikes/oidc/node_modules/oidc-provider/lib/. -->

**Sprint:** S1 · **Lo implementa:** back-bd (tests primero; lee `backend-architecture-standards.md`, `database-architecture-standards.md` y
`operability-standards.md` §1-§2). **Trazabilidad:** AUTH-009 §3, §4, §6 · FR-04, FR-05, FR-06, FR-08 (solo la sesión), FR-13 · AC5, AC6, AC15
(AUTH-MVP-001) · `mvp-contracts.md` (rutas del Portal, envelope) · AUTH-SPIKE-001 (Q1-Q3, Q6, Q8-Q14) · AUT-5 "Obligaciones para AUT-6" · AUT-4.
**Commits:** los agentes no commitean. Todo queda en el árbol de `feat/S0-cimientos` y se avisa; commitea Juan.

## Objetivo

Brújula (o cualquier client del seed) manda a la persona a Nexo con Code + PKCE S256; la persona pone email y contraseña en el Portal y vuelve
al `redirect_uri` registrado con un code que el BFF canjea por ID token y access token JWT de 300 s. Queda una sesión central de 8 h absolutas
o 30 min sin uso. Un test de integración recorre todo contra PostgreSQL real, sin mocks y sin el Portal real.

## Alcance

**Adentro**
- Dependencias exactas: `oidc-provider` 9.15.1 y `@fastify/middie` 9.4.0; dev: `jose` 6.2.18 y `openid-client` 6.9.1 (consumidor del test).
- Módulo `src/oidc/` (el único que importa `oidc-provider`): config del provider, adapter PostgreSQL, store de `Client` sobre `oauth_clients`,
  override de `compareClientSecret`, policy de interacción y una fachada (`getInteraction`, `finishLogin`, `denyInteraction`) que usa el Portal.
- `src/portal/routes.ts`: `GET /v1/portal/interactions/:interactionId` y `POST /v1/portal/sessions`. `src/identity/authenticate.ts` (email +
  password con hash dummy), `src/access/authorize-client.ts` (chequeo de las 5 entidades) y `src/sessions/sso-sessions.ts`.
- Dos migraciones nuevas (`pnpm db:migrate:create`): `oidc-payloads` y `sso-sessions` (T4, T5).
- Config nueva en `loadConfig`: `OIDC_ISSUER`, `OIDC_JWKS`, `OIDC_COOKIE_KEYS` (T9); `src/cli/dev-keys.ts` + script `keys:dev`.
- Montaje en `src/app.ts`: `trustProxy` loopback, `provider.proxy = true`, hooks `onRequest` (T11). AUT-4: AC7 del smoke pasa a 200 con issuer.

**Fuera de alcance**
- Refresh, rotación y reuse (S2): el client declara solo `grant_types: ['authorization_code']`; `rotateRefreshToken: true` ya queda configurado.
- Logout central, `GET/DELETE /v1/portal/session`, revocación de grants al suspender (no hay operación de suspensión todavía) y el job de
  limpieza por `expires_at` (S2, IMPORTANTE antes de exponer). Tablas relacionales `oauth_authorizations`/`authorization_codes`: no se crean (T4).
- Lo que va a AUT-7 y AUT-8 (ver "Borde"). La UI del Portal (AUP-3) y el BFF de Brújula (BRU-25).

## Borde con AUT-7 y AUT-8 (decidido)

AUT-6 no puede emitir un token que no debería: el chequeo de acceso y el hash dummy entran acá aunque sus suites completas sean de las otras dos.
- **Entra en AUT-6:** `authorizeClient(userId, clientId)` valida User, Tenant, Application, Membership y ApplicationAccess `active` (FR-06) y se
  usa en el POST del Portal, en el `Check` de la policy (SSO sin `prompt`, Q8a) y en `findAccount` con token (canje); falla cerrado. Un caso
  por camino, incluido el SSO sin acceso (AC5), que es el único que protege el `Check`.
  Credencial inválida, email inexistente y user suspendido salen por el mismo código: 401 `INVALID_CREDENTIALS` con un único mensaje, y sin
  user/credential se verifica contra un hash Argon2id dummy calculado al arrancar (FR-04). Origin estricto y límite de body en `/oidc/*`.
- **AUT-7:** matriz completa de AC3/AC4 (cada una de las 5 entidades suspendida entre code y canje, con barreras; SSO hacia una segunda app),
  si un user sin acceso conserva la sesión global (FR-05 lo permite) y la respuesta de denegación para el Portal (AUP-4).
- **AUT-8:** rate limit global por IP en `onRequest` y por email normalizado en `preHandler` (`architecture-mvp.md`: 30/IP y 5/email cada 15 min),
  límite de concurrencia de hashes (4 + cola 16, 429), medición de timing entre los tres casos y la auditoría de logs/envelope de AC7/AC14/AC15.
  **Hasta que AUT-13 cierre, el login es solo local**: no se expone fuera de loopback. (AUT-8 implementó los límites, el timing y la auditoría;
  la exposición, `TRUSTED_PROXIES` y el proxy confiable pasaron a AUT-13.)

## Decisiones técnicas (tomadas)

- **T1. Portar el spike, no copiarlo.** Misma config probada: `resourceIndicators` con AT `jwt`, `pkce.required: () => true`,
  `allowOmittingSingleRegisteredRedirectUri: false`, `rotateRefreshToken: true`, `clockTolerance: 0`, `expiresWithSession: () => true`,
  `devInteractions` apagado. Apagados además `pushedAuthorizationRequests`, `dPoP`, `userinfo` y `revocation` (sin refresh no aporta; vuelve
  en S2). `rpInitiatedLogout` **queda prendido**: `actions/authorization/resume.js:49-70` lo usa (`end_session_confirm`) cuando se loguea otro
  usuario sobre una sesión viva; apagarlo rompe ese camino. Al destruirse la `Session`, `provider.on('session.destroyed', …)` revoca por
  `session.uid` la fila de `sso_sessions` (`logout`); ese evento solo lo emite `Session.destroy()` (`models/base_model.js:101-104`), no la
  rotación de id. El handler es async y nadie lo espera: atrapa sus errores y los loguea con `describeDbError`, sin valores. Nada
  hardcodeado (claves, cookies, clients e issuer salen de config o de la base). Hooks de test inyectables: `afterFind` del adapter (Q6) y
  `beforeTokenSign` en `getResourceServerInfo` (Q9), no-op por defecto.
- **T2. Clients desde la base (D1 de AUT-5).** El adapter de kind `Client` lee `oauth_clients` + `oauth_redirect_uris` + Application + Tenant y
  devuelve `undefined` si alguno no está `active`; `upsert`/`destroy` de `Client` tiran error. `client_secret` = placeholder aleatorio por proceso
  (inyectable en tests). `Client.prototype.compareClientSecret` se pisa: consulta `secret_hash` en cada llamada y usa `clientSecret.compare`.
  `registration`/`registrationManagement` apagados; `clientAuthMethods: ['client_secret_basic']`; todo `enabledJWA.*` sin `HS*` ni `none`;
  sin cifrado (`encryption` apagado). Así no hay camino que use el secreto como clave.
- **T3. Audiencia = la Application del client.** Resource `urn:nexo:app:<applications.id>` (opaco, estable, sin columna nueva), scope `api`.
  `defaultResource` lo completa; otro `resource` → `invalid_target`. El seed imprime ese valor (no secreto) en su resumen para BRU-25.
- **T4. Adapter: tabla única `oidc_payloads` (D2 del spike)** `(kind, id_hash bytea, payload jsonb, grant_id, uid, expires_at, consumed_at)`,
  PK `(kind, id_hash)`, CHECK `octet_length(id_hash) = 32`, CHECK `kind IN ('Session','Interaction','Grant','AuthorizationCode','AccessToken',
  'RefreshToken','ReplayDetection')`, UNIQUE parcial `(kind, uid)`, índices `grant_id` y `expires_at`. **El id se guarda como SHA-256 y se saca
  `jti` del payload** (se repone en `find`); en kind `Interaction` además se borra `payload.session.cookie`, que la librería llena con el
  `jti` de la sesión cuando hay una autenticada (`models/interaction.js:9-16`). Así un dump no da codes ni cookies de sesión (invariante 5).
  El adapter **no** toca `sso_sessions`: su `destroy` de `Session` también corre en cada rotación de id (`models/session.js:90-92`, que
  `resume.js:110-112` dispara en todo resume) y revocaría la fila recién creada. `consume()` atómico del spike
  (`UPDATE … WHERE consumed_at IS NULL RETURNING`; si pierde, revoca la familia y tira `InvalidGrant`). Relacional completo: S2 si hace falta.
- **T5. Sesión central `sso_sessions`** (`data-model-mvp.md`): `id uuid uuidv7()`, `user_id` FK, `oidc_session_uid text`, `auth_time`,
  `security_version` (copia de `users.security_version` al crearla), `created_at`, `last_seen_at`, `absolute_expires_at`, `revoked_at`,
  `revoke_reason` (CHECK `expired|reauthenticated|logout|security_version`); CHECK `absolute_expires_at > created_at` (las 8 h son una constante
  de la app, no del schema); UNIQUE parcial `(oidc_session_uid) WHERE revoked_at IS NULL`; índice `(user_id) WHERE revoked_at IS NULL`.
  `oidc_session_uid` es el `Session.uid` de la librería (estable a través del login; `resetIdentifier` cambia el id, no el uid).
- **T6. Dónde se crea y se valida la sesión.** El `Check` de la policy de login es el portero. Con `ctx.oidc.result.login` (recién logueado,
  también por `prompt=login` o `max_age`), en una transacción revoca **cualquier** fila no revocada de ese uid (`reauthenticated` si estaba
  vigente, `expired` si no) y recién después inserta la nueva: nunca choca con el UNIQUE. Sin login nuevo exige fila vigente (`revoked_at` nulo,
  `now - last_seen_at <= 30 min`, `now < absolute_expires_at` y `security_version = users.security_version`), actualiza `last_seen_at` y si
  no, `REQUEST_PROMPT`. `findAccount` con token repite esa validación por `token.sessionUid` en el canje (es lo único que corta una sesión
  revocada entre code y canje). Absoluto también en la librería: `ttl.Session`, `ttl.Grant` y el TTL del code son funciones del tiempo restante
  hasta `loginTs + 8 h`; sin `loginTs` devuelven el máximo (siempre ≥ 1, `shared/session.js:221-235` exige entero positivo). Los tiempos los
  pone la app con `Date` (nunca `now()` de SQL).
- **T7. Consentimiento implícito** (todos los clients son de primera parte, los da de alta el operador): `loadExistingGrant` crea y guarda el
  Grant (`openid email` + `api` del resource) solo si `authorizeClient` da OK. El Portal nunca ve un prompt `consent`.
- **T8. `exp` atado a la decisión** (FR-06, desvío de `iat` aceptado en AUTH-009 §6): `findAccount` con token guarda `t_decision`;
  `ttl.AccessToken = max(1, 300 - (now - t_decision))` y `getResourceServerInfo` devuelve `accessTokenTTL: 300`. `expires_in` es el restante.
- **T9. Secretos de firma y cookies.** `OIDC_JWKS` (JSON `{keys:[…]}`, 1-3 JWK privadas EC P-256 `ES256` con `kid` único y `d`; se rechaza
  `kty: oct`) y `OIDC_COOKIE_KEYS` (coma, 1-3 claves de 43+ caracteres base64url). Obligatorias en todo entorno, sin default; los errores
  nombran el path, nunca el valor. Local: `pnpm keys:dev` imprime las dos líneas para pegar en `.env` (ignorado por git). Test: el harness las
  genera en memoria con la misma función por corrida. Producción: secret manager (fuera de alcance). `.env.example` lleva los nombres vacíos.
- **T10. Issuer y proxy.** `OIDC_ISSUER` (ejemplo `https://auth.localhost/oidc`): `https` siempre, salvo `http` con host loopback fuera de
  producción (los tests usan `http://127.0.0.1:<puerto>/oidc`); path `/oidc`, sin query ni fragment. Fastify `trustProxy: ['127.0.0.1','::1']`
  y `provider.proxy = true` (el proxy pone `X-Forwarded-Proto` y las cookies salen `Secure`). Koa con `proxy = true` confía en `X-Forwarded-*`
  de **cualquier** peer (`koa/lib/request.js`), así que "solo loopback" es validación de config: `loadConfig` rechaza un `HOST` que no sea
  `127.0.0.1`, `::1` o `localhost`. AUT-13 levanta esa restricción cuando diseñe el proxy confiable (AUT-8 no lo hizo: nota de AUT-8, D4).
- **T11. Orden HTTP.** `onRequest` registrados antes de `middie`: request ID (también `reply.raw.setHeader('x-request-id')` y `raw.reqId` para
  los logs del provider, Q13c) y 413 en `/oidc/*` si `Content-Length` > 32768. Un body chunked lo corta la librería a 56 KiB
  (`shared/selective_body.js`) y el proxy a 32 KiB (AUT-4). `app.use('/oidc', provider.callback())`. AUT-8 suma ahí su límite (hecho: freno grueso por IP, tercer `onRequest`).
- **T12. Cookies.** Sesión: `cookies.names.session = '__Host-nexo_session'` (host-only, path `/`, `Secure` detrás del proxy, `HttpOnly`,
  `SameSite=Lax`, persistente hasta el absoluto); el prefijo impide que otro subdominio la pise (pendiente de AUT-4). `_interaction`:
  `cookies.short.path = '/v1/portal'` (Q14 salida A; no admite `__Host-`). `cookies.keys` de T9.
- **T13. Rutas del Portal.** `interactions.url` = `/login/<uid>` (página Astro; `/v1/*` es de Auth). `GET /v1/portal/interactions/:id`
  resuelve por la cookie y exige que el uid coincida; 200 `{data:{interactionId, clientName, mode:'login'}}` (`clientName` =
  `applications.name`), si no 404 `NOT_FOUND` genérico.
  `POST /v1/portal/sessions`: `Origin` igual al del issuer (si falta o difiere, 403 `ACCESS_DENIED`), body typebox `{interactionId, email
  (≤254), password (1-128 code points)}`; credencial OK y acceso OK → `finishLogin` → 200 `{data:{continuation}}` donde `continuation` es la
  ruta relativa de resume (`/oidc/auth/<uid>`), nunca el `redirect_uri` de la app; acceso denegado → `denyInteraction('access_denied')`.
  Los errores usan el envelope de `mvp-contracts.md`; los de OIDC quedan estándar.
- **T14. Test sin Portal real** (`test/db/oidc-login.test.ts`, project `db`): base efímera migrada, fixtures con `runSeed` (env explícito,
  secreto tomado del stdout), `buildApp` en `127.0.0.1:0`. Un `Browser` con cookie jar que respeta path (portado de `spikes/oidc/test/helpers`)
  hace de navegador y llama a las rutas del Portal; `openid-client` hace de BFF (PKCE, state, nonce, canje) y `jose` verifica contra el JWKS.
  Reloj: `vi.useFakeTimers({ toFake: ['Date'] })`, sin `sleep`.

## Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Client + override, primero** (`test/db/oidc-client.test.ts` en rojo): `/oidc/token` con secreto correcto llega a `invalid_grant` (pasó la
   autenticación); con secreto incorrecto, con el placeholder inyectado, con el hash en hex y en base64 → 401 `invalid_client`; tras cambiar
   `secret_hash` en la base el secreto viejo da 401 (sin caché); client, Application o Tenant `suspended` → `/oidc/auth` 400 sin `Location`.
   Discovery: `token_endpoint_auth_methods_supported` = `['client_secret_basic']`, ningún `*_alg_values_supported` con `HS`, y no aparecen
   `registration_endpoint`, `pushed_authorization_request_endpoint`, `dpop_signing_alg_values_supported`, `userinfo_endpoint` ni
   `revocation_endpoint`; `POST /oidc/reg` 404.
   Instalar deps, `src/oidc/` mínimo (config, adapter, store de Client, override) y la migración `oidc-payloads` hasta verde.
2. Unit en rojo y luego verde: `config.test.ts` (T9/T10: faltantes, `oct`, sin `kid`, clave de cookie corta, issuer `http` no loopback, issuer
  `http` en producción, `HOST=0.0.0.0` y `HOST=192.168.1.10` rechazados por el motivo de Koa `proxy`; ningún error trae el valor), `adapter`
  (hash del id, `jti` fuera del payload, `session.cookie` fuera de `Interaction`, `consume` doble → `InvalidGrant`).
3. Migración `sso-sessions` y `test/db/oidc-schema.test.ts` (constraints de T4/T5 con SQLSTATE y nombre de constraint).
4. `oidc-login.test.ts` en rojo (AC1-AC6). Luego `authenticate.ts`, `authorize-client.ts`, `sso-sessions.ts`, policy, `loadExistingGrant`,
   `findAccount` y rutas del Portal hasta verde. Regla de lint `no-restricted-imports` de `oidc-provider` fuera de `src/oidc/**`.
5. `keys:dev`, `.env.example`, línea del resource en el seed, AC7 del smoke de AUT-4 y prueba manual por el proxy (AC8).
6. `docs/CHANGELOG.md`, `CLAUDE.md` ("Estado del repo"), y en `data-model-mvp.md`: `oidc_payloads`, columnas nuevas de `sso_sessions` y que
   `oauth_authorizations`/`authorization_codes` quedan resueltos por el adapter en S1. Anotar en Progreso desvíos y tiempos.

## Criterios de verificación

Cada test lleva el ID en el nombre (`AUT-6-AC3: …`). Cada uno tiene que poder fallar: se anota en Progreso la mutación que lo rompió.
- **AC1** (paso 1) Camino `Client` + override según el paso 1. Falla sin el override (el correcto da 401) o con caché del hash.
- **AC2** Recorrido completo: authorize → 303 a `/login/<uid>` → GET interacción 200 → POST sesiones 200 → continuation → 303 al `redirect_uri`
  con `code` y el `state` → canje con `openid-client` → ID token (`iss`, `aud`=client_id, `nonce`, `sub`) y AT `typ: at+jwt` con `aud` =
  `urn:nexo:app:<id>`, firmados ES256 con un `kid` del JWKS. Con `Date` congelado: `exp - iat = 300` y `expires_in = 300`. Replay del code → `invalid_grant`.
  Q9 portado (`q9-q11.test.ts:32`): `beforeTokenSign` avanza `Date` 20 s → `exp = t_decision + 300` y `expires_in = 280`. Q6 portado: dos
  canjes concurrentes del mismo code con barrera en `afterFind` → `[200, 400]` y el Grant queda destruido (falla con `consume()` no atómico).
- **AC3** `redirect_uri` no registrado, con barra final, con query extra, otro puerto u omitido → 400 sin `Location` y sin filas nuevas de
  `Interaction` ni `AuthorizationCode`. Sin `code_challenge` o con `plain` → error por redirect sin code; `code_verifier` incorrecto → `invalid_grant`.
- **AC4** Sesión: tras el login hay 1 fila en `sso_sessions` con `absolute_expires_at - created_at = 8 h`; `Set-Cookie` de `__Host-nexo_session`
  con `HttpOnly`, `SameSite=Lax` y `Path=/`; con `X-Forwarded-Proto: https` desde loopback además `Secure`. SSO: a +29 min y otra vez a +29 min
  un authorize nuevo vuelve con code sin interacción (control de AC5); tras 31 min sin uso pide login; con uso cada 29 min, a las 8 h + 1 s
  pide login. Con sesión vigente, `prompt=login` + credencial OK → 200 (no 500): la fila vieja queda `reauthenticated` y hay una sola vigente.
  Subir `users.security_version` → el próximo authorize pide login. Marcar `revoked_at` en la fila entre el code y el canje → `invalid_grant`
  (lo corta solo `findAccount`). Re-login tras 31 min de idle y re-login con `prompt=login`: la fila nueva queda vigente (`revoked_at` nulo)
  y el canje siguiente da 200 (falla si la revocación vuelve al `destroy` del adapter). Login de otro usuario sobre la sesión viva pasa por
  `end_session_confirm` y la fila anterior queda `logout`: el test espera (poll acotado, sin `sleep` fijo) a que aparezca, porque el evento no se espera.
- **AC5** Seguridad mínima: email inexistente, password incorrecto y user suspendido → 401 con el mismo cuerpo (salvo `requestId`) y
  `verifyPassword` llamado una vez en los tres (espía sobre el módulo); POST sin `Origin` o con otro origen → 403; interacción ajena o vencida → 404;
  user sin ApplicationAccess → redirect con `error=access_denied` y 0 codes; acceso quitado entre code y canje → `invalid_grant`. Con sesión
  vigente, quitar el ApplicationAccess y hacer authorize **sin `prompt`** → 0 codes y vuelve a `/login/<uid>` (portado de `q4-q8.test.ts:137-151`;
  mutación M6: sin el `Check` este test falla y el control de AC4 sigue verde). `POST /oidc/token` con `Content-Length` de 33 KiB → 413.
- **AC6** Nada en claro: ninguna fila de `oidc_payloads` contiene el code ni el valor de la cookie de sesión (búsqueda en `payload::text`),
  revisado a mitad del flujo de un re-login con sesión previa (cuando la `Interaction` lleva `session`); los logs capturados del recorrido no
  contienen password, secreto del client, code ni tokens.
- **AC7** `pnpm proxy:smoke`: `/oidc/.well-known/openid-configuration` por el proxy da 200 con `issuer` = `https://auth.localhost/oidc`.
- **AC8** Manual con el stack arriba (AUT-4): Chrome a la URL de authorize del seed llega a `https://auth.localhost/login/<uid>` y la cookie
  `__Host-nexo_session` queda `Secure` en DevTools tras completar con el cliente HTTP del test apuntando al proxy (sin Portal real todavía).

```sh
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" db:up
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" test        # unit + integration + db (AC1-AC6)
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" exec vitest run --project db test/db/oidc-login.test.ts
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" typecheck
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" lint
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" audit --prod
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" proxy:smoke   # AC7, con dev + portal + proxy arriba
```

## Obligaciones para AUT-7, AUT-8, AUP-3 y BRU-25

- **AUT-7:** reusar `authorizeClient` (no duplicar el chequeo) y cubrir la matriz de AC3/AC4 con barreras; decidir con FR-05 si el user sin
  acceso conserva la sesión central (hoy AUT-6 deniega sin crearla); definir la respuesta de denegación en SSO (hoy el `Check` vuelve a pedir login).
- **AUT-8:** rate limits en `onRequest` (IP, también `/oidc/*`) y `preHandler` (email normalizado) antes de cualquier hash; límite de
  concurrencia de Argon2; test de timing y de logs. Hasta AUT-13, nada fuera de loopback (lo fuerza `loadConfig`); levantar esa validación
  solo con un proxy confiable diseñado (Koa `proxy`). No cambiar el cuerpo único de 401. (Hecho en AUT-8, salvo la parte de exposición, que es de AUT-13.)
  Además: hoy cualquier proceso en loopback puede falsear `X-Forwarded-Host` (cambia los endpoints que anuncia el discovery) y
  `X-Forwarded-For` (cambia la IP del log y la que usaría el rate limit). Con `trustProxy` de loopback y `provider.proxy = true` el
  proxy confiable tiene que pisar esas cabeceras (el Caddyfile de AUT-4 ya lo hace) y el rate limit no puede fiarse de ellas sin ese proxy.
- **Tarjeta de suspensión (S3/S5):** al suspender un User incrementa `users.security_version` (la sesión central cae por T6) y destruye sus
  Grants con sus tokens (AUTH-009 decisión 6); al reactivarlo tiene que volver a loguearse.
- **AUP-3:** servir `/login/<uid>` (Astro SSR) y llamar same-origin a `GET /v1/portal/interactions/<uid>` y a `POST /v1/portal/sessions`
  con JSON `{interactionId, email, password}`; la cookie `_interaction` viaja sola (path `/v1/portal`). Con 200, navegación top-level a
  `continuation` solo si empieza con `/oidc/`; 401 `INVALID_CREDENTIALS` genérico; 404 = interacción vencida, sin formulario. Ni password ni
  `interactionId` a logs, analytics o referrer.
- **BRU-25:** client confidencial `client_secret_basic` con el secreto del seed (fuera del repo), Code + PKCE S256, `state` y `nonce` del lado
  servidor, `scope=openid email api`; validar ID token (`iss`, `aud`=client_id, `nonce`) y AT (`aud` = el `urn:nexo:app:<id>` que imprime el
  seed, `exp` y nunca `iat + 300`, `alg` ES256 en allowlist, `kid` del JWKS). No hay refresh hasta S2: al vencer el AT, login nuevo (SSO si la sesión vive).

## Decisiones para Juan

Ninguna abierta. Todo lo técnico quedó decidido arriba (T1-T14).

## Desvíos al implementar

- La implementación de `src/oidc/`, portal y servicios se escribió ANTES que `oidc-login.test.ts` (los tests de config y de client sí antes de correr); los tests de login nunca se vieron en rojo por falta de código. Se compensó con 8 mutaciones que los hicieron fallar: M1 (sin override), M1b (caché del hash), M6 (sin chequeo de acceso en la policy), Q6 (consume no atómico), canje sin validar sesión, re-login sin revocar filas previas, sin hash dummy, sin chequeo de Origin.
- Hecho después del primer reporte: test de login de otro usuario sobre sesión viva (`end_session_confirm`, fila anterior `logout`; la mutación sin handler de `session.destroyed` lo hace fallar); `pnpm proxy:smoke` con el stack levantado (AC7 da 200 con el issuer; stack apagado después); `pnpm audit --prod`: 2 vulnerabilidades moderate preexistentes (`glob` y `minimatch`, vía `node-pg-migrate`, de AUT-1), ninguna de AUT-6.
- Pendiente de Juan: AC8 manual (Chrome contra el proxy, cookie `__Host-nexo_session` `Secure` en DevTools). El test de AC4 de `Secure` solo verifica el header.
- El seed imprime `resource` en su resumen (T3). Cookie y claves en `.env.example` solo nombres.
- El secreto vacío da 400 `invalid_request` (la librería), no 401.
- Config OIDC obligatoria también para el seed (usa `loadConfig`): los tests del seed y startup-failure ahora reciben claves de test.
- `schema.test.ts` (AUT-5-AC4) pasó de down x3 a down x5.
