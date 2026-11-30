# AUT-8 · El login no delata cuentas y frena los intentos (lado servicio)

<!-- Issue detallado de la tarjeta de Brújula AUT-8. No es una spec del pipeline (va después del MVP). Fecha: 2026-11-29.
Rama: feat/S0-cimientos. Parte del código de AUT-6 (9775d31) y de su sección "Obligaciones para AUT-8".
Revisión 2 tras CHANGES REQUIRED (I1-I4, R1-R4, M2-M6 y opcionales); freno por email: opción A. -->

**Sprint:** S1 · **Lo implementa:** back-bd (tests primero; lee `backend-architecture-standards.md`, `database-architecture-standards.md` y
`operability-standards.md` §1). **Trazabilidad:** FR-04, FR-13 · AC7, AC14, AC15 (AUTH-MVP-001) · `architecture-mvp.md` (hooks y límites:
login 30/IP y 5/email cada 15 min, hash 4 + cola 16) · `mvp-contracts.md` (envelope, "Throttled: 429 + `Retry-After`") · `data-model-mvp.md`
(`audit_events`) · AUT-6 "Obligaciones para AUT-8" · AUT-4 (Caddyfile) · AUP-3 T6 (el Portal ya consume el 429) · AUT-13 (exposición).
**Commits:** los agentes no commitean. Todo queda en el árbol de `feat/S0-cimientos` y se avisa; commitea Juan.

## Objetivo

Que nadie pueda saber si un email tiene cuenta ni probar contraseñas sin límite. `POST /v1/portal/sessions` frena por email normalizado y por
IP antes de calcular cualquier hash, responde el mismo 429 para cuentas existentes e inexistentes, acota los hashes Argon2 simultáneos y deja
cada intento en `audit_events` sin la contraseña. Todo con tests contra PostgreSQL real.

## Qué ya está (AUT-6) y qué falta

- **Está:** 401 `INVALID_CREDENTIALS` único para email inexistente, password incorrecto, user suspendido y sin credencial; una sola
  verificación Argon2id en los cuatro (hash dummy, `authenticate.ts`); test con espía (`oidc-login.test.ts`, AUT-6-AC5). Logger con redacción
  de `password`, cookies y `authorization`; la URL se loguea sin query.
- **Falta:** medir el timing (hoy solo se cuenta la llamada); rate limit por email e IP; límite de concurrencia de Argon2; auditoría (la tabla
  `audit_events` no existe: ninguna migración la crea); un freno grueso por IP en `onRequest` que cubra `/oidc/*`.

## Alcance

**Adentro:** `src/security/throttle.ts` (GCRA sobre PostgreSQL), `src/security/client-ip.ts`, `src/identity/hash-limiter.ts`,
`src/audit/audit-events.ts`; migraciones `login-throttle` y `audit-events`; cambios en `authenticate.ts`, `password.ts`, `portal/routes.ts`,
`app.ts` y `shared/config.ts`; tests y docs.
**Fuera de alcance:** recovery e invitaciones (reusan el módulo en sus tarjetas); device cookies; el job de limpieza (S2); todo lo de AUT-13
(`TRUSTED_PROXIES`, levantar `HOST` solo loopback, HMAC de `emailHash`, devolver el token de IP en éxito, retención); métricas; la UI del 429.

## Decisiones técnicas (tomadas)

