# AUT-4 · Hacer convivir Auth, Portal y Brújula en local

<!-- Issue detallado de la tarjeta de Brújula AUT-4 (borrador previo: BASE-02 en planificacion/auth-sprints-tarjetas.md).
No es una spec del pipeline (va después del MVP). Fecha: 2026-11-27. Rama: feat/S0-cimientos (no se cambia).
Revisión 2 tras CHANGES REQUIRED del crítico (C1-C3, I1-I5, R1-R4, O1), verificado contra Caddy 2.11.6 real. -->

**Lo implementa:** back-bd (tests primero). Lee `operability-standards.md` (§1 config, §2 secretos) y `backend-architecture-standards.md`.
**Trazabilidad:** AUTH-009 §4 (topología) y §7 (sin eventos Auth→Realtime) · `docs/api/mvp-contracts.md` "Origen, cookies, logout y CSRF" ·
`docs/architecture-mvp.md` "Origen browser y ownership de sesión" · AUTH-SPIKE-001 Q13 (proxy, `onRequest`) y Q14 A · AUP-2 (pendientes del proxy).
**Commits:** los agentes no commitean. Todo queda en el árbol de `feat/S0-cimientos` y se avisa; commitea Juan.

## Objetivo

Que Auth y el Portal se vean en local como UN sitio (`https://auth.localhost`, `/oidc/*` y `/v1/*` a Auth, el resto al Portal) y Brújula como
OTRO sitio, igual que en un despliegue real, para que cookies host-only, `Secure`, `SameSite` y `Origin` se comporten como en producción.
**AUT-4 no requiere ningún paso de administrador.**

## Hechos verificados que condicionan el diseño (2026-11-27)

- Auth: Fastify en `127.0.0.1:3100`, `bodyLimit` 32768, **sin `trustProxy`** y sin rutas `/v1/*` ni OIDC todavía. Postgres en `127.0.0.1:5437`.
- Portal: standalone en `127.0.0.1:4321`, acepta bodies de hasta 1 GiB por defecto. Astro 7.4.13 trae `security.allowedDomains`: sin él ignora
  `X-Forwarded-Host/Proto`, arma `Astro.url` como `http://localhost:4321` y `checkOrigin` (activo por default) rechaza un POST de formulario
  con `Origin: https://auth.localhost`.
- Brújula **no puede ir detrás de un proxy hoy**: su listener web (`apps/api/src/app.ts:60-62`) tiene `hostGuard` solo loopback, `noProxy()`
  (rechaza cualquier request con headers de proxy) y `localOnly()`. Su origen local es `http://localhost:5173` (Vite) y su API `127.0.0.1:8000`.
