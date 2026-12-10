# AUT-13 · Exponer Auth fuera de la máquina: proxy confiable, `HOST` y modo expuesto

<!-- Issue de la tanda "Auth listo para producción" (código provisorio, decisión de Juan del 2026-12-10). No es una spec del
pipeline. Fecha: 2026-12-10. Rama: feat/AUT-13-proxy-confiable, sacada de `dev`. Decisión: ADR AUTH-013 (nuevo, d1 a d7).
Orquestado por Opus. -->

**Sprint:** a definir (tanda producción) · **Lo implementa:** back. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`docs/adr/AUTH-013-trusted-proxy-exposure.md`, `docs/issues/AUT-8.md` (D2, D4, D5), `ops/local-proxy/README.md` y
`nexo-architecture/docs/security-model.md` (SEC-08). Estándares: `~/.claude/standards/backend-architecture-standards.md`
(Seguridad backend) y `operability-standards.md` (Configuración y secretos, Seguridad operativa).
**Trazabilidad:** SEC-08 / SEC-T13 · NFR-01 · AUTH-009 d4 · AUTH-013.
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** primero de la tanda. **Bloquea a** AUT-30 (sin esto el contenedor no puede escuchar en `0.0.0.0`). Se puede
hacer en paralelo con AUT-29 (worktree): los dos tocan `src/shared/config.ts`, `src/app.ts`, `.env.example`,
`CHANGELOG.md` y `CLAUDE.md`, con conflictos solo textuales. Se mergea antes que AUT-29.

---

## 🎯 Objetivo

Que Auth pueda escuchar en una interfaz que no es loopback (un contenedor, otra máquina) detrás del edge, sin que un
cliente pueda falsear el esquema, el host ni su IP, y con las cookies siempre `Secure` fuera de local.

**Qué hay hoy (verificado en `dev`):**

- `HOST` solo acepta `127.0.0.1`, `::1` o `localhost` (`src/shared/config.ts:129`, rechazo en `:278-282`) porque Koa con
  `provider.proxy = true` (`src/oidc/index.ts:358`) le cree `X-Forwarded-Proto/Host` a cualquier peer.
- `ctx.secure` (de `X-Forwarded-Proto`) decide si la librería marca las cookies `Secure`
  (`node_modules/oidc-provider/lib/helpers/oidc_context.js:40`, `lib/models/session.js:53`); la cookie central es
  `__Host-nexo_session` (`src/oidc/index.ts:275`) y sus opciones no fijan `secure` (`:91`). `urlFor` usa `ctx.href`
  (`oidc_context.js:83`), que toma `X-Forwarded-Host`.
- Fastify confía solo en loopback, con la lista fija `trustProxy: ['127.0.0.1', '::1']` (`src/app.ts:56`); la IP de
  frenos y auditoría es `request.ip`, copiada a `clientIp` para la librería (`src/app.ts:69-76`). La usan el freno grueso
  (`src/app.ts:78-86`), el login (`src/portal/routes.ts:157-165`) y el registro (`src/signup/routes.ts:53-54`).
- `OIDC_ISSUER` admite `http` solo a loopback y nunca en producción (`src/shared/config.ts:132-151`). El Origin de las
  mutaciones se compara contra el issuer de la config (`src/portal/routes.ts:52-58`), no contra encabezados.
- Varios issues dejaron trabajo "para AUT-13": el triage está en AUTH-013 d7. Este issue toma solo lo del proxy; HMAC,
  retención y limpieza van a AUT-32.

## 📜 Contrato (cambios aditivos)

Config nueva y cambiada (`loadConfig`, `.env.example`):

| Variable | Regla | Default |
|---|---|---|
| `HOST` | IP literal (v4 o v6, incluidas `0.0.0.0` y `::`) o `localhost`; un nombre de host da error | `127.0.0.1` |
| `TRUSTED_PROXIES` | Lista separada por coma de IPs o CIDR. Rechaza vacío, nombres, `0.0.0.0/0`, `::/0`, prefijos < /16 (v4) o < /48 (v6). **Obligatoria si `HOST` no es loopback** | `127.0.0.1,::1` |
| `OIDC_ISSUER` | Además de lo de hoy: `https` obligatorio en modo `proxied` | — |

`AuthConfig` suma `exposure: 'loopback' | 'proxied'` (`proxied` si `HOST` no es loopback o `NODE_ENV=production`) y
`trustedProxies` (la regla parseada). Los errores nombran el campo, nunca el valor.

Respuestas nuevas, solo en modo `proxied` y fuera de `/livez` y `/readyz` (envelope de `mvp-contracts.md`, `no-store`):

