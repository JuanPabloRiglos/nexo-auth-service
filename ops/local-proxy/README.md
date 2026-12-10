# Proxy local (AUT-4)

Hace que Auth y el Portal se vean en local como UN sitio, `https://auth.localhost`, igual que en un despliegue real:
`/oidc/*` y `/v1/*` van a Auth (`127.0.0.1:3100`) y todo lo demás al Portal (`127.0.0.1:4321`). Brújula queda como OTRO
sitio en `http://localhost:5173`, sin pasar por el proxy. Solo desarrollo. No requiere permisos de administrador.

## Decisiones

- **El proxy vive en este repo** (`nexo-auth-service/ops/local-proxy/`; D1 de AUT-4). El origen compartido es un contrato de Auth
  (AUTH-009 §4) y acá ya está el tooling de tests. No hace falta un ADR en `nexo-architecture`: si Realtime u otra app necesitan el
  proxy, mover esta carpeta a un repo propio es mover una carpeta.
- **HTTPS con la CA interna de Caddy** (D2): con `X-Forwarded-Proto: https` el provider emite cookies `Secure`, y sin TLS eso no se prueba.
- **Brújula en `http://localhost:5173`** (D3): ya es otro sitio (`localhost` vs `auth.localhost`). Pasarla por el proxy obligaría a relajar
  sus defensas anti DNS rebinding (`hostGuard`/`noProxy`): se decide en BRU-25.
- Caddy solo escucha en loopback (`127.0.0.1` y `::1`), sin API de admin, sin HTTP/3 y sin listener en el puerto 80
  (lo ocupa `wslrelay`). No emite HSTS: eso va en el proxy de deploy.

## Qué hace el Caddyfile

- Enruta como arriba (`/oidc` y `/v1` sin barra, y `/oidcx`, van al Portal).
- Pisa `X-Forwarded-For/Proto/Host` y descarta `Forwarded`, `X-Forwarded-Port`, `X-Forwarded-Prefix`, `X-Forwarded-Server`,
  `X-Forwarded-Ssl`, `X-Original-URL`, `X-Real-IP` y `X-Client-IP` del cliente: nadie puede falsear el origen que ven Auth y Astro.
- Límite de body de 32 KiB (32768 bytes) a nivel de sitio: 413 por `Content-Length` antes de llegar a cualquier upstream; los chunked se
  cortan en 32768 bytes con `max_size 32KiB` (el upstream puede ver el request, pero cortado y sin completarse).
- Para el Portal agrega, solo si faltan, las cabeceras de seguridad de AUP-2 (cubre `/_astro/*`, que no pasa por su middleware). La CSP no se toca.

## Orden de arranque

```sh
pnpm --dir nexo-auth-service db:up
pnpm --dir nexo-auth-service dev
pnpm --dir nexo-auth-portal build
pnpm --dir nexo-auth-portal start
pnpm --dir nexo-auth-service proxy      # https://auth.localhost
# Brújula como siempre: http://localhost:5173
```

Con el proxy, el issuer es `https://auth.localhost/oidc`: antes de entrar a la consola ("Tu cuenta NEXO") hay que dejar el client
`nexo-cuenta` con ese origen, corriendo `account:setup` con el `OIDC_ISSUER` del proxy (idempotente; si cambia el origen, actualiza las URIs):

```sh
OIDC_ISSUER=https://auth.localhost/oidc pnpm --dir nexo-auth-service account:setup   # account client created|updated|unchanged
```

Para pararlo: Ctrl+C en cada terminal y `pnpm --dir nexo-auth-service db:down`.
El proxy necesita Caddy en el PATH (`winget install CaddyServer.Caddy`). Puerto distinto de 443: variable `PROXY_HTTPS_PORT`.

## Confiar en la CA (una vez, sin administrador)

Este paso lo corre Juan a mano; ningún agente lo ejecuta, porque modifica el almacén de certificados del usuario.

Después del primer `pnpm proxy` existe el certificado raíz de Caddy. Para que Chrome confíe en `https://auth.localhost`:

cmd:

```
certutil -user -addstore Root "%AppData%\Caddy\pki\authorities\local\root.crt"
```

PowerShell:

```
certutil -user -addstore Root "$env:APPDATA\Caddy\pki\authorities\local\root.crt"
```

Windows muestra un diálogo de confirmación. Tené en cuenta que la `root.key` de esa CA está en texto plano en la misma carpeta y que la
confianza sigue aunque el proxy esté apagado. Para quitarla, copiá el "Serial Number" del primer comando y usalo en el segundo:

cmd:

```
certutil -dump "%AppData%\Caddy\pki\authorities\local\root.crt"
certutil -user -delstore Root <serial>
```

PowerShell:

```
certutil -dump "$env:APPDATA\Caddy\pki\authorities\local\root.crt"
certutil -user -delstore Root <serial>
```

El BFF de Node (Brújula) también tiene que confiar en esta CA, y Node en Windows no resuelve `*.localhost`: eso lo resuelve BRU-25.

## Pruebas

- `pnpm proxy:test`: levanta dos ecos HTTP y Caddy con una CA aislada (`XDG_DATA_HOME` temporal, no toca `%AppData%\Caddy`), sin
  depender de que la CA esté confiada en el sistema. Sin Caddy en el PATH falla con un mensaje que lo dice.
- `pnpm proxy:smoke`: contra el stack real levantado (Auth, Portal y proxy). Usa el `root.crt` de `%AppData%` como `ca`; otro certificado
  con `CADDY_ROOT_CRT`. Ambos quedan fuera de `pnpm test` porque necesitan el binario de Caddy.

## Fuera de alcance

Cookies reales, issuer y origen público de Auth, el archivo `hosts` y cualquier cambio en Brújula (BRU-25). `trustProxy` de
Fastify ya no es una lista fija de loopback: desde AUT-13 sale de `TRUSTED_PROXIES` (default `127.0.0.1,::1`, que es este proxy local;
ver AUTH-013) y `provider.proxy = true` queda detrás del guard de proxy.