- `localhost` y `auth.localhost` son sitios distintos (el registrable de `auth.localhost` es él mismo): alcanza para "otro sitio" sin tocar Brújula.
- Node 24 en Windows no resuelve `auth.localhost` (`ENOTFOUND`); Chrome y curl sí. Lo resuelve BRU-25 para su BFF, no esta tarjeta.
- Caddy v2.11.6 instalado (winget). Sin `default_bind` escucha en `0.0.0.0` y `[::]`, también por UDP (HTTP/3). `caddy trust` necesita la API de
  admin (`modules/caddypki/command.go`), incompatible con `admin off`. La CA local ya existe desde octubre en `%AppData%\Caddy\pki\authorities\local\`,
  con `root.key` en texto plano. El puerto 80 lo ocupa `wslrelay`; 443 está libre.
- `request_body max_size` devuelve 413 pero el upstream igual recibe el request (comprobado por el crítico): no alcanza como límite.

## Alcance

- `ops/local-proxy/` en el repo dueño (D1; recomendado `nexo-auth-service`): `Caddyfile`, `README.md` (guía corta), test del proxy y smoke.
- `nexo-auth-portal/astro.config.mjs`: `security.allowedDomains` para el origen local.
- `nexo-architecture`: ADR `ARCH-003` (topología local y dueño del proxy; número libre en `main` y `chore/criterio-4-rt7`) y la corrección de
  `docs/architecture.md` (diagrama, líneas 67-68).
- Scripts en el `package.json` del repo dueño: `proxy`, `proxy:test` y `proxy:smoke` (fuera de `pnpm test`: requieren el binario de Caddy).

## Fuera de alcance

- Cookies reales, `trustProxy` de Fastify, issuer y origen público en la config de Auth: van con el montaje de OIDC (HU-02/AUT-6), que debe usar
  `trustProxy` limitado a loopback y `provider.proxy = true`. Ahí va también el test de cookies en Chrome y la decisión de si la cookie central
  lleva prefijo `__Host-` (la `_interaction` con path `/v1/portal` no puede llevarlo).
- Archivo `hosts` de Windows, confianza del BFF de Node en la CA y cualquier cambio en Brújula: BRU-25. Ver D3.
- HSTS en local: NO se emite (pinearía `auth.localhost` en Chrome sin probar nada que no pruebe el TLS); va en el proxy de deploy.
- Proxy de producción, deploy, CI remoto. Exponer `/livez` y `/readyz` por el origen público (no están en el contrato).

## Decisiones técnicas propuestas

| # | Decisión | Porqué (descartadas) |
|---|----------|----------------------|
| T1 | **Caddy nativo** (binario ya instalado), config en `Caddyfile` versionado | HTTPS local automático con CA propia, un archivo corto. nginx en Docker: certs a mano y upstreams por `host.docker.internal`; proxy Node: reimplementar TLS y `X-Forwarded-*`, justo lo que hay que testear. |
| T2 | Hosts: `auth.localhost` (Auth+Portal) y Brújula en `localhost:5173` | Cookies host-only y "otro sitio" se separan por host, no por puerto (las cookies ignoran el puerto). `brujula.localhost` queda para BRU-25 (D3). |
| T3 | **HTTPS sí** en `https://auth.localhost` (443), `tls internal` | Con `X-Forwarded-Proto: https` el provider emite las cookies con `Secure` (spike Q13). Sin TLS eso no se puede probar en local. |
| T4 | `@auth path /oidc/* /v1/*` → `{$AUTH_UPSTREAM:127.0.0.1:3100}`; el resto → `{$PORTAL_UPSTREAM:127.0.0.1:4321}` | Upstreams por variable para que el test use servidores eco. `/oidc` y `/v1` sin barra van al Portal. |
| T5 | Límite de body de **32 KB a nivel de sitio**: un matcher `expression` sobre `Content-Length` > 32768 hace `respond 413` antes de cualquier `reverse_proxy`, y `request_body max_size 32KB` corta los chunked | `max_size` solo no evita que el upstream reciba el request. El body de `/oidc/*` no lo limita Fastify (spike) y el Portal acepta 1 GiB. Un request sin `Content-Length` no debe romper el matcher. |
| T6 | Caddy pisa solo `X-Forwarded-For/Proto/Host`; además `request_header -Forwarded -X-Forwarded-Port -X-Forwarded-Prefix -X-Real-IP` a nivel de sitio (cubre los dos upstreams). Sin `trusted_proxies` | Un cliente no puede falsear el origen que ven Auth y Astro (Astro lee `X-Forwarded-Port`). |
| T7 | Para el Portal, `header` con `?` (solo si falta): `X-Content-Type-Options nosniff`, `X-Frame-Options DENY`, `Referrer-Policy no-referrer`, `Permissions-Policy` igual a AUP-2 | Cubre `/_astro/*`, que no pasa por el middleware (AUP-2). `?` no pisa lo que ya puso el Portal y la CSP no se toca. |
| T8 | Global: `admin off`, `local_certs`, `skip_install_trust`, `default_bind 127.0.0.1 [::1]`, `auto_https disable_redirects`, `servers { protocols h1 h2 }`, `http_port`/`https_port` por variable | Solo loopback; sin API de admin; sin listener en 80 (ocupado por `wslrelay`); sin HTTP/3 ni UDP. |
| T9 | Astro: `allowedDomains: [{ hostname: 'auth.localhost', protocol: 'https' }]` (literal local, comentado) | El valor de producción llega con el deploy; no se inventa una variable de build sin consumidor. |
| T10 | Tests con `node --test` (sin dependencias nuevas), ecos HTTP en puertos efímeros, Caddy con `XDG_DATA_HOME` en un temp. Cliente `node:https` a `127.0.0.1` con `servername` y `Host` = `auth.localhost` y `ca` = el `root.crt` de esa CA | La CA del test queda aislada, no hace falta tocar `hosts` y nunca se usa `rejectUnauthorized: false`. El smoke hace lo mismo con el `root.crt` de `%AppData%`. |

## Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Test del proxy en rojo** (`ops/local-proxy/test/proxy.test.ts`): levanta dos ecos (devuelven y registran `{upstream, method, url, headers, bytes}`)
   y `caddy run --adapter caddyfile` con `AUTH_UPSTREAM`, `PORTAL_UPSTREAM` y puertos libres. Un caso por criterio, con el ID en el nombre (`AUT-4-AC1 …`).
