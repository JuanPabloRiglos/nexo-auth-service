# Arquitectura MVP — NEXO Auth Service

**Estado:** propuesta técnica para revisión. Describe límites y responsabilidades, no código desplegado.

## Forma de ejecución

Node.js + TypeScript, Fastify y PostgreSQL en un proceso modular por features. Para el portfolio, esta forma conserva boundaries que se pueden probar y evolucionar sin pagar desde el inicio el costo operativo de varios servicios. Realtime es otro proceso y dueño de su persistencia; Auth no depende de él para autorizar requests del MVP.

La secuencia de arranque propuesta es: cargar y validar configuración; crear pool de PostgreSQL; registrar plugins y decoradores; registrar hooks transversales; registrar módulos/rutas; iniciar listener. Si la configuración es inválida o falta, el proceso falla al arrancar sin escuchar. Una dependencia caída (PostgreSQL) no impide arrancar: el proceso queda vivo (`/livez` 200) y `/readyz` responde 503 hasta que la dependencia responda, así no recibe tráfico parcialmente funcional.

## Módulos y dependencias

| Feature | Responsabilidad | Puede depender de |
|---|---|---|
| `identity` | User, credenciales, verificación de email, invitaciones y recuperación | persistencia, mail adapter |
| `tenants` | Tenant y Membership; ciclo de vida organizacional | identity, persistencia |
| `applications` | registro de Application por Tenant y asociación de clientes técnicos OIDC | tenants, persistencia, adaptador OIDC |
| `access` | ApplicationAccess y autorización contextual | identity, tenants, applications |
| `sessions` | sesión central, consentimiento/autorización persistida y logout | identity, adaptador OIDC, persistencia |
| `administration` | provisionamiento de plataforma y administración de Tenant-scoped | features de dominio, auditoría |
| `notifications` / `mail` (`src/mail/`) | envío de mensajes transaccionales por interfaz (`Mailer`) | adaptador SMTP (`nodemailer`, único módulo que lo importa; Mailpit en local) |
| `signup` (`src/signup/`) | emitir y verificar desafíos de email, crear cuentas y vincular accesos desde una interacción OIDC | identidad, acceso, auditoría, PostgreSQL y puerto `Mailer` |
| `shared` | errores, config tipada, logging, IDs de request, reloj | librerías base; sin reglas de negocio |

La dirección de dependencia va desde transporte hacia casos de uso y persistencia. Los casos de uso reciben datos explícitos y no reciben `request`/`reply` de Fastify. Los adaptadores de PostgreSQL, email y biblioteca OIDC son detalles reemplazables detrás de interfaces pequeñas solo cuando aporten pruebas o aislamiento real. No se creará una abstracción genérica de repositorio por tabla.

`AUTH-SPIKE-001` precede a la implementación OIDC: comparar bibliotecas mantenidas, compatibilidad con Node/TS/Fastify, soporte de Authorization Code + PKCE, manejo de claves y sesiones/autorizaciones persistidas, extensibilidad segura y pruebas de revocación. El resultado debe registrar biblioteca/versión, adaptador elegido y limitaciones. Hasta entonces, este documento fija el perfil deseado, no un API específico de una biblioteca.

## Pipeline Fastify

Fastify hooks separan controles de transporte de reglas de negocio. Perfil propuesto:

1. `onRequest`: asignar request ID del servidor (guardar uno de cliente solo como correlación no confiable), contexto de log y rate limit global por IP; aplicar límites de tamaño y timeout de transporte.
2. `preParsing`: solo controles necesarios para body/stream con límites de bytes y timeout.
3. Validación automática de schema corre después de `preValidation` y antes de `preHandler`. Por eso la validación y normalización para rate limit por identificador de login vive en el primer hook de ruta dentro de `preHandler`, antes de cualquier cálculo de hash. El hook de IP global ya actuó en `onRequest`.
4. `preHandler`: ejecutar rate limit por email/IP ya normalizado; autenticar bearer de APIs protegidas y resolver principal; verificar audience y formato. La autorización contextual se hace en caso de uso/servicio con lectura transaccional de estado vigente. Role claims de token no son autoridad suficiente.
5. Handler: adaptación HTTP→comando/consulta y DTO/envelope propio; rutas OIDC delegan a la biblioteca y conservan status/error/redirects estándar sin envelope NEXO ni transformaciones incompatibles.
6. `onError`/handler global: normalización de errores propios; protocolo OIDC conserva errores estándar; stack solo logs protegidos.
7. `onResponse`: latencia/status y cierre del contexto.

