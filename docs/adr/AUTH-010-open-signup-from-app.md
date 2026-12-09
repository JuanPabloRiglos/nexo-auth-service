# AUTH-010 — Registro abierto iniciado por la app, con código por email

**Estado:** PROPUESTO — decidido en conversación por Juan el 2026-12-03; pasa a ACORDADO cuando Juan apruebe AUT-14.
**Fecha:** 2026-12-03
**Categoría:** Alcance y seguridad
**Matiza:** AUTH-003 (decisión 9: en apps abiertas la sesión central da acceso). **Reemplaza parcialmente:** AUTH-009, decisión 2 ("No hay registro público") y la alternativa "Registro público: pospuesto". El resto de AUTH-009 sigue vigente.

## Contexto

AUTH-009 dejó el registro público afuera del MVP: el único camino de alta era la invitación (S3). Pero la primera app real
(Brújula) necesita que una persona pueda **crear su cuenta Nexo sola, desde la app**, y Juan quiere que Nexo sepa **de qué app
viene** cada registro para darle acceso a esa app. Además, si el email ya tiene cuenta Nexo (por ejemplo, de Forja), la
persona no debería crear otra: tiene que poder sumar la app nueva a la cuenta que ya tiene.

Los dos riesgos que motivaron AUTH-009 siguen ahí:
- **Enumeración:** una pantalla que dice "ese email ya tiene cuenta" le permite a cualquiera averiguar quién usa Nexo y en
  qué apps. AUT-8 cerró esa puerta en el login y no se puede reabrir por el registro.
- **Apropiación de identidad (claiming):** registrar un email ajeno. Se cierra exigiendo que la persona demuestre que
  controla el email antes de crear o tocar una cuenta.

## Decisión

1. **El registro nace en una interacción OIDC de una app.** No hay registro "suelto": siempre hay un `client_id`, y de ahí
   salen la Application y el Tenant. La app lo pide con `prompt=create` en `/oidc/auth` (o la persona llega desde el link
   "Creá una" del login). Sin interacción válida no hay registro.
2. **Cada Application decide si acepta registros** (`applications.self_signup`, default `false`). Brújula del seed la
   tiene en `true`. Una app cerrada sigue funcionando solo por invitación o por seed.
3. **Primero el email y un código de 6 dígitos.** La respuesta al pedir el código es **siempre la misma** (202), exista o
   no la cuenta. El mail sí es distinto: para un email nuevo dice "tu código para crear tu cuenta Nexo"; para uno existente,
   "tu código para entrar a Brújula con tu cuenta Nexo". Al mail solo llega el dueño del email.
4. **El código verificado prueba que el email es suyo, y alcanza para entrar.**
   - **Email nuevo:** pide nombre y contraseña, crea User + email verificado + credencial + Membership + ApplicationAccess
     en una transacción, y completa el login OIDC.
   - **Email existente y activo:** el código hace de login sin contraseña **para esa interacción**. Si le falta, se le suma
     Membership/ApplicationAccess a la app de origen; después completa el login OIDC. Recién en este punto (dueño del
     email demostrado) la respuesta cuenta qué apps ya usa.
   - **Email existente suspendido:** no entra ni se le suma nada (respuesta genérica de cuenta no disponible).
5. **Límites del código:** HMAC-SHA256 con una clave del servidor (nunca en claro ni con SHA-256 pelado: 6 dígitos se
   revierten offline en milisegundos); vence a los 10 min; un solo uso; 5 intentos por código; pedir otro invalida el
   anterior; atado al `interactionId` (y con eso a la cookie `_interaction` del navegador que empezó).
6. **Frenos** con el GCRA de AUT-8 (`throttle.ts`) y scopes nuevos: pedidos de código por email y por IP, verificación
   por IP y **verificación por email: 10 por día**, que acota la fuerza bruta del código contra una cuenta existente. Mismo
   429 `RATE_LIMITED` con `Retry-After`.
7. **Todo el registro entra en una interacción OIDC**, que pasa de 10 a 30 minutos. Al resolverla, el result lleva
   `create: {}` además de `login`; si no, la librería vuelve a pedir el prompt (verificado ejecutando `oidc-provider` 9.15.1).
8. **Mail por un puerto `Mailer`** con adaptador SMTP. En local, Mailpit (SMTP en `127.0.0.1:1025`, bandeja web en
   `127.0.0.1:8025`) en el mismo `docker compose`. El mail se manda **después** de persistir el desafío.