2. `Caddyfile` (T3-T8) hasta verde. Sumar `ops` al `include` de `tsconfig.json`; `pnpm typecheck` y `pnpm lint` en verde.
3. **Portal en rojo**: correr el caso AC8 del smoke antes de tocar `astro.config.mjs` (debe dar 403). Agregar T9; `pnpm --dir nexo-auth-portal test`,
   `typecheck`, `lint` y `e2e` siguen en verde (el request directo a `localhost:4322` no cambia).
4. Guía `ops/local-proxy/README.md`: confianza en la CA, orden de arranque, cómo pararlo y cómo desinstalar la CA (ver abajo).
5. Smoke contra el stack real (`ops/local-proxy/smoke.ts`, `pnpm proxy:smoke`): AC6-AC8.
6. `nexo-architecture`: `ARCH-003` (PROPUESTO) y corrección de `architecture.md` (AC9), en la rama que decida Juan (D4).
7. `docs/CHANGELOG.md` de los repos tocados y sección "Cómo levantarlo" del README de Auth con link a la guía.

**Confianza en la CA (una vez, sin admin):** después del primer `pnpm proxy`, `certutil -user -addstore Root "%AppData%\Caddy\pki\authorities\local\root.crt"`
(Windows muestra un diálogo de confirmación). La guía aclara: la CA existe desde octubre y su `root.key` está en texto plano en esa carpeta; la
confianza sigue aunque el proxy esté apagado. Para quitarla: `certutil -dump root.crt` da el serial y `certutil -user -delstore Root <serial>`.

**Orden de arranque:** `pnpm --dir nexo-auth-service db:up` → `pnpm --dir nexo-auth-service dev` → `pnpm --dir nexo-auth-portal build` y
`pnpm --dir nexo-auth-portal start` → `pnpm --dir nexo-auth-service proxy` → Brújula como siempre (`localhost:5173`).

## Criterios de verificación

| ID | Criterio (Given/When/Then) | Comando |
|----|----------------------------|---------|
| AUT-4-AC1 | Dado el proxy con ecos, `GET /oidc/.well-known/openid-configuration` y `GET /v1/x` llegan al eco de Auth; `/`, `/_astro/a.js`, `/oidc` y `/oidcx` llegan al del Portal. | `pnpm proxy:test` |
| AUT-4-AC2 | El upstream recibe `Host: auth.localhost`, `X-Forwarded-Proto: https`, `X-Forwarded-Host: auth.localhost` y `X-Forwarded-For` loopback. Si el cliente manda `X-Forwarded-Host: evil.test`, `X-Forwarded-Proto: http`, `Forwarded`, `X-Forwarded-Port`, `X-Forwarded-Prefix` y `X-Real-IP`, el upstream no ve ninguno de esos valores (en Auth y en el Portal). | `pnpm proxy:test` |
| AUT-4-AC3 | `POST /oidc/token` y `POST /` con `Content-Length` de 33 KiB dan 413 y el eco no registra nada. Con 33 KiB chunked dan 413 y el eco nunca recibe más de 32 KiB. Con 1 KiB llegan. | `pnpm proxy:test` |
| AUT-4-AC4 | `/_astro/a.js` (el eco no manda cabeceras) sale con las 4 de T7 y sin HSTS; si el eco manda `X-Frame-Options: SAMEORIGIN` y una CSP, salen intactas. | `pnpm proxy:test` |
| AUT-4-AC5 | El proxy no responde por una IPv4 no loopback de la máquina (conexión rechazada; si no hay ninguna, el caso se marca `skip` con el motivo). Sin el binario de Caddy en el PATH, `proxy:test` falla con un mensaje que dice que falta Caddy (no pasa en verde). El Caddyfile valida. | `pnpm proxy:test` y `caddy validate --adapter caddyfile --config ops/local-proxy/Caddyfile` |
| AUT-4-AC6 | Con el stack arriba, `GET /` da 200 con una CSP que contiene `script-src` con `'sha256-` y `frame-ancestors 'none'`. | `pnpm proxy:smoke` |
| AUT-4-AC7 | `/v1/no-existe` y `/oidc/.well-known/openid-configuration` dan el 404 JSON de Fastify con `X-Request-Id: req_…` (prueba que llegan a Auth). Cuando HU-02 monte OIDC, esa tarjeta cambia el assert a 200 con `issuer` = `https://auth.localhost/oidc`. | `pnpm proxy:smoke` |
| AUT-4-AC8 | Un `POST /` de formulario con `Origin: https://auth.localhost` NO da 403; con `Origin: http://localhost:5173` da 403 (`checkOrigin` + T9). | `pnpm proxy:smoke` |
| AUT-4-AC9 | `architecture.md` ya no dice que Realtime valida contra Auth ni que Auth le notifica revocaciones. | ver el bloque de abajo |

