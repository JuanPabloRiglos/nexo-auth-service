# Pruebas de seguridad de NEXO Auth contra el staging local (2026-12-10)

**Alcance:** `nexo-auth-service` en `dev` = `df71d1d` (AUT-13, AUT-29, AUT-30, AUT-31, AUT-32) y `nexo-auth-portal` en `dev` = `ed18e46`,
corriendo en el staging local de AUT-30 (`nexo-staging`: Caddy `https://auth.localhost:8443`, Auth, Portal, Postgres 18, Mailpit). Prueba
autorizada por Juan, solo sobre su máquina; ningún host externo. Se probó contra el modelo de amenazas
(`nexo-architecture/docs/security-model.md`, SEC-01..SEC-11 y pruebas SEC-T01..SEC-T16) y la lista de controles del MVP.

**Resultado:** las pruebas que aplican a Auth **pasan**. No hay hallazgos CRÍTICOS, ALTOS ni MEDIOS. Hay 4 hallazgos BAJOS de defensa en
profundidad y algunas observaciones. Las pruebas de Realtime (SEC-T04, T06 y T10, y la parte de RT de T03, T07 y T11) **no aplican** a este
servicio. Lo que depende del servidor real (DNS, certificado público, HSTS de producción, CI remoto, egress, backup fuera del host) queda
**BLOQUEADO** hasta subir.

## 1. Entorno y cómo reproducir

| Pieza | Valor |
|---|---|
| Imagen de Auth | `nexo-auth-service:local` = `df71d1d` (reconstruida con `docker build --build-arg GIT_SHA=df71d1d`) |
| Imagen del Portal | `nexo-auth-portal:local` = `ed18e46` (reconstruida: la anterior, `8b341c6`, no tenía AUP-24) |
| Staging | `node ops/staging/cli.ts reset` -> `pnpm staging:up` -> `pnpm staging:seed` -> `pnpm staging:smoke` (9/9 ok) |
| Config de staging | `NODE_ENV=production`, `TRUSTED_PROXIES=172.29.10.10`, `MAIL_DELIVERY=sandbox`, `HSTS_MAX_AGE=0`, **frenos por IP en 100000** (compose.yaml) |