```jsonc
// peer del socket fuera de TRUSTED_PROXIES
403 { "error": { "type": "authorization_error", "code": "UNTRUSTED_PEER", "message": "Forbidden", "requestId": "…" } }
// X-Forwarded-Proto ausente o distinto de exactamente "https"
400 { "error": { "type": "validation_error", "code": "INSECURE_TRANSPORT", "message": "HTTPS required", "requestId": "…" } }
// host efectivo (X-Forwarded-Host, o Host si no viene) distinto del host del issuer, o con varios valores
421 { "error": { "type": "validation_error", "code": "MISDIRECTED_REQUEST", "message": "Misdirected request", "requestId": "…" } }
```

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **`src/security/trusted-proxies.ts`**: `parseTrustedProxies(value): { matcher } \| { error }` con `node:net` `BlockList` (`addAddress`/`addSubnet`, normaliza la IPv4 mapeada `::ffff:a.b.c.d` a `a.b.c.d` antes de consultar, como `ipKey`; una dirección `undefined` o vacía es **no confiable**). `isTrusted(addr)` es la ÚNICA regla: se pasa a Fastify como `trustProxy: (addr) => isTrusted(addr)` y la usa el guard de D3. Sin dependencias nuevas. | AUTH-013 d2: una sola lista; Fastify acepta una función de confianza por salto. |
| D2 | **`loadConfig`**: reemplaza `BIND_HOSTS` por `isIP(host) !== 0 \|\| host === 'localhost'`; calcula `exposure`; si `HOST` no es loopback y `TRUSTED_PROXIES` no está en el entorno → `/TRUSTED_PROXIES: required when HOST is not loopback`; en `proxied`, `checkIssuer` exige `https` (`/OIDC_ISSUER: must use https when exposed`). | AUTH-013 d3: obligar a escribir la lista evita exponer con una que nadie pensó. |
| D3 | **Guard de proxy** (`src/security/proxy-guard.ts`, primer `onRequest` de `buildApp`, antes del que copia `clientIp` y antes de middie): (a) peer = `request.raw.socket.remoteAddress` (`undefined` = no confiable); si no es confiable, borra de `request.raw.headers` `forwarded`, `x-forwarded-for`, `x-forwarded-proto`, `x-forwarded-host`, `x-forwarded-port`, `x-forwarded-prefix` y `x-real-ip`; (b) en `proxied` y fuera de `/livez`/`/readyz`: las tres respuestas del contrato, en ese orden. El host del issuer es `new URL(issuer).host` (con puerto si no es el default) y el host efectivo se compara **en minúsculas** (`AUTH.localhost:8443` vale). | AUTH-013 d4. Validar `X-Forwarded-Host` (lo que usa Koa) y no solo `Host`. |
| D4 | **Cookies:** sin código nuevo. En `proxied` todo pedido que llega a Koa trae `X-Forwarded-Proto: https` de un peer confiable, así `ctx.secure` es verdadero y la librería marca `Secure` (también el borrado de `endCentralSession`, `src/oidc/index.ts:492`, que usa `ctx.cookies` del contexto de la librería). Los tests lo prueban. | No parchear el contexto de Koa. |
| D5 | **IP real:** no cambian `ipKey`, `auditIp` ni sus llamadores. Con la función de D1, `request.ip` es la dirección más a la derecha de `X-Forwarded-For` que no es un proxy confiable. Se borra el comentario de `src/app.ts:55` y el de `src/shared/config.ts:280`. | AUTH-013 d5. |
| D6 | **Docs:** `CLAUDE.md` (quitar "`HOST` solo loopback hasta AUT-13" y la serie de ADRs "hoy `AUTH-001` a `AUTH-011`" → hasta `AUTH-013`), `.env.example` (`HOST`, `TRUSTED_PROXIES` con propósito y ejemplo `172.29.10.10`), `docs/architecture-mvp.md` (sección de borde/topología: modo expuesto y contrato del edge de AUTH-013 d6), `docs/api/mvp-contracts.md` (las tres respuestas y "los consumidores usan la URL pública del issuer"), `ops/local-proxy/README.md` (sección "Fuera de alcance": `trustProxy` ya no es fijo). | El contrato vive en el repo. |

## 🚫 Fuera de alcance

- Dockerfile, compose de staging y Caddyfile de producción (AUT-30). HMAC, retención y limpieza (AUT-32).
- Device cookie, devolver el token de IP en éxito, mTLS entre edge y Auth, PROXY protocol, CDN delante del edge (AUTH-013
  d7 y Alternativas).
- Cambios en el Portal: no lee `X-Forwarded-*` para nada propio (no arma URLs desde la request ni recibe POST de formulario).

## 🧱 Límites duros