- **D1. El contador vive en PostgreSQL, con GCRA.** Tabla `login_throttle (scope text, key_hash bytea, tat timestamptz, PK (scope, key_hash))`,
  CHECK `scope IN ('login_email','login_ip')`, CHECK `octet_length(key_hash) = 32` (sin índice de `tat`: entra con el job de S2). GCRA
  (*generic cell rate algorithm*: el "leaky bucket" en una sola columna) guarda por clave el *theoretical arrival time*; con límite `L` y
  ventana `W`, cada intento suma `T = W/L`. Decisión y escritura en **un solo statement**, con el `tat` leído acotado a `now + W` (un `tat`
  inflado por un bug, un reloj adelantado o una config vieja no deja una clave frenada para siempre):
  `INSERT … ON CONFLICT (scope, key_hash) DO UPDATE SET tat = greatest(least(t.tat, $now + $W), $now) + $T
  WHERE greatest(least(t.tat, $now + $W), $now) + $T - $now <= $W RETURNING tat`. Sin fila devuelta = rechazado, y un `SELECT tat` da
  `Retry-After = ceil(least(tat, now + W) + T - W - now)`, entre 1 y `T`. `now` lo pone la app con `Date` (convención de AUT-6, testeable con
  fake timers). **Por qué:** con varios procesos el estado tiene que ser compartido y atómico; PostgreSQL ya está y el UPSERT condicional
  serializa por fila sin locks explícitos. En memoria se multiplica por N procesos y se resetea al reiniciar; Redis es una dependencia nueva
  sin caso actual; una tabla de intentos crece por intento; la ventana fija deja ráfagas de 2L en el borde. GCRA: una fila por clave.
- **D2. Claves y umbrales.** `login_email` = SHA-256 de `normalizeEmail(email)`, exista o no la cuenta (así el freno no enumera);
  `login_ip` = SHA-256 de la IP de D4 (IPv4 entera; IPv6 por prefijo /64, porque un host tiene millones de direcciones en su /64; IPv4
  mapeada `::ffff:a.b.c.d` como IPv4). Defaults de `architecture-mvp.md` (el "5 por email" que asumió el Portal coincide):
  email 5 / 900 s (`T` = 180 s), IP 30 / 900 s (`T` = 30 s). Config nueva en `loadConfig`: `LOGIN_EMAIL_LIMIT`, `LOGIN_IP_LIMIT`,
  `LOGIN_WINDOW_S` (enteros > 0; `W` ≤ 900 porque con `L` = 1 el `Retry-After` llega a `T = W` y el Portal topa la espera en 900 s).
  SHA-256 sin clave por ahora (el HMAC es de AUT-13): `user_emails` ya expone los emails reales a quien lee la base.
- **D3. Throttling, no lockout (opción A).** Nunca se bloquea una cuenta hasta que intervenga alguien: tras 5 fallos seguidos, 1 intento cada
  3 min. El `preHandler` consume IP y email **antes de cualquier hash y de buscar la interacción**: también un intento que después da 404
  gastó sus tokens. **Un login correcto no resetea nada**: un reset distinguiría "esta cuenta existe y acerté" de "no existe" (oráculo de
  existencia), y sin reset no hay carrera entre el `DELETE` y los intentos concurrentes. Orden: primero IP; si la IP rechaza, no se toca el
  email (un atacante frenado no sigue gastándole intentos a la víctima). Riesgos conocidos del MVP local: un atacante puede mantener frenada
  una cuenta ajena con 1 request cada 3 min (mitigación: device cookie, antes de exponer); y como en local todo llega por Caddy desde
  `127.0.0.1`, **el límite por IP es en la práctica global** (30 intentos cada 15 min entre todos); devolver el token de IP en éxito es de AUT-13.
- **D4. IP real.** `request.ip` de Fastify con `trustProxy: ['127.0.0.1','::1']` (ya está): `proxy-addr` toma el `X-Forwarded-For` de derecha a
  izquierda saltando las direcciones confiables, y Caddy lo **pisa** con la IP del peer (AUT-4). Desde loopback sin Caddy un proceso local puede
  falsear `X-Forwarded-For` y evadir solo el freno por IP: el de email no depende de la IP, y quien ya corre en el host no es el atacante que
  esto frena. **`HOST` solo loopback se mantiene hasta AUT-13** (`TRUSTED_PROXIES` y un `onRequest` que borre `X-Forwarded-*` de peers no
  confiables antes de Koa, que con `provider.proxy = true` confía en cualquier peer). Sin topología de deploy no hay cómo probarlo acá.
