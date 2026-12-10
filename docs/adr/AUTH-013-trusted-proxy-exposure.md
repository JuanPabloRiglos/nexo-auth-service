# AUTH-013 — Exponer Auth detrás de un proxy confiable

**Estado:** PROPUESTO — redactado por el orquestador el 2026-12-10 para la tanda "Auth listo para producción" (AUT-13,
AUT-29 a AUT-32, AUP-24, AUP-25). Pasa a ACORDADO cuando Juan apruebe AUT-13.
**Fecha:** 2026-12-10
**Categoría:** Seguridad, topología de despliegue y operación
**Completa:** AUTH-009 d4 (Portal y Auth en el mismo origen detrás de un reverse proxy) y la decisión D4 de AUT-8 ("`HOST`
solo loopback hasta AUT-13"). **Reemplaza:** la restricción de `HOST` a loopback de `src/shared/config.ts:278-282` y el
`trustProxy` fijo de `src/app.ts:55-56`. El resto de AUTH-009 y AUTH-011 sigue vigente.

## Contexto

Auth escucha solo en loopback desde AUT-6. El motivo está en el código: `oidc-provider` corre sobre Koa con
`provider.proxy = true` (`src/oidc/index.ts:358`), y con eso Koa le cree a **cualquier** peer los encabezados
`X-Forwarded-Proto` y `X-Forwarded-Host`. Dos cosas dependen de ellos:

1. **Cookies `Secure`.** La librería marca las cookies como `Secure` cuando `ctx.secure` es verdadero
   (`node_modules/oidc-provider/lib/helpers/oidc_context.js:40`, `lib/models/session.js:53`), y `ctx.secure` sale de
   `X-Forwarded-Proto`. La cookie central se llama `__Host-nexo_session` (`src/oidc/index.ts:275`): un navegador la rechaza
   si no es `Secure`.
2. **URLs absolutas.** `urlFor` arma URLs con `ctx.href` (`oidc_context.js:83`), que con `proxy = true` usa
   `X-Forwarded-Host`.

Fastify, en cambio, ya confía solo en loopback (`trustProxy: ['127.0.0.1', '::1']`, `src/app.ts:56`) y la IP que se
usa para los frenos y la auditoría es la suya (`request.ip`, copiada a `clientIp` en `src/app.ts:69-76`), nunca `ctx.ip`.
El proxy local (`ops/local-proxy/Caddyfile:22-30`) pisa `X-Forwarded-For/Proto/Host` y descarta el resto de los encabezados
de proxy.

Para salir a producción Auth tiene que escuchar en una interfaz que no sea loopback (un contenedor, otra máquina) sin que
un cliente pueda falsear el esquema, el host o su IP. El modelo de seguridad lo pide explícitamente (SEC-08 y SEC-T13 de
`nexo-architecture/docs/security-model.md`): TLS termina en un edge conocido, el edge reescribe los `X-Forwarded-*`, la app
confía solo en ese salto, rechaza hosts inesperados y la cookie es siempre `Secure` fuera de local.

## Decisión

### d1 · Topología

`Internet → edge (Caddy, TLS) → Auth (/oidc/*, /v1/*) y Portal (el resto)`, en un solo origen público. El edge es la
única puerta: Auth y el Portal no publican puertos hacia afuera. Los consumidores (el BFF de Brújula y cualquier app) usan
siempre la URL pública del issuer, también para el canje del code y el refresh; nunca llaman al contenedor de Auth por la
red interna.

### d2 · Lista de proxies confiables (`TRUSTED_PROXIES`)

Lista de IPs o CIDR (IPv4 e IPv6), default `127.0.0.1,::1` (el comportamiento de hoy). Una sola regla, parseada una vez
(`node:net` `BlockList`), alimenta a Fastify (`trustProxy` como función) y al guard de d4: no hay dos listas que puedan
divergir. Se rechazan comodines (`0.0.0.0/0`, `::/0`) y prefijos más anchos que /16 (IPv4) o /48 (IPv6), y cualquier cosa
que no sea una IP o un CIDR (nombres de host incluidos: un DNS no es una identidad).

### d3 · Dos modos, decididos por la config

- **`loopback`** (default): `HOST` loopback y `NODE_ENV` distinto de `production`. Es el desarrollo de hoy y los tests.
- **`proxied`** (modo expuesto): `HOST` no loopback **o** `NODE_ENV=production`. Exige `OIDC_ISSUER` con `https` (hoy ya
  lo exige en producción) y, si `HOST` no es loopback, `TRUSTED_PROXIES` puesto a mano (el default loopback no alcanza:
  obligar a escribirlo evita exponer con una lista que nadie pensó).

`HOST` acepta cualquier IP literal (incluidas `0.0.0.0` y `::`) o `localhost`; un nombre de host se rechaza.

### d4 · Guard de proxy (primer `onRequest`, antes de middie y de Koa)

- **Siempre:** si el peer del socket no está en `TRUSTED_PROXIES`, se borran de `request.raw.headers` `Forwarded`,
  `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host`, `X-Forwarded-Port`, `X-Forwarded-Prefix` y `X-Real-IP`.
  Koa ya no puede creerle nada a ese peer.
- **En `proxied`**, salvo `/livez` y `/readyz` (los consulta el orquestador desde adentro):
  - peer no confiable → `403 UNTRUSTED_PEER`;
  - `X-Forwarded-Proto` distinto de exactamente `https` → `400 INSECURE_TRANSPORT`;
  - host efectivo (`X-Forwarded-Host` si viene, si no `Host`) distinto del `host` del issuer (con puerto), con más de un
    valor, o un request-target que no está en forma de origen (no empieza con `/`, por ejemplo `GET http://otro/...`) →
    `421 MISDIRECTED_REQUEST`.

Todas con el envelope de `mvp-contracts.md` y `cache-control: no-store`. Con esto, en `proxied` toda respuesta de `/oidc/*`
nace con `ctx.secure = true` (cookies `Secure`) y `ctx.href` con el host del issuer, porque además se exige un request-target
en forma de origen (Koa arma `ctx.href` desde `originalUrl`, y uno absoluto pisaría el host validado).

### d5 · IP real para frenos y auditoría

No cambia el código que la consume: sigue siendo `request.ip` de Fastify, que con la función de d2 toma de
`X-Forwarded-For` la dirección más a la derecha que **no** es un proxy confiable. Requisito para cualquier edge: tiene que
**pisar** `X-Forwarded-For` con la IP de su peer (Caddy lo hace por defecto sin `trusted_proxies`). Si un día hay otra capa
delante (CDN), esa capa entra a `TRUSTED_PROXIES` y el edge tiene que preservar la cadena; eso es un ADR nuevo.

### d6 · Responsabilidades del edge (contrato para cualquier proxy de producción)

TLS con certificado público, `X-Forwarded-For/Proto/Host` pisados, el resto de encabezados de proxy descartados, `Host`
preservado, body máximo de 32 KiB con 413 por `Content-Length` antes del upstream, HSTS, cabeceras de seguridad del Portal
solo si faltan (AUP-2) y `/livez` y `/readyz` no publicados. El Caddyfile de staging de AUT-30 es la referencia ejecutable.

### d7 · Triage de lo que otros issues dejaron "para AUT-13"

| Obligación heredada | Origen | Destino |
|---|---|---|
| `TRUSTED_PROXIES` y borrado de `X-Forwarded-*` de peers no confiables | AUT-6:48, AUT-8:64, AUT-8:152 | **AUT-13** |
| Con un proxy distinto de Caddy, verificar que pise `X-Forwarded-For` | AUT-8:154 | **AUT-13** (d5, d6) |
| HMAC con clave para `emailDigest`, `emailHash` de auditoría y claves de IP | AUT-8:53, AUT-8:153, AUT-15:336 | **AUT-32** |
| Retención de `audit_events` (IP y `emailHash` son datos personales) | AUT-8:154, data-model-mvp:32 | **AUT-32** (90 días por defecto, configurable) |
| Limpieza de filas vencidas (`oidc_payloads`, desafíos, `login_throttle`) | AUT-16:106, AUT-16:188, AUT-15:339 | **AUT-32** |
| Proveedor SMTP real, remitente propio, TLS obligatorio | AUTH-010:78, AUT-14:56 | **AUT-30** (guard y TLS); credenciales, SPF y DKIM al subir |
| Devolver el token de IP en un login correcto | AUT-8:60, AUT-8:153 | Deuda **RECOMENDADO**: detrás del edge el límite ya es por IP real; se revisa si aparecen redes con NAT |
| Device cookie contra el frenado dirigido de login y registro | AUT-8:59, AUT-8:155, AUTH-010:71, AUT-15:338 | **Pendiente de decisión de Juan**: aceptar el riesgo (el ataque solo demora el ingreso de una cuenta conocida, exige sostenerlo y queda en la auditoría) o sumar la device cookie en un issue propio antes de producción. No bloquea AUT-13 |
| Recalibrar límites y `HASH_CONCURRENCY` con el host real | AUT-8:156 | Al subir (depende del host) |
| Phishing por nombre de app en el login | AUTH-012:238, AUT-24:120 | **Decisión de Juan** (ver la tanda) |
| URL pública de Brújula en producción | AUT-7:148 | Al subir (config del seed/consola) |

## Consecuencias

- Auth se puede correr en un contenedor con `HOST=0.0.0.0` y `TRUSTED_PROXIES=<IP fija del edge>`.
- En `proxied` un pedido directo al contenedor (sin pasar por el edge) no llega a la lógica: `403`. El healthcheck del
  orquestador sigue andando.
- Los tests de hoy no cambian: corren en `loopback`. Los del modo expuesto fijan `NODE_ENV`/`HOST` y usan
  `app.inject({ remoteAddress })`.
- El freno por IP solo se degrada si el edge **reenvía** el `X-Forwarded-For` del cliente sin agregar su propio peer
  (por ejemplo, `header_up X-Forwarded-For {http.request.header.X-Forwarded-For}`): entonces la dirección más a la derecha
  la elige el cliente. Si el edge agrega o pisa con su peer (lo que hace Caddy por defecto), la lectura de derecha a
  izquierda de d5 ignora lo que puso el cliente. d6 lo deja como requisito y el smoke de staging (AUT-30 AC6) lo prueba.

## Alternativas consideradas

- **`provider.proxy = false` y fijar `ctx.secure` a mano.** Descartada: habría que parchear el contexto de Koa en cada
  request; con el guard de d4 el comportamiento de la librería queda intacto y solo cambia lo que le llega.
- **Confiar en cualquier peer dentro de la red de Docker (CIDR de la red).** Descartada como default: otro contenedor de la
  misma red (el Portal, la base) podría falsear encabezados. Se usa la IP fija del edge.
- **mTLS entre edge y Auth.** Más fuerte, pero agrega PKI propia sin un riesgo actual que lo pida: el edge y Auth comparten
  una red privada. Se revisa si salen a hosts distintos.
- **Validar solo `Host` e ignorar `X-Forwarded-Host`.** Descartada: Koa usa `X-Forwarded-Host` primero; validar otro
  encabezado que el que consume la librería deja el agujero abierto.

## Referencias

- `nexo-architecture/docs/security-model.md` (SEC-08, SEC-T13, SEC-10).
- `docs/issues/AUT-8.md` (D2, D4 y obligaciones), `docs/issues/AUT-6.md:48`, `ops/local-proxy/README.md`.
- [RFC 7239](https://www.rfc-editor.org/rfc/rfc7239) (Forwarded), [Koa `app.proxy`](https://koajs.com/#settings).