Cada criterio puede fallar: AC2 falla sin `request_header -…` o con `trusted_proxies`; AC3 falla si solo está `max_size` o si el límite queda en
`/oidc/*`; AC4 falla con `header` sin `?`; AC5 falla sin `default_bind`; AC8 falla sin `allowedDomains`.

```sh
# AC9: debe salir vacío (hoy matchea las líneas 67-68)
grep -n -e 'REALTIME -.->.*AUTH' -e 'AUTH -.->.*REALTIME' nexo-architecture/docs/architecture.md
```

**Corrección de `architecture.md` (AC9):** sacar las dos flechas punteadas y aclarar debajo del diagrama: en el MVP Realtime no consulta a Auth ni
recibe revocaciones; el backend de cada app valida con Auth y pide el ticket con `authValidUntil` = `exp` del access token (AUTH-009 §7,
`integration-contract.md` "Máquina a Realtime"). Buscar otras menciones con `grep -n -i "revoc\|realtime" docs/architecture.md` (en especial §5.5
"Propagación de revocaciones") y marcarlas como posteriores al MVP, sin borrarlas. Registrar el motivo en el CHANGELOG de `nexo-architecture`.

## Qué anotar en Entornos de Brújula (lo carga la sesión principal; sin secretos)

- **Proxy local (Caddy):** `https://auth.localhost` (443, solo loopback, sin listener en 80). Config: `ops/local-proxy/Caddyfile` del repo dueño. Arranque: `pnpm proxy`.
- **Auth:** upstream `http://127.0.0.1:3100`, público por `https://auth.localhost/oidc/*` y `/v1/*`. Credenciales: `.env` local, plantilla `.env.example`.
- **Portal:** upstream `http://127.0.0.1:4321`, público por `https://auth.localhost/`.
- **Postgres de Auth:** `127.0.0.1:5437` (docker compose). Credencial local de compose, no secreta, en `.env.example`.
- **Brújula (consumidora):** web `http://localhost:5173`, API `http://127.0.0.1:8000`. Credenciales OIDC del BFF: se definen en BRU-25.
- **CA local de Caddy:** certificado público en `%AppData%\Caddy\pki\authorities\local\root.crt`, confiado en el store del usuario. La clave
  privada `root.key` vive al lado: no se copia ni se sube.

## Decisiones para Juan

- **D1. ¿Dónde vive el proxy?** (a) `nexo-auth-service/ops/local-proxy/`; (b) `nexo-architecture`; (c) repo aparte `nexo-dev-env`.
  **Recomendación: (a).** El origen compartido es un contrato de Auth (AUTH-009 §4: el Portal es la UI del issuer) y el test usa el tooling que ya
  existe. (b) es un repo de documentos sin `package.json` ni tests; (c) suma un repo que hoy tendría un solo archivo. Reversible: mudarlo a (c)
  cuando Realtime o una segunda app necesiten el proxy es mover una carpeta. Queda escrito en `ARCH-003`.
- **D2. ¿HTTPS en local?** (a) Sí, con la CA interna de Caddy; (b) HTTP plano en `auth.localhost`.
  **Recomendación: (a).** Con (b) el provider no emite `Secure` y los bugs de cookies aparecen recién en deploy. Costo real: un `certutil -user`
  con diálogo de confirmación (sin admin) y aceptar una CA local confiada cuya `root.key` está en texto plano en `%AppData%` (ya existe desde
  octubre); la confianza sigue con el proxy apagado y se quita con `certutil -user -delstore`. Que el BFF de Node confíe en la CA es costo de BRU-25.
- **D3. ¿Origen local de Brújula?** (a) `http://localhost:5173` directo, sin tocar Brújula; (b) `https://brujula.localhost` por el proxy.
  **Recomendación: (a) ahora.** Ya es otro sitio. (b) obliga a relajar `noProxy`/`hostGuard` de Brújula, que son sus defensas anti DNS rebinding:
  ese cambio se decide en BRU-25 con su propio test. Trade-off: Brújula queda en HTTP en local.
- **D4. ¿En qué rama se toca `nexo-architecture`?** Hoy está en `chore/criterio-4-rt7` con trabajo de Realtime ajeno a esto.
  **Recomendación:** una rama propia para S0 (p. ej. `chore/S0-topologia-local`) creada por Juan; no mezclarlo con RT7.