- Sin dependencias nuevas. `oidc-provider` sigue importándose solo en `src/oidc/`; el guard no lo importa.
- Con la config por defecto (sin variables nuevas) el comportamiento es idéntico al de hoy: toda la suite previa pasa sin
  tocar expectativas.
- Ninguna respuesta nueva incluye el valor de un encabezado recibido.

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Tests en rojo:** `test/unit/trusted-proxies.test.ts` (D1), casos nuevos en `test/unit/config.test.ts` (D2),
   `test/integration/proxy-guard.test.ts` (D3, sin DB: `app.inject({ remoteAddress, headers })`) y
   `test/db/proxy-exposure.test.ts` (D4, D5: login, cookies y auditoría reales).
2. D1 y D2. `pnpm test:unit`.
3. D3 y el cambio de `trustProxy` en `src/app.ts`. `pnpm test`.
4. Docs (D6), `docs/CHANGELOG.md`.
5. `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm proxy:test` en verde.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Config.** `HOST=0.0.0.0` sin `TRUSTED_PROXIES` → error en `/TRUSTED_PROXIES`; con `TRUSTED_PROXIES=172.29.10.10` e issuer `http://127.0.0.1:3100/oidc` → error en `/OIDC_ISSUER`; `TRUSTED_PROXIES` con `0.0.0.0/0`, `::/0`, `10.0.0.0/8`, `caddy` o vacío → error en `/TRUSTED_PROXIES` y el mensaje no contiene el valor; `HOST=auth.example.com` → error en `/HOST`; `HOST=::` sin `TRUSTED_PROXIES` → error en `/TRUSTED_PROXIES` (unit). `isTrusted`: con `TRUSTED_PROXIES=172.29.10.10`, `::ffff:172.29.10.10` es confiable y `undefined` no (unit). `HOST=0.0.0.0` + `TRUSTED_PROXIES=172.29.10.10` + issuer `https://auth.localhost:8443/oidc` → ok con `exposure: 'proxied'`; `NODE_ENV=production` con `HOST=127.0.0.1` → `proxied`; la config de test de siempre → `loopback`. | Aceptar `/0` o un prefijo /8; calcular `exposure` solo con `HOST`. |
| AC2 | **Encabezados de un peer no confiable se borran.** Modo `loopback` con `TRUSTED_PROXIES=127.0.0.1`: desde `remoteAddress: '::1'` con `X-Forwarded-For: 203.0.113.9` y `X-Forwarded-Proto: https`, un login fallido deja `audit_events.ip = '::1'` y gasta el freno `login_ip` de `::1` (no el de `203.0.113.9`); el `Set-Cookie` de `/oidc/auth` (`_interaction`) **no** lleva `Secure`. | Quitar el borrado de encabezados (Koa toma el `X-Forwarded-Proto` y marca `Secure`). |
| AC3 | **Modo expuesto, peer no confiable.** `proxied` con `TRUSTED_PROXIES=172.29.10.10`: desde `172.29.10.11`, `GET /oidc/.well-known/openid-configuration`, `GET /oidc/auth?…`, `POST /v1/portal/sessions` y `GET /v1/portal/account` → `403 UNTRUSTED_PEER` sin llegar a la lógica (sin fila en `audit_events` ni en `login_throttle`); `/livez` y `/readyz` → 200 desde cualquier peer. | Guard registrado después de middie (las rutas `/oidc/*` no pasan por él) o aplicado solo a `/v1/*`. |
| AC4 | **Modo expuesto, peer confiable.** Desde `172.29.10.10`: sin `X-Forwarded-Proto` o con `http` o `https, http` → `400 INSECURE_TRANSPORT`; con `X-Forwarded-Host: evil.example` o `auth.localhost:8443, evil.example` → `421 MISDIRECTED_REQUEST`; sin `X-Forwarded-Host` y `Host: evil.example` → 421; con `X-Forwarded-Proto: https` y `X-Forwarded-Host: AUTH.localhost:8443` (mayúsculas) o `auth.localhost:8443` → la discovery responde 200 con `issuer` exacto y `authorization_endpoint` que empieza con el issuer. | Validar solo `Host` e ignorar `X-Forwarded-Host` (Koa arma `ctx.href` con el host del atacante). |
| AC5 | **Cookies `Secure` en modo expuesto.** Por el peer confiable con encabezados válidos: `/oidc/auth` → `Set-Cookie` de `_interaction` y `_interaction_resume` con `Secure`; login por `POST /v1/portal/sessions` + continuación → `__Host-nexo_session` con `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`; el logout central (`POST /v1/portal/account/logout`) borra la cookie con `Secure`. | `provider.proxy = false` (Koa ignora el proto y no marca `Secure`). |
| AC6 | **IP real detrás del proxy.** Por el peer confiable con `X-Forwarded-For: 198.51.100.4, 203.0.113.7`: el login fallido audita `ip = 203.0.113.7`; 30 fallos desde `203.0.113.7` → el 31.º `429 RATE_LIMITED`, mientras otro pedido con `X-Forwarded-For: 203.0.113.8` pasa el freno de IP. | `trustProxy: true` (toma la dirección más a la izquierda, la que pone el cliente). |
| AC7 | Toda la suite previa y `pnpm proxy:test` siguen en verde sin cambiar expectativas. | — |