- **D5. Dónde corre cada freno.** Grueso por IP en `onRequest` (todas las rutas salvo `/livez` y `/readyz`, incluido `/oidc/*`): ventana fija
  de 60 s en memoria por proceso, 300 requests por IP (clave de D2), mapa acotado a 10 000 claves que expulsa la más vieja (rechazar al
  saturarse dejaría sin servicio a todos). Responde el 429 de D6 con `Retry-After` = segundos hasta el fin de su ventana (1-60). Es
  anti-flood, no anti-fuerza bruta: que se multiplique por procesos no importa y no vale un write por request. Login: `preHandler` de
  `POST /v1/portal/sessions` (después del Origin y del schema) con D1. `/oidc/token` no necesita freno propio: el secreto es SHA-256, no Argon2.
- **D6. Respuesta 429 única.** `Retry-After: <segundos enteros ≥ 1>` y `{error:{type:'rate_limit', code:'RATE_LIMITED', message:'Too many
  attempts', requestId}}` con `cache-control: no-store`; idéntica para IP o email, cuenta existente o no, cola de hashes llena (D7) y freno
  grueso (D5). Es lo que consume el Portal (AUP-3 T6: segundos, default 60, tope 900): **no cambia el contrato**. El 401 único no cambia.
- **D7. Concurrencia de Argon2: 3 en vuelo y cola de 16 por proceso.** Semáforo en `hash-limiter.ts` que envuelve **por fuera** de
  `hashPassword` y de `verifyPassword` (el `catch` de `verifyPassword` no se traga `HashCapacityError`), incluido el hash dummy. Cola llena →
  `HashCapacityError` → 429 de D6 con `Retry-After: 5`, sin auditar; **ese intento ya consumió sus tokens de IP y email** (el `preHandler`
  corrió antes), así un atacante no gana intentos gratis saturando la cola. **3 y no 4** (desvío de `architecture-mvp.md`): `@node-rs/argon2`
  corre en el threadpool de libuv, 4 hilos por defecto compartidos con `fs` y `dns`. Configurable (`HASH_CONCURRENCY`, `HASH_QUEUE`); se
  recalibra con el benchmark del paso 1. La cola no enumera: el camino dummy también hashea.
- **D8. Auditoría en `audit_events`** (de `data-model-mvp.md`): `id uuid uuidv7()`, `occurred_at timestamptz` (de la app), `action text`
  CHECK allowlist (`auth.login.succeeded`, `auth.login.failed`), `actor_user_id uuid NULL REFERENCES users ON DELETE RESTRICT` (los users no
  se borran físicamente: se suspenden), `tenant_id uuid NULL`, `request_id text NOT NULL`, `ip inet NULL`, `metadata jsonb NOT NULL` CHECK
  objeto y `octet_length(metadata::text) <= 2048`; índices `(occurred_at)` y `(actor_user_id, occurred_at)`; trigger que rechaza `UPDATE`
  (append-only; `DELETE` queda para la retención de AUT-13). Metadata: `emailHash` (el SHA-256 de D2) **solo si el email tiene forma de email**
  (`^[^@\s]+@[^@\s]+$`; si no, `null`, porque alguien que pegó la contraseña en el campo email no la deja hasheada), `clientId`, `reason`
  interno (`unknown_email|bad_password|suspended|no_credential`, nunca sale en la respuesta) y en éxito `access` (`granted|denied`). Nunca
  password, email en claro, cookie ni `interactionId`. `Authenticator` devuelve `{ ok: true, userId } | { ok: false, reason, userId? }` y la
  ruta mapea todo fallo al mismo 401. **Orden fijo:** `authenticate` → (fallo: insert → 401) → `authorizeClient` → insert →
  `finishLogin`/`denyInteraction`. Si el insert falla, 500 y la interacción queda sin resultado: sin auditoría no hay login (la causa es la
  base, no la cuenta: no enumera). Los 429 **no** se auditan (bajo ataque serían un write por request): log `warn` `login.throttled` con `scope`.