9. **En una app abierta nadie aprueba el acceso** (decisión de Juan, 04/12; la implementa AUT-21). Si la Application
   tiene `self_signup`, cualquier cuenta Nexo **activa** que entra a esa app recibe la Membership y el ApplicationAccess
   que le falten, igual que el camino por código del punto 4. Vale también para el login con contraseña y para el SSO
   (sesión de Nexo ya abierta desde otra app). Lo que **no** cambia: un ApplicationAccess o una Membership que ya existen
   y están suspendidos no se reactivan solos (la app o el operador cortaron ese acceso a propósito), y una app sin
   `self_signup` sigue mostrando "Sin acceso". Cada alta automática se audita (`auth.access.self_granted`).
   **Matiza AUTH-003** (3.3, punto 6 y "Un User autenticado no obtiene automáticamente acceso a todas las Applications"):
   la sesión central sigue sin dar acceso a las apps **cerradas**, pero en una app abierta sí lo da, sin ninguna acción de
   la persona (alta silenciosa por SSO, también con `prompt=none`; propuesta por el orquestador y confirmada por delegación el 04/12 con Juan ausente: Juan puede revertirla. La alternativa descartada es pedir login la primera vez que se entra por SSO a cada app abierta: protege solo una cuenta vacía en esa app y agrega fricción; como el consentimiento ya es implícito para toda app, la sesión central alcanza). **Supuesto:** `self_signup` solo lo prende el
   operador de plataforma, en apps propias de confianza. Una página que lleve el navegador a `/oidc/auth` de una app
   abierta crea la Membership y le entrega a esa app `sub`, email y nombre, pero el `code` solo viaja a su `redirect_uri`
   registrada: el tercero no obtiene nada. Antes de dejar que un tenant externo prenda `self_signup` (S3), revisar. Hoy el supuesto se cumple por construcción: `self_signup` solo se escribe desde el seed (`src/cli/seed-dev.ts`); cualquier API que lo exponga tiene que revisar esta decisión antes.

## Consecuencias

- **El email pasa a ser un factor de acceso**: quien controla tu casilla puede entrar a tu cuenta Nexo con un código. La
  recuperación de contraseña (S4) también va a confiar en la casilla, aunque con un token largo y no con 6 dígitos. Se
  acepta para el MVP. Cuando exista MFA, el login por código **no** puede saltearlo: esa regla tiene que estar en el ADR de MFA.
- **Fuerza bruta online del código:** 6 dígitos son un millón de valores. Sin el freno de 10 verificaciones por email por
  día serían ~1440 intentos diarios contra una cuenta (~0,14 % por día de entrar sin credencial); con el freno, ~0,37 % por
  año. **El costo (trade-off que Juan confirma al pasar este ADR a ACORDADO):** mientras sostenga el ataque (una
  verificación cada ~2,4 h alcanza), un atacante puede **impedir que una persona concreta se registre** y bloquear la
  entrada por código de una cuenta existente. Solo quien ya tiene contraseña conserva otro camino. Hoy no es explotable
  (Auth escucha solo en loopback); antes de exponer Nexo afuera (AUT-13) hay que revisar estos números y mitigar el
  bloqueo dirigido (por ejemplo, device cookie o CAPTCHA a partir de un umbral).
- Un atacante con la casilla de la víctima puede sumarle apps con `self_signup`: es una consecuencia del punto anterior, no
  un riesgo nuevo.
- La pantalla no enumera, pero **el mail sí distingue** nuevo de existente. Solo lo lee el dueño, así que se acepta.
- Hay una dependencia nueva de runtime (cliente SMTP) y un contenedor nuevo de desarrollo (Mailpit).
- La tabla de desafíos crece por pedido: entra al job de limpieza de S2 (como `login_throttle`).
- Antes de exponer Nexo afuera (AUT-13): proveedor SMTP real con SPF/DKIM, remitente propio y antiabuso (AUTH-009 decisión 8
  sigue vigente).

## Alternativas consideradas

- **Solo invitación (AUTH-009 tal cual):** descartada por Juan: la app consumidora necesita que la gente se registre sola.
- **Avisar "ya tenés cuenta" apenas se escribe el email:** descartada: enumera cuentas y apps.
- **Email existente: pedir la contraseña después del código:** descartada por experiencia de usuario. El código ya
  demostró el control del email; pedir además la contraseña no agrega seguridad real mientras la recuperación confíe en la
  misma casilla.
- **Link mágico en vez de código:** descartado: un link abierto en otro dispositivo o navegador no tiene la cookie
  `_interaction` y rompe el flujo OIDC. El código se tipea en la misma pestaña.
- **Registro abierto con aprobación manual del admin:** pospuesto. Se puede sumar como otro valor de política por app.

## Fuera de esta decisión

Invitaciones (S3), recuperación de contraseña (S4), MFA, verificación de un email nuevo para una cuenta existente (cambio de
email) y proveedor SMTP de producción.

## Matizado por AUTH-012 d21 (2026-12-09)

El alta silenciosa por SSO (d9) vale solo para apps `first_party` (marcadas por el operador). En una app de otra persona la primera vez se entra con la contraseña o el código (AUT-28).