Los scripts están en el scratchpad de la sesión (`C:\Users\JUANPA~1\AppData\Local\Temp\claude\s\158134321627\scratchpad\sec\`), junto con
la salida de cada corrida (`t*.out`, `t*.json`, `results.jsonl`, 103 registros). Se corren desde la raíz del repo con el staging arriba:

| Script | Qué prueba |
|---|---|
| `lib.mjs` | Cliente HTTPS con la CA interna de Caddy, cookie jar, PKCE, flujo OIDC completo, Mailpit y SQL por `docker exec` |
| `t00-setup.mjs` | Crea las personas sintéticas A y B (registro con código por Mailpit) y una app propia de A desde la consola (client confidencial) |
| `t01-headers-csrf-redirect.mjs` | Cabeceras, flags de cookies, Origin en mutaciones, open redirect |
| `t02-oidc.mjs`, `t02b-session.mjs`, `t02c-fixation.mjs` | PKCE, reuso/expiración de code, rotación/reuso/carrera de refresh, sesión (flags, fijación y robo) |
| `t03-enum-throttle.mjs` | Enumeración por respuesta y por tiempo, 429 por email, cola de hashes, body de 32 KiB |
| `t04-inner.mjs` | Proxy guard directo contra `auth:3100` desde la red del compose (peer no confiable y emulando el edge) |
| `t05-caddy-spoof.mjs` | Host / X-Forwarded-* / Forwarded / request-target absoluto a través de Caddy |
| `t06-authz-revocation.mjs` | Matriz A/B, clients cruzados, rotación de secreto, bloqueo, suspensión, recuperación, códigos de registro, SSRF |
| `t07-db-roles.sh` | Permisos de `nexo_auth_app` (DDL, escalada, funciones peligrosas) |
| `t08-log-checker.mjs` | Secretos y PII en `docker logs` de los 7 contenedores (corre dentro del contenedor de Auth, imprime solo conteos) |
| `t09-config-inner.mjs`, `t09b-config-inner.mjs` | Fail-fast de config (contenedor efímero sin red, claves de juguete) |
| `t10-bundle-tls-mail.mjs`, `t10b-tls-legacy.mjs`, `t11-auth-html.mjs` | Bundle del Portal, TLS, `MAIL_DELIVERY=sandbox`, datos sintéticos, páginas HTML de Auth |

Reglas que se respetaron: no se leyó ningún `.env` (el guard bloqueó el primer intento de pasar `.env.auth`/`.env.host` con
`--env-file`, así que no se usó la cuenta del seed; las personas y el client de prueba se crearon con los flujos del producto), ningún
secreto se imprimió, y los scripts nunca le pegan a `:5173` (Brújula): solo leen el `Location` hacia el `redirect_uri`. El archivo con las
credenciales sintéticas (`state.private.json`) se borró al final; `t00-setup.mjs` lo vuelve a generar.

## 2. Tabla SEC-T

| ID | Qué se probó | Esperado | Obtenido | Estado |
|---|---|---|---|---|
| SEC-T01 | gitleaks en el árbol (paso de `pnpm verify`) y en **todo el historial git** (`--log-opts=--all`) de Auth (40 commits) y Portal (30) | Sin secretos reales | Árbol: OK. Historial: 5 coincidencias `generic-api-key`, todas valores de juguete en tests, spikes y fixtures e2e (`test/unit/oidc-config.test.ts:45`, `spikes/oidc/src/app.ts:14,22`, `e2e/fixtures/auth-contrato.ts:425`, `e2e/helpers.ts:7`) | PASA (falsos positivos). "Forma parte de CI": BLOQUEADO (no hay CI remoto; el gate es `pnpm verify`) |
| SEC-T02 | Bundle del Portal (todos los `/_astro/*`), `docker logs` de los 7 contenedores, URLs | Ni secretos ni PII en bundle, logs ni URLs | Bundle: 0 coincidencias (claves privadas, PEM, `client_secret`, nombres de variables secretas, URL de Postgres, valores de prueba). Logs: 0 de 9 valores secretos (JWK `d`, cookie keys, `SIGNUP_CODE_KEY`, `PII_HASH_KEY`, contraseña de DB, secretos de client y contraseñas de prueba) y 0 patrones (JWT, emails, `code=`, `#t=`, cookie, bearer); los logs guardan `url` sin query string. El link de recuperación lleva el token en el fragmento; el callback de la consola descarta `code`/`state` (`Referrer-Policy: no-referrer`) | PASA |
| SEC-T03 | Rotación de key de RT | (Realtime) | No aplica a Auth. **Análogo en Auth:** rotar el secreto del client desde la consola: secreto viejo -> `401 invalid_client`, nuevo -> 200 | NO APLICA (análogo: PASA) |
| SEC-T04 | CSWSH en el handshake de RT | (Realtime) | Auth no expone websockets | NO APLICA |
| SEC-T05 | Matriz A/B: B opera sobre la app de A en la consola; clients de tenants distintos | Todo 404 igual que inexistente; sin cruce de code/refresh/resource | Consola: GET, PATCH, secret, pause, DELETE, people y PATCH de persona -> **404** (idéntico a una app inexistente); B no ve la app de A en su lista. Code de C1 canjeado por C2 -> `invalid_grant`; refresh de C1 por C2 -> `invalid_grant`; B sin acceso a la app de A -> `access: denied`; `resource` ajeno -> `invalid_target` | PASA |
| SEC-T06 | Fanout cruzado de RT | (Realtime) | — | NO APLICA |
| SEC-T07 | Suspensión (`user:suspend` por `docker exec`) y bloqueo en una app (consola) | Sin authorization ni refresh nuevos; reactivar no revive | Suspender: refresh -> `invalid_grant`, cookie central -> 401, login -> 401 `INVALID_CREDENTIALS` (igual a credencial inválida); tras reactivar, refresh y sesión viejos siguen muertos. Bloquear: refresh -> `invalid_grant`, login -> `denied`/`blocked`; reactivar no revive el refresh. Access token: `exp - iat = 300`, `clockTolerance: 0` en Auth | PASA (Auth). Skew del consumer y lease de RT: NO APLICA |
| SEC-T08 | Reuso/vencimiento de tokens de un solo uso | Repetir no cambia estado | Code: 2º canje -> `invalid_grant` **y revoca los tokens del 1º**; code a los 62 s (TTL 60) -> `invalid_grant`; redirect distinta -> `invalid_grant`. Refresh: rota; reusar el viejo -> `invalid_grant`, revoca la familia (el nuevo también muere) y audita `auth.refresh.reuse_detected`. Interacción completada -> 404. Recuperación: el link anterior queda inválido al pedir otro; el vigente cambia la contraseña (204), reusarlo -> `RECOVERY_TOKEN_INVALID`, revoca refresh y cookie central; token inventado -> 400. Código de registro: 4 intentos fallidos lo agotan (`CODE_EXPIRED`, el real tampoco sirve después); reusarlo tras verificar o en otra interacción -> rechazo | PASA |
| SEC-T09 | 5 refresh concurrentes con el mismo token | A lo sumo uno gana; por contrato ("Reuse o carrera") se revoca la familia entera | 200 = 1, 400 = 4; el refresh del ganador después -> 400 | PASA |
| SEC-T10 | Tickets de RT concurrentes | (Realtime) | — | NO APLICA |
| SEC-T11 | Límites: body, cola de hashes, frenos | Rechazo documentado, sin 5xx | Body de 32768 B -> procesado (400 por email inválido); 32769 B -> 413; chunked de 40 KiB -> 413. 60 logins concurrentes -> 31×401 y 29×429 `RATE_LIMITED` con `Retry-After: 5`, ningún 5xx. Frenos por email: ver §4 | PASA (Auth). Memoria con telemetría: no medida. Partes de RT: NO APLICA |
| SEC-T12 | SSRF por issuer/discovery/request | Auth no hace fetch a URLs del request; issuer exacto | `request_uri` a 169.254.169.254 -> `request_uri_not_supported`; `request` con `alg: none` -> `request_not_supported`; discovery con `issuer` exacto y `request_uri_parameter_supported: false`; la consola rechaza `http:` fuera de `localhost` (`HTTPS_REQUIRED`). En `src/` no hay clientes HTTP salientes (solo SMTP) | PASA (Auth). Lado BFF: NO APLICA. Egress/DNS restringido: BLOQUEADO (servidor) |
| SEC-T13 | Proxy spoofing: directo y a través del edge | Solo el edge define esquema y host; cookies siempre Secure | **Directo, peer no confiable:** discovery, login y con XFP/XFH/XFF "correctos" falsos -> `403 UNTRUSTED_PEER`; `/livez` -> 200 (interno). **Emulando el edge** (IP 172.29.10.10, Caddy parado un momento): XFP `http` o ausente -> `400 INSECURE_TRANSPORT`; XFH `evil.example`, XFH doble, `Host: evil` -> `421 MISDIRECTED_REQUEST`; request-target absoluto (a evil o al issuer) -> 421; todo correcto -> 200. **Vía Caddy:** XFH, XFP, `Forwarded`, `X-Original-URL` falsos -> issuer exacto (Caddy los pisa o borra); `Host: auth.localhost:9999` -> 421; SNI ajeno -> error TLS; request-target absoluto -> Caddy lo normaliza (issuer exacto o 200 vacío); `/livez` absoluto -> 404. El link del mail de recuperación con XFH/Forwarded falsos usa `auth.localhost:8443`. Cookies de interacción y `__Host-nexo_session`: `Secure; HttpOnly; SameSite=Lax; Path=/`, sin `Domain` | PASA |
| SEC-T14 | Config ausente o mal formada | El arranque se detiene, nombra el campo y no repite el valor | Salen con 1 y nombran el campo: sin `OIDC_JWKS`, JWKS mal formado, RSA/RS256, `oct`/HS256, EC P-384, solo pública, issuer `http` en producción, `TRUSTED_PROXIES` `0.0.0.0/0` y `/8`, `HOST` público sin `TRUSTED_PROXIES`, sin `MAIL_DELIVERY` en producción, `live` sin credenciales ni TLS, `PII_HASH_KEY` y `OIDC_COOKIE_KEYS` cortas, `DATABASE_URL` mal formada. Ninguna salida repite el valor. Config válida con la DB caída -> sigue vivo (D1 de AUT-1). Dependencias: `pnpm audit --prod` da 4 moderadas (Auth) y 3 moderadas (Portal); ver O3 | PASA. CI con advisories: BLOQUEADO |
| SEC-T15 | Aislamiento del entorno y datos sintéticos | Demo sintética; secretos, DB y origen propios | Staging: issuer `https://auth.localhost:8443/oidc`, Postgres propio (`127.0.0.1:5439`, cluster aparte del de desarrollo), secretos frescos por `generate-env.ts` en cada `reset`, `nexo_auth_app` sin DDL. `MAIL_DELIVERY=sandbox`: un registro a `@gmail.com` responde 202 pero no sale ningún mail (`mail.suppressed` en el log, sin la dirección). Base: 4/4 emails en dominios reservados. El checklist de release existe como "Deuda conocida" en `docs/runbooks/deploy.md` | PASA parcial: no se comparó contra las claves de desarrollo (exige leer `.env`, bloqueado por el guard). Producción separada: BLOQUEADO |
| SEC-T16 | Restore de ensayo (`pnpm test:drill`) | Nada previo al backup autentica tras reabrir | 4/4 tests en 26,5 s: backup real (AC1/AC5), otra clave o un byte alterado abortan sin crear la base (AC1/AC2), restore aislado sin tocar el origen (AC3), **reabierta como `nexo_auth_app`, nada previo al backup da acceso y la reconciliación cierra lo posterior (AC5)** | PASA. Backup programado, copia fuera del host y backup de las signing keys en un gestor de secretos: BLOQUEADO (servidor) |

## 3. Controles adicionales del MVP

| Control | Resultado | Estado |
|---|---|---|
| CSP del Portal | `default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'`, scripts por hash, en `/`, `/login`, `/registro`, `/recuperar`, `/cuenta`, `/salir`, `/sesion-cerrada` | PASA |
| HSTS | Presente en todo el sitio, pero `max-age=0` en staging (por diseño: `HSTS_MAX_AGE=0`) | PASA en staging; valor de producción BLOQUEADO |
| frame-ancestors / XFO / nosniff | En el Portal sí. En las respuestas de Auth (`/oidc/*`, `/v1/*`) no hay ninguna de las tres | Hallazgo B1 (corregido: ver B1) |
| CSRF (Origin) | 8 mutaciones POST del Portal y la consola, más PATCH/DELETE/POST de la consola: sin Origin, `null`, ajeno, `https://auth.localhost` (sin puerto), `http://`, sufijo `.evil.example` y `text/plain` cross-site -> **403** en todos los casos | PASA |
| Open redirect `redirect_uri` | 10 variantes (dominio ajeno, barra final, query, fragmento, otro puerto, mayúsculas, https, userinfo `@`, `../`, `javascript:`) y sin `redirect_uri` -> 400 sin redirigir; `response_type=token` -> `unsupported_response_type` a la URI registrada | PASA |
| Open redirect `post_logout_redirect_uri` | No registrada, otra ruta del mismo origen, `//evil` -> 400 | PASA |
| Open redirect `homeUrl` / `desde` | `desde` con `//evil`, `https://evil`, `javascript:`, `../` o `<script>` no aparece en la página (`desdeSeguro`). La consola ignora `redirect`, `return_to` y `Referer`. `homeUrl` se valida (CHECK en la base, `parseConsoleUrl`) | PASA |
| Enumeración por respuesta | Login: 401 idéntico (existente, inexistente, en mayúsculas). Registro: 202 idéntico. Recuperación: 202 idéntico | PASA |
| Enumeración por tiempo | Login, 24 pares intercalados: Δp50 = 1 ms (dummy hash). Registro, 10 pares: Δp50 = 4 ms. Recuperación, 10 pares: Δp50 = 0 ms con piso de 300 ms (min 308 ms en ambos) | PASA |
| 429 por email | Login: 5×401 y luego 429 (`Retry-After: 180`); la contraseña correcta también 429; otro email sigue en 401; un email inexistente se frena igual. Registro: 202 y luego 429 (el reenvío tiene espera de 60 s, más estricto que 3/15 min). Recuperación: freno silencioso (3×202, 1 solo mail) | PASA |
| 429 por IP | En staging no se puede demostrar: compose sube los límites por IP a 100000 porque todo entra por el gateway. Cubierto por tests que pasaron (657/657): `AUT-8-AC3` (31.º login de una IP -> 429), `AUT-8-AC8` (request 301 por minuto -> 429), `AUT-29-AC5` (4.º pedido de recuperación y 31.º check por IP -> 429), `AUT-13-AC6` (frena por la IP real detrás del proxy) | PASA por test; en staging BLOQUEADO por config |
| Fijación de sesión | Cookie elegida por el atacante: tras el login la cookie es otra y la elegida no autentica (401). Cookie válida de A plantada + login de B con `prompt=login`: la librería cierra la sesión de A (`/oidc/session/end/confirm`), emite otra y la copia de A queda inválida | PASA |
| Robo de sesión | `__Host-` + Secure + HttpOnly + SameSite=Lax. Copia de la cookie tras el logout de la consola -> 401. Tras recuperar la contraseña o suspender -> 401 | PASA |
| PKCE obligatorio | Sin `code_challenge` -> `invalid_request` ("requires PKCE"); `plain` -> `invalid_request`; verifier incorrecto o ausente -> `invalid_grant` | PASA (ver O1) |
| TLS del edge | TLS 1.0 y 1.1 rechazados por el servidor (alerta `protocol_version`, con el cliente forzado a ofrecerlos); 1.2 y 1.3 aceptados | PASA |
| Secretos en la imagen | `pnpm verify`: usuario `node` y HEALTHCHECK OK; contenido sin archivos de entorno, tests, docs ni devDependencies OK; sin `OIDC_JWKS` sale con 1 sin eco OK. `docker history` sin secretos; la imagen solo define `PATH`, `NODE_VERSION`, `YARN_VERSION` y `NODE_ENV` (Portal: más `HOST` y `PORT`). El contenedor del Portal no recibe ninguna variable secreta | PASA |
| Permisos de `nexo_auth_app` | Denegados: CREATE TABLE/INDEX/FUNCTION/SCHEMA/EXTENSION/ROLE/DATABASE, ALTER TABLE/ROLE/DATABASE, DROP, TRUNCATE, `SET ROLE` al dueño o al superusuario, GRANT, `COPY TO PROGRAM`, `pg_read_file`. UPDATE de `audit_events` -> "append-only". Sin atributos (`super`, `createrole`, `createdb`, `bypassrls` = f), sin pertenencia a otros roles; tablas y esquema de `nexo_auth_owner`. TCP sin contraseña -> rechazo. Permitidos de más: DELETE en `audit_events` y DML en `pgmigrations` | PASA con hallazgos B2 y B3 |
| Revocación tras restore | `pnpm test:drill` 4/4 (ver SEC-T16) | PASA |

## 4. Hallazgos

No hay CRÍTICOS, ALTOS ni MEDIOS.

### B1 (BAJA): las respuestas de Auth no tienen anti-framing ni `nosniff`

- **Estado: CORREGIDO** (rama `fix/AUT-hardening-seguridad`). `ops/staging/Caddyfile`, `handle @auth`: `header ?X-Content-Type-Options`, `?X-Frame-Options` y `?Content-Security-Policy "frame-ancestors 'none'"`; el mismo archivo es la plantilla de producción. Caso nuevo en `ops/staging/smoke.ts`. Verificado con curl contra el staging reconstruido en `/oidc/.well-known/...`, `/oidc/auth` (400 HTML) y `/v1/...`; el Portal conserva su CSP completa.

- **Evidencia:** `t01` y `t11`. Las páginas de error HTML de `oidc-provider` (`/oidc/auth` con `redirect_uri` inválida -> `400 text/html`) y el
  formulario que se envía solo al cambiar de cuenta (`/oidc/auth/<uid>` -> `/oidc/session/end/confirm`) salen sin CSP, sin
  `X-Frame-Options` y sin `X-Content-Type-Options`. Los JSON de `/v1/*` tampoco llevan `nosniff`. No se encontró reflejo ejecutable
  (`<script>` e `<img onerror>` salen escapados).
- **Causa probable:** `ops/staging/Caddyfile:51-58`: el `handle @auth` solo hace `reverse_proxy`; las cabeceras de defensa (`:61-64`) están
  únicamente en el `handle` del Portal.
- **Impacto:** clickjacking de páginas de Auth, muy acotado: el formulario de logout exige las cookies de interacción de la víctima y su
  `xsrf`, y las páginas de error no tienen acciones.
- **Corrección sugerida:** dentro de `handle @auth`, sumar `header ?X-Content-Type-Options nosniff`, `header ?X-Frame-Options DENY` y
  `header ?Content-Security-Policy "frame-ancestors 'none'"` (con `?` no pisan lo que ponga Auth). Agregar el caso al smoke.

### B2 (BAJA): el rol de la app puede borrar auditoría

- **Estado: CORREGIDO.** Migración `1796320143294_audit-purge-function.sql`: función `purge_audit_events(p_before, p_limit)` del dueño, `SECURITY DEFINER`, `search_path` fijo, con piso FIJO de 7 días calculado con el reloj de la base (el llamador no puede borrar los últimos 7 días; la retención real la decide el llamador, así que la app puede borrar los días 8 a 90); `EXECUTE` fuera de PUBLIC y solo para la app; `DELETE` revocado a la app en la migración y en `ops/db/grants.sql`; `runCleanup` la usa para `audit_events`. Tests: `test/db/db-roles.test.ts` (`AUT-HARD-B2`).

- **Evidencia:** `t07`: `DELETE FROM audit_events` como `nexo_auth_app` -> permitido (UPDATE sí está bloqueado por el trigger).
- **Causa:** `ops/db/grants.sql:18` y `:22` dan `DELETE` sobre todas las tablas, y `runCleanup` necesita borrar la auditoría vencida
  (`src/ops/cleanup.ts:43`). "Append-only" hoy significa "no se edita", no "no se borra".
- **Impacto:** con la credencial de la app comprometida (que ya es un incidente grave) se puede borrar el rastro de auditoría, incluidos los
  eventos recientes. Debilita la reconciliación post-restore (SEC-11), que se apoya en la auditoría.
- **Corrección sugerida:** un trigger `BEFORE DELETE` que rechace filas con `occurred_at` más nuevo que la retención mínima (por ejemplo
  90 días), o mover la purga de `audit_events` a una función `SECURITY DEFINER` del dueño que solo borre vencidos y hacer `REVOKE DELETE`
  a la app. Con el espejo de auditoría en el log (AUT-31) ya hay una copia externa; conviene que esa copia salga del host al subir.

### B3 (BAJA): el rol de la app tiene DML sobre `pgmigrations`

- **Estado: CORREGIDO.** `REVOKE INSERT, UPDATE, DELETE ON pgmigrations` en la misma migración (grants.sql corre antes de migrar y no alcanza una tabla que aún no existe), en `ops/db/grants.sql` (condicional, para re-corridas) y en `ops/backup/restore.ts` (se reaplica `grants.sql` tras `pg_restore --no-privileges`). La app conserva `SELECT` y `/readyz` da 200. Tests: `test/db/db-roles.test.ts` (`AUT-HARD-B3`).

- **Evidencia:** `t07`: `DELETE FROM pgmigrations` como `nexo_auth_app` -> permitido.
- **Causa:** `ops/db/grants.sql:18` (default privileges) y `:22` (`ON ALL TABLES`) incluyen la tabla del historial de migraciones. El
  servicio solo la lee (`src/observability/health.ts:25`).
- **Impacto:** con la credencial de la app se puede dejar `/readyz` en 503 (denegación de servicio) o confundir al próximo `db:migrate:deploy`.
- **Corrección sugerida:** en `grants.sql`, después de los GRANT: `REVOKE INSERT, UPDATE, DELETE ON pgmigrations FROM :"app";` (y lo mismo
  en el drill, que reaplica `grants.sql`).

### B4 (BAJA): los frenos por IP no se pueden verificar en el staging

- **Estado: documentado.** `docs/runbooks/deploy.md` (tabla de variables y smoke posterior, sección e): los `*_IP_LIMIT` de producción no usan los valores del staging y el smoke incluye un 429 por IP. Queda pendiente (no pedido) el aviso de `loadConfig`.

- **Evidencia:** `ops/staging/compose.yaml` (`x-auth-env`) sube `LOGIN_IP_LIMIT`, `SIGNUP_*_IP_LIMIT`, `RECOVERY_*_IP_LIMIT` y
  `REQUEST_LIMIT_PER_MIN` a 100000. Es una decisión documentada (todo entra por el gateway), pero el staging no ejerce la configuración de
  producción en este punto y un `.env` de producción copiado del staging dejaría los frenos apagados.
- **Corrección sugerida:** que el smoke de producción (runbook, sección e) incluya un 429 por IP real, y que `loadConfig` avise (warn) si
  `NODE_ENV=production`, `MAIL_DELIVERY=live` y algún límite por IP supera, por ejemplo, 10 veces su default.

### Observaciones (sin severidad)

- **O1. PKCE:** un canje con `code_verifier` incorrecto no consume el code; después el verifier correcto canjea (200). Es el comportamiento de
  `oidc-provider` y no es explotable sin el verifier, pero se podría quemar el code al primer fallo.
- **O2. Caddy y hosts desconocidos:** con `Host: evil.example` (y SNI correcto) Caddy responde `200` con body vacío. No sirve contenido ni
  arma URLs; un `421` o un `404` explícito sería más claro.
- **O3. Dependencias:** `pnpm audit --prod` de Auth: 4 moderadas en `node-pg-migrate > glob > minimatch` (GHSA-g3hv-75wg-m249,
  GHSA-qxr8-q827-836c, GHSA-c859-jr93-m5j4, GHSA-c6wh-w8c3-cv3g); solo corren en el one-shot de migrar, con patrones fijos. Portal: 3
  moderadas en `css-what`. Ninguna se alcanza con input de usuario; actualizarlas cuando haya versión de `node-pg-migrate` con `glob >= 14.0.6`.
- **O4. Fixtures con dominios no reservados:** `e2e/helpers.ts:7` y las maquetas de `docs/diseno/` del Portal usan
  `lucia.fernandez@estudio-norte.com.ar`, y varios tests de Auth usan `gmail.com`, `x.com` o `empresa.com`. Hoy no salen mails (mocks y
  guard de sandbox), pero para SEC-T15 conviene usar solo `example.com`/`.test`.
- **O5. `pnpm verify` en un worktree sin `.env`:** falla en `test` y en el drill por falta de `TEST_DATABASE_URL` (no es un bug del
  producto). Con `TEST_DATABASE_URL` exportada desde `.env.example`, `pnpm test` da 657/657 y `pnpm test:drill` 4/4.

## 5. Qué queda bloqueado hasta el servidor real

| Pendiente | Por qué no se puede probar en local |
|---|---|
| Certificado público ACME y cadena válida, HSTS `max-age=31536000` (considerar `includeSubDomains`) | Requieren dominio y DNS reales; el staging usa la CA interna y `HSTS_MAX_AGE=0` |
| `MAIL_DELIVERY=live` con STARTTLS/TLS >= 1.2 contra HostGator, SPF/DKIM/DMARC | Requiere el SMTP y el DNS reales |
| IP real auditada detrás del edge (runbook e) y 429 por IP con tráfico real | En local todo entra por el gateway de Docker |
| Egress y DNS restringidos (SEC-T12) y firewall de 80/443 | Dependen del host |
| CI remoto con gitleaks, `pnpm audit`/advisories y Trivy (SEC-T01/T14) | No hay remoto; hoy el gate es `pnpm verify` |
| Backup programado, copia fuera del host y backup de signing keys en gestor de secretos (SEC-T16 en producción) | Requiere el servidor y el gestor de secretos |
| Separación staging/producción con claves distintas (SEC-T15) | Producción no existe; además comparar con desarrollo exige leer `.env` (bloqueado por el guard) |
| SEC-T04, T06, T10 y las partes de RT de T03, T07 y T11 | Pertenecen a `nexo-realtime-service`, fuera de este staging |

## 6. Ejecuciones que respaldan el informe

| Comando | Resultado |
|---|---|
| `pnpm staging:smoke` | 9/9 ok |
| `pnpm verify` | typecheck, lint, imagen (3 chequeos), gitleaks y `pnpm audit --prod` OK; `test` y drill fallaron solo por falta de `TEST_DATABASE_URL` en el worktree (O5) |
| `TEST_DATABASE_URL=<la de .env.example> pnpm test` | 91 archivos, 657/657 |
| `TEST_DATABASE_URL=<la de .env.example> pnpm test:drill` | 1 archivo, 4/4 (26,5 s) |
| `t01`..`t11` | 103 registros en `results.jsonl`: todos PASA salvo los informativos (O1, O2), los de B1 (`OBS`) y dos registros del primer intento descartados por bugs del script (Origin por defecto en `postJson` y un timeout de 4 s en `t09`), corregidos y vueltos a correr |

El staging queda arriba con los datos sintéticos de la prueba (personas `sec-*@example.test` y dos apps `SecApp*`);
`node ops/staging/cli.ts reset` lo deja limpio.