- **D9. Timing, una sola cola.** Además del espía, un test mide 30 rondas intercaladas de los cuatro casos de 401 con límites altos y exige
  `mediana(caso) >= 0.5 × mediana(bad_password)` para cada uno. Lo que importa es que ningún caso sea notoriamente **más rápido** (sin dummy,
  el inexistente tarda ~0 ms contra ~50 ms); una cota superior no detecta nada útil y vuelve flaky el test en CI.

## Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Benchmark y unit en rojo.** `test/unit/throttle-math.test.ts` (5 seguidos pasan, el 6.º da `Retry-After` 180; a +180 s pasa uno; redondeo;
   con un `tat` guardado de `now + 10 h`, el próximo intento a `now + W` pasa: prueba el `least` de D1), `client-ip.test.ts` (IPv4, IPv6 /64,
   mapeada), `hash-limiter.test.ts` (nunca más de 3 en vuelo; el 20.º simultáneo tira `HashCapacityError` y no da `false`; un rechazo libera el
   lugar), `config.test.ts` (defaults; `0`, negativas y `W > 900` rechazadas sin el valor en el error). Anotar cuánto tarda un `verifyPassword`.
2. Migraciones `login-throttle` y `audit-events` (`pnpm db:migrate:create`) y `test/db/security-schema.test.ts`: CHECKs con SQLSTATE y nombre
   de constraint, `UPDATE` de `audit_events` rechazado, `DELETE` de un user auditado rechazado (FK); `schema.test.ts` pasa a down x7.
3. **Harness:** sumar `login_throttle, audit_events` al `TRUNCATE` del `afterEach` de `test/db/oidc-login.test.ts:51` (hoy
   `oidc_payloads, sso_sessions`) y hacer lo mismo en los tests nuevos. No se resuelve subiendo los límites: AUT-6 corre con los defaults.
   Luego `test/db/login-throttle.test.ts` en rojo y `throttle.ts`, el `preHandler` y la ruta hasta verde.
4. `test/db/login-audit.test.ts` y `login-timing.test.ts` en rojo, luego `audit-events.ts` y el cambio de `Authenticator` hasta verde.
5. `test/integration/client-ip.test.ts` y el freno grueso de `onRequest` (D5).
6. Docs: `data-model-mvp.md` (`login_throttle`, columnas de `audit_events`), `architecture-mvp.md` (GCRA, hash 3 + cola 16 y el porqué),
   `mvp-contracts.md` (cuerpo exacto del 429), `.env.example`, `docs/CHANGELOG.md` y `CLAUDE.md`. Cambiar "hasta AUT-8" por "hasta AUT-13"
   en el comentario de `src/shared/config.ts:180`, en `CLAUDE.md` ("Estado del repo") y en lo que dejó AUT-6 (`docs/issues/AUT-6.md`, T10 y
   "Borde": con nota de que AUT-13 tomó esa parte).

## Criterios de verificación

Cada test lleva el ID en el nombre (`AUT-8-AC2: …`). Cada uno tiene que poder fallar: en Progreso se anota la mutación que lo rompió.
- **AC1** Unit del paso 1 en verde. Mutaciones: `T = W` en vez de `W/L`, o sin el `least`, rompen throttle-math; sin semáforo, hash-limiter.
- **AC2** Por email, con `Date` congelado (`vi.useFakeTimers({ toFake: ['Date'] })`): 5 POST con password incorrecto dan 401 y el 6.º da 429
  con `Retry-After: 180` y el envelope de D6, **sin** llamar a `verifyPassword` (espía); avanzando `Date` 180 s pasa uno más. El mismo recorrido
  con un email inexistente da los mismos status, headers y cuerpos (salvo `requestId`). `Usuario@Seed.test ` y `usuario@seed.test` comparten
  contador. Un login correcto en el medio no cambia el `tat` de la fila. Un POST con interacción inválida (404) también consume. Mutación: sin
  `normalizeEmail` en la clave, contando solo cuentas existentes o con reset en éxito, falla.
- **AC3** Por IP: 30 intentos con emails distintos desde `X-Forwarded-For: 203.0.113.7` (peer loopback) → el 31.º da 429; otra IP sigue en 401;
  dos IPv6 del mismo /64 comparten contador. Con la IP frenada, la fila `login_email` de la víctima no cambia (D3).