El ciclo OIDC vive en la biblioteca elegida y sus callbacks/adaptadores; no se reimplementa a mano encadenando hooks. El spike confirma cómo integrar la interacción UI respetando este pipeline, sin copiar el protocolo. Controles HTTP globales (request ID, body/time limits, IP rate limit) siguen aplicando a rutas montadas por la biblioteca, sin reescribir responses OIDC. No usar hooks para esconder transacciones. Fastify describe orden/lifecycle en [Hooks](https://fastify.dev/docs/latest/Reference/Hooks/).

## Configuración y operación

AUT-15 aplica GCRA de PostgreSQL antes de operaciones costosas. Los pedidos de código tienen límites por IP y email.
Verificar y completar comparten un límite por IP y la verificación suma uno por email del desafío con ventana fija de
24 horas. Cambiar el email reemplaza el desafío vivo de inmediato. Para reenviar al mismo email hay que esperar 60 s.
Las emisiones concurrentes se serializan por interacción. El mail se intenta después de que se confirme el desafío.
Verificar reserva un intento con un `UPDATE` condicional. El alta y el vínculo confirman sus escrituras y auditoría
junto con el consumo del desafío. Login y registro comparten la capacidad de Argon2 del proceso.

AUT-32: las claves de los frenos por email e IP y el `emailHash` de auditoría son HMAC-SHA256 con `PII_HASH_KEY` (secreto
fuera de la base; rotarla reinicia los frenos y corta la correlación de la auditoría anterior). La auditoría se retiene
`AUDIT_RETENTION_DAYS` (default 90) y una limpieza (`src/ops/cleanup.ts`) borra por lotes las filas vencidas de las tablas
efímeras; corre en proceso cada `CLEANUP_INTERVAL_S` (default 3600, `0` la apaga) con `pg_try_advisory_lock`, o a mano con
`pnpm ops:cleanup`, y deja el log `cleanup.done` con los conteos.

La configuración se carga en un módulo único, se valida al inicio y se tipa como estructura inmutable. Valores propuestos de configuración: issuer público; URLs exactas de callback/logout por client; Postgres; claves de firma OIDC y `kid`; secreto del OAuth client confidential; origen del Portal; parámetros de cookie; expiraciones; timeouts; remitente/adapter SMTP sandbox; límites de rate/hash; entorno. Secretos solo por secret manager o variables seguras. No hay machine-admin master secret. Una plantilla futura lista nombres y propósito sin valores.

Límites iniciales propuestos y configurables por entorno: JSON body máximo 32 KiB, request total 10 s, query DB statement timeout 2 s, pool DB limitado, login IP 30 intentos/15 min y email normalizado 5 intentos/15 min, recovery 3/IP/h y 1/email/h, creación/reenvío de invitaciones 20/actor/min y máximo 20 aplicaciones por invitación. Context y aceptación de invitación comparten limitador 30 solicitudes/IP/15 min y 5/token hash/15 min, con almacén de claves acotado y rechazo al saturarse; ninguna ruta permite eludir la cota de la otra. Hash concurrency 3 por proceso (AUT-8: `@node-rs/argon2` usa el threadpool de libuv, 4 hilos compartidos con `fs` y `dns`; configurable con `HASH_CONCURRENCY`) con cola acotada 16 y rechazo 429 cuando llena; el login se frena con GCRA (generic cell rate algorithm) sobre PostgreSQL, una fila por clave en `login_throttle`, decisión y escritura en un solo statement (sirve con varios procesos), sin reset del contador al login correcto, más un freno grueso por IP de 300 requests/min en memoria en `onRequest`; listados admin limit 100. Se calibran con benchmark y amenaza antes de exposición pública. En desarrollo, SMTP sandbox; sin envío real.

## Modo expuesto y proxy confiable (AUT-13, AUTH-013)

Topología: `Internet -> edge (TLS) -> Auth (/oidc/*, /v1/*) y Portal (el resto)`, un solo origen público; el edge es la única puerta y los
consumidores (BFF de Brújula y apps) usan siempre la URL pública del issuer, también para canjear y refrescar. Auth corre en dos modos
(`AuthConfig.exposure`): `loopback` (desarrollo y tests) y `proxied` (`HOST` no loopback o `NODE_ENV=production`, con issuer `https`).
`TRUSTED_PROXIES` (IPs o CIDR; obligatoria si `HOST` no es loopback) es la única regla de proxy confiable: alimenta a `trustProxy` de
Fastify y al guard de proxy, primer `onRequest`, antes de middie y de Koa. El guard siempre borra `Forwarded`, `X-Forwarded-For/Proto/Host/Port/Prefix`
y `X-Real-IP` de un peer no confiable; en `proxied` y fuera de `/livez` y `/readyz` responde 403 `UNTRUSTED_PEER`, 400 `INSECURE_TRANSPORT`
(`X-Forwarded-Proto` distinto de exactamente `https`) o 421 `MISDIRECTED_REQUEST` (host efectivo distinto del host del issuer o con varios valores),
en ese orden. La IP de frenos y auditoría es `request.ip`: la dirección más a la derecha de `X-Forwarded-For` que no es un proxy confiable.

Contrato para cualquier edge de producción: TLS con certificado público; `X-Forwarded-For/Proto/Host` pisados (con su peer, no reenviando los del cliente);
el resto de los encabezados de proxy descartados; `Host` preservado; body máximo de 32 KiB con 413 por `Content-Length` antes del upstream; HSTS;
cabeceras de seguridad del Portal solo si faltan; `/livez` y `/readyz` no publicados. Si un día hay una capa delante (CDN), entra a `TRUSTED_PROXIES`
y el edge debe preservar la cadena: es un ADR nuevo.

## Origen browser y ownership de sesión

Propuesta demo same-origin: `identity.example.test` sirve Portal Astro SSR y enruta por reverse proxy `/oidc/*` + `/v1/*` a Auth. Auth emite/valida cookie central host-only, sin `Domain`; Portal no administra cookies/tokens. Apps demo corren en otros dominios y cada BFF conserva tokens server-side, cookie propia host-only y logout local propio. Auth no intenta borrar cookies de BFFs. Auth provider valida OIDC client/redirect/PKCE; cada BFF genera/valida `state` y `nonce`, procesa callback y guarda tokens server-side. `POST /v1/portal/sessions` exige interactionId opaco, corto, de un uso/replay-safe ligado a request OIDC validado; no es emisión OAuth alternativa. Sin interaction válida, no crea sesión ni continuation.

Logs estructurados con request ID, nivel, evento, latencia y claves internas no sensibles; nunca password, token, cookie, código de invitación/recovery ni body completo. Métricas mínimas: tasa/latencia/errores por ruta, fallos DB, envíos de email y fallos de autenticación agregados. Health checks distinguen liveness de readiness; readiness verifica DB y dependencias requeridas, no proveedores externos opcionales.

## Ownership de datos

Auth es fuente de verdad para Tenant, Application registrada, User, Credential, ExternalIdentity cuando exista, Membership, ApplicationAccess, sesiones centrales, autorizaciones y familias de refresh token. Ningún otro servicio escribe estas tablas. Las aplicaciones consumidoras son dueñas de sus usuarios de negocio, perfiles funcionales y permisos internos. Realtime solo conserva sus tickets/conexiones; no decide si el User está autorizado para entrar a la aplicación.

El registro de una Application pertenece a un único Tenant. No confundirlo con el producto/software que puede desplegarse para muchos tenants. Una Application puede tener varios clientes técnicos (por ejemplo, BFF y mobile); cada cliente tiene redirect URIs y tipo propios, y no equivale a una Application distinta. Esto mantiene la decisión AUTH-008.

## Flujo de autorización

Para un login, el BFF genera/valida `state`/`nonce` y conserva PKCE verifier; Auth provider valida client y redirect exacta, PKCE y parámetros propios del protocolo según biblioteca. Auth autentica dentro de interactionId vinculada y resuelve Application por client técnico confiable; comprueba User, Tenant, Membership y ApplicationAccess activos; persiste autorización. Auth redirige al browser al callback registrado; el browser presenta code al BFF, que lo canjea server-to-server y guarda tokens. El ID token prueba autenticación al cliente; no autoriza API. APIs propias aceptan access token con audience management y roles/scopes server-side.

En cada operación administrativa el servidor valida principal, audience, scope allowlisted y grants/relaciones vigentes según [matriz de autorización](api/mvp-contracts.md#matriz-mínima-de-autorización-administrativa). `platform_operator` con `platform:manage` provisiona/suspende Tenant, Application y OAuth client, cambia estado global de User y concede/revoca `tenant_admin`. `tenant_admin` administra recursos ordinarios dentro de Tenant con scopes de members/access/invitations; no administra OAuth clients, roles, apps administrativas reservadas ni Membership administrativa propia/ajena. Solo operador puede gestionar acceso a las apps administrativas; invitación común no lo concede. Emitir token management y conceder grant requieren Membership, app administrativa y ApplicationAccess activas. El bootstrap inicial del operador crea grant y marca one-shot en transacción; operadores adicionales requieren procedimiento seguro auditado, no una machine-admin master secret.

## Secuencia principal de autenticación

La propuesta de origen público es `identity.example.test`: reverse proxy sirve Portal Astro SSR y enruta `/oidc/*` y `/v1/*` a Auth. Auth controla la cookie SSO host-only. Cada aplicación consumidora corre en otro origen y conserva su propia sesión/tokens en BFF.

```mermaid
sequenceDiagram
    actor User as Usuario
    participant Browser as Browser
    participant BFF as BFF de la app
    participant Auth as Auth issuer
    participant Portal as Portal UI

    User->>Browser: Abrir aplicación protegida
    Browser->>BFF: GET recurso sin sesión local
    BFF->>Browser: Redirect a /oidc/authorize + state/nonce + challenge PKCE
    Browser->>Auth: Request OIDC authorize
    Auth->>Auth: Validar client, redirect exacta, PKCE y crear interactionId opaco
    Auth->>Browser: Cookie SSO host-only; servir /v1/portal/interactions/{id}
    Browser->>Portal: GET UI misma origin identity.example.test
    Portal->>Auth: GET interacción (misma origin, cookie Auth)
    Auth-->>Portal: Contexto mínimo ligado al request OIDC
    User->>Portal: Email/password
    Portal->>Auth: POST /v1/portal/sessions interactionId + credenciales
    Auth->>Auth: Autenticar; validar Tenant/Membership/ApplicationAccess
    Auth-->>Portal: Continuación opaca; sin tokens
    Portal->>Browser: Continuar interacción válida
    Browser->>Auth: Continuar autorización OIDC
    Auth->>Auth: Revalidar estado y emitir code vinculado a PKCE
    Auth->>Browser: Redirect a callback registrado
    Browser->>BFF: GET callback con code + state
    BFF->>BFF: Validar state/nonce; recuperar PKCE verifier
    BFF->>Auth: Canjear code + PKCE verifier + autenticación client
    Auth->>Auth: Revalidar estado vigente y consumir code atómicamente
    Auth-->>BFF: Tokens OIDC por canal server-to-server
    BFF->>Browser: Cookie de sesión propia host-only
```

El BFF genera y valida state/nonce y conserva PKCE verifier; Auth valida parámetros de protocolo que recibe. `interactionId` no es login OAuth alternativo: es corto, opaco, de un uso/replay-safe y ligado server-side a request/client/redirect validado. Sin interacción válida, Portal no crea sesión ni continuation. AUTH-SPIKE-001 debe confirmar cómo se integra la UI con la biblioteca elegida sin copiar protocolo. Portal no lee tokens ni borra cookies de BFF. Logout local lo hace cada BFF; logout central invalida sesión/refresh en Auth.

## Backup y restauración (AUT-31)

Implementado: backups cifrados de Postgres con `pnpm ops:backup` (AES-256-GCM, manifiesto, retención de 7 días solo tras un backup exitoso), restore aislado en una base nueva con `pnpm ops:restore` (integridad antes que nada, permisos de AUT-30, migraciones al día) y revocación post-restore obligatoria (`oidc_payloads`, `sso_sessions`, `security_version`, desafíos de registro y links de recuperación). Al reabrir se rotan `OIDC_JWKS` y `OIDC_COOKIE_KEYS`. Lo ocurrido después del snapshot se reconcilia con el espejo de auditoría en el log (línea `audit`, solo IDs) y la tabla del runbook `docs/runbooks/backup-restore.md`. `pnpm test:drill` lo ensaya de punta a punta. Metas: RPO <= 24 h, RTO <= 60 min. `quality-and-operations.md` (nexo-architecture) sigue marcando esto como propuesto: queda anotado para el próximo ajuste del mapa.