## 📎 Obligaciones para otras tarjetas

- **AUT-30:** el compose de staging corre Auth con `HOST=0.0.0.0`, `TRUSTED_PROXIES=<IP fija de Caddy>`,
  `NODE_ENV=production` e issuer `https://auth.localhost:8443/oidc`, y su smoke prueba AC3 a AC6 de punta a punta por el
  edge real. Su Caddyfile cumple AUTH-013 d6.
- **BRU (BFF de Brújula):** canjea y refresca contra la URL pública del issuer, nunca contra el contenedor.

## ❓ Decisiones para Juan

- **Device cookie contra el bloqueo dirigido de login (pendiente, no la cierra el orquestador; AUTH-013 d7).** Hoy un
  atacante que conoce un email puede gastar su freno por email (5 cada 15 min) y demorar que esa persona entre. (a)
  **Aceptar el riesgo** para el MVP: costo cero, el ataque hay que sostenerlo y queda auditado; reversible. (b) **Sumar
  una device cookie** (un navegador que ya entró bien no consume el freno por email) en un issue propio antes de
  producción: ~1 issue de back + un ajuste del Portal, sin migración grande. No bloquea este issue en ninguna de las dos.
- Phishing por nombre de app en el login: va en la entrega de la tanda.

## 🔎 Control del crítico

- **Vuelta 1 (Fable, 2026-12-10): APPROVED con mecánicos.** Aplicado: host comparado en minúsculas, `remoteAddress`
  `undefined` = no confiable, normalización de `::ffff:` con casos unit (incluido `HOST=::`), y la device cookie pasa a
  decisión abierta de Juan (no deuda decidida).

## 📈 Progreso

- 2026-12-10: issue armado por el orquestador (Opus) con AUTH-013; vuelta 1 del crítico aplicada.
- 2026-12-10 (implementador): hechos D1 a D6. Tests primero en rojo (unit, integration y db) y después `src/security/trusted-proxies.ts`,
  `src/security/proxy-guard.ts`, `loadConfig` (`HOST`, `TRUSTED_PROXIES`, `exposure`, issuer https expuesto) y `buildApp` (guard como primer
  `onRequest`, `trustProxy` como función). Docs (CLAUDE.md, `.env.example`, `architecture-mvp.md`, `mvp-contracts.md`, README del proxy local) y
  CHANGELOG al día. AC1 a AC6 con test y mutaciones probadas; AC7 con la suite completa (ver el reporte de la entrega). Sin commits: queda en el árbol para revisión.
- 2026-12-10 (implementador): hallazgo BAJO del revisor cerrado: un request-target en forma absoluta (`GET http://evil.example/...`) esquivaba la validación de host
  porque Koa arma `ctx.href` desde `originalUrl`. El guard responde 421 `MISDIRECTED_REQUEST` si `request.raw.url` no empieza con `/` (modo `proxied`, fuera de
  `/livez` y `/readyz`); test AUT-13-AC4 con socket crudo y mutación probada. AUTH-013 d4 ajustada.

## Desvíos respecto del issue

- **Tests previos tocados (AC7 "sin cambiar expectativas" no era posible en tres puntos):** (1) `test/unit/oidc-config.test.ts` AUT-6-T10 y
  `test/integration/client-ip.test.ts` AUT-8-AC8 afirmaban que `HOST=0.0.0.0` se rechaza en `/HOST`; AUTH-013 reemplaza esa restricción, así que ahora
  afirman el rechazo en `/TRUSTED_PROXIES` (sin la lista) y la intención de fondo (un HOST expuesto no pasa a secas) queda. (2) `test/unit/config.test.ts`
  AUT-1-AC2 compara la config entera con `toEqual`: sumé `exposure` y `trustedProxies: expect.any(Function)`.
- `AuthConfig.trustedProxies` es la función `isTrusted(addr)` (D1 pedía "la regla parseada"); `parseTrustedProxies` devuelve `{ matcher }`.
- Una entrada de `TRUSTED_PROXIES` escrita como `::ffff:a.b.c.d` (sin prefijo) se normaliza a `a.b.c.d`, igual que la dirección consultada.