- **AC4** Varios procesos: dos `buildApp` con Pools propios sobre la misma base y 12 POST concurrentes al mismo email → exactamente 5 llegan a
  `verifyPassword` y 7 dan 429. Mutación: leer y escribir en dos statements sin lock deja pasar más de 5.
- **AC5** Concurrencia de hash: con `verifyPassword` frenado por una barrera, 3 en vuelo, 16 en cola y el siguiente da 429 `RATE_LIMITED` con
  `Retry-After: 5`, sin fila de auditoría y con su `tat` de IP y email ya avanzado; al soltar la barrera los 19 terminan.
- **AC6** Auditoría: cada 401 deja una fila `auth.login.failed` con `request_id` = `X-Request-Id`, `ip` = la de D4, `reason` y `emailHash`
  correctos y `actor_user_id` solo si el email existe; un "email" sin `@` deja `emailHash: null`; el 200 deja `auth.login.succeeded` con
  `access`; un 429 no deja fila. Ninguna columna contiene la password, el email en claro ni el `interactionId`. Insert fallido (inyectado) en
  el camino correcto → 500 `INTERNAL_ERROR` sin `continuation`, y después un `GET /oidc/auth/<uid>` no emite code ni deja fila en `sso_sessions`.
- **AC7** Timing (D9) en verde; mutación: sin hash dummy falla. El espía de AUT-6-AC5 sigue verde.
- **AC8** IP: con peer loopback, `request.ip` = último `X-Forwarded-For`; con peer no loopback (`inject` con `remoteAddress: '192.0.2.1'`) se
  ignora el header. `loadConfig` sigue rechazando `HOST=0.0.0.0`. Freno grueso: la request 301 de una IP en la misma ventana da 429 con el cuerpo
  exacto de D6 y `Retry-After` entre 1 y 60, tanto en `POST /oidc/token` como en `GET /oidc/auth`; `/readyz` nunca.
- **AC9** Logs capturados de AC2-AC6 sin password, email en claro, `emailHash` ni `interactionId` (AC15 de la spec).

```sh
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" db:up
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" test:unit                          # AC1
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" exec vitest run --project db test/db/login-throttle.test.ts test/db/login-audit.test.ts test/db/login-timing.test.ts test/db/security-schema.test.ts
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" test                               # todo, AUT-6 incluido
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" typecheck
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" lint
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" proxy:test
```
Manual (Juan, stack arriba): 6 logins fallidos desde el Portal por `https://auth.localhost` muestran "demasiados intentos" y el form vuelve solo.

## Obligaciones para otras tarjetas

- **AUP-3 (Portal):** nada que cambiar. El 429 llega como asumió (segundos enteros, 1-900, `RATE_LIMITED`); el "5 por email" coincide.
- **AUT-13 (exponer Auth, CRÍTICO antes de salir de loopback):** `TRUSTED_PROXIES` y borrado de `X-Forwarded-*` de peers no confiables antes de
  levantar `HOST`; HMAC de `emailHash` y de las claves de D2; devolver el token de IP en éxito (hoy el límite por IP es global en local);
  retención de `audit_events` (IP y emailHash son datos personales); con un proxy distinto de Caddy, verificar que pise `X-Forwarded-For`.
- **Antes de exposición pública (IMPORTANTE):** device cookie (OWASP) para que un atacante no frene a la víctima (D3); recalibrar límites y
  `HASH_CONCURRENCY` con benchmark del host real.
- **S2, job de limpieza:** sumar `login_throttle WHERE tat < now()` al job de `expires_at`, con su índice de `tat`.
- **Recovery e invitaciones:** reusar `throttle.ts` con scopes nuevos (3/IP/h y 1/email/h; 30/IP y 5/token hash cada 15 min), ampliando el CHECK.
- **AUT-7 y suspensión:** auditar sus decisiones con `audit-events.ts` y ampliar el CHECK de `action`; no crear otra tabla.
- **BRU-25:** el BFF canjea desde una sola IP: queda dentro del freno grueso de 300/min; si la demo lo supera, se sube por config.

## Decisiones para Juan

Ninguna abierta. Freno por email: **opción A** (tras 5 fallos, 1 intento cada 3 min), tomada como default; si Juan prefiere la ventana fija
(esperar hasta 15 min y volver a tener 5), es otra fórmula en `throttle.ts`, sin migración. Sin reset en éxito: decidido por seguridad (D3).

## Progreso

- 2026-11-29: issue armado; revisión 2 con las correcciones de la revisión. Pendiente de implementación.
- 2026-11-30: implementado por back-bd, sin commits (los hace Juan). Pasos 1-6 hechos; AC1-AC9 en verde. `pnpm test` 27 archivos / 170 tests, dos
  corridas seguidas verdes; typecheck, lint y `proxy:test` (21/21) verdes.
- Mutaciones (cada una hizo fallar su test y se restauró): `T = W` (throttle-math, 6 tests); sin `least` (throttle-math); sin semáforo (hash-limiter, 3);
  sin `normalizeEmail` en la clave (AC2 "comparten contador"); reset del contador en éxito (AC2 "login correcto"); consume en dos statements
  sin atomicidad (AC4: 10 pasaron en vez de 5); sin hash dummy (AC7: mediana unknown 21 ms vs bad_password 43 ms, y AUT-6-AC5 del espía); sin
  persistir el recorte del `tat` inflado (AC2 "tat inflado").
- Medición: una verificación Argon2id tarda ~25-45 ms en esta máquina (con el HTTP y la base, mediana de `bad_password` ~43 ms).

### Desvíos respecto del issue

- **D1, `least` solo al leer no alcanza.** Con el SQL literal de D1 un `tat` inflado a `now + 10 h` sigue rechazando hasta que `now` lo alcance (el tope
  `now + W` se corre con `now`), así que el test "a `now + W` pasa" del paso 1 no se cumplía. Se agregó: ante un rechazo con `tat > now + W`, un
  `UPDATE ... WHERE tat > now + W` lo recorta a `now + W` (solo baja, no pisa intentos concurrentes). `gcra()` puro devuelve el `tat` a persistir
  también en el rechazo. El UPSERT de decisión queda tal cual.
- **Config extra:** `REQUEST_LIMIT_PER_MIN` (default 300) para el freno grueso (el issue dice "se sube por config" pero no la nombra). `HASH_QUEUE` admite 0.
- **Archivos nuevos no listados:** `src/security/flood-limit.ts` (freno grueso de D5) y `emailDigest`/`auditEmailHash` en `identity/email.ts`.
  `password.ts` no cambió: el semáforo envuelve desde `authenticate.ts`, por fuera de `verifyPassword`.
- **Migraciones creadas a mano** (`1795798773005_login-throttle.sql`, `...006_audit-events.sql`): `db:migrate:create` lee el archivo de entorno local.
- **Tests de AUT-6 tocados por necesidad:** `authenticate.test.ts` (ahora devuelve `{ok:false, reason}`), `oidc-schema.test.ts` (`down` 4: las 2 migraciones
  nuevas van encima de las suyas) y `schema.test.ts` (down x7), además del `TRUNCATE` del `afterEach` pedido.
- `audit_events.tenant_id` se completa en el éxito (el de `authorizeClient`); en fallos queda null. Lo hace D8 posible sin cambiar el contrato.
- El umbral de D9 (0.5x) discrimina poco acá: sin dummy la mediana cae a 0.48x, justo debajo. El espía de AUT-6-AC5 detecta la falta del dummy de forma
  determinista; el test de timing es la red secundaria.
- Contrato del 429 verificado contra `nexo-auth-portal/src/login/api.ts` y `retry-after.ts`: status 429, `Retry-After` en segundos enteros (tope 900, mínimo 1),
  coincide; el Portal no necesita cambios.
- Falta (de Juan): la prueba manual por `https://auth.localhost` y el commit.
