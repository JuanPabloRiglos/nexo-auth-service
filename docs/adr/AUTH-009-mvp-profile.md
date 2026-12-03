# AUTH-009 — Perfil técnico para Auth MVP

**Estado:** ACORDADO — aprobado por Juan el 2026-11-27, después de pasar el gate AUTH-SPIKE-001 ([resultado](../spikes/AUTH-SPIKE-001.md)).  
**Fecha:** 2026-10-15 (propuesto) · 2026-11-27 (acordado)  
**Categoría:** Alcance, arquitectura y seguridad de implementación

## Contexto

AUTH-001 a AUTH-008 acuerdan el dominio conceptual, pero no fijan un corte implementable ni el perfil técnico del primer portfolio demo. El MVP debe probar identidad central y acceso multi-Tenant sin convertir todas las opciones futuras en alcance inicial.

## Decisiones

1. Implementar Auth como Node.js + TypeScript + Fastify + PostgreSQL, modular por feature dentro de un proceso.
2. El MVP admite invitación privada y email/password; incluye verificación, recovery, sesión central y logout. No hay registro público.
3. Integrar OIDC Authorization Code + PKCE S256 con `oidc-provider` (panva) `9.15.1` (versión exacta y lockfile), montado en Fastify con `@fastify/middie`, con storage en PostgreSQL mediante un adapter propio de consume atómico. No se implementa protocolo propio. La librería queda detrás de un módulo `oidc` propio, para poder reemplazarla. La interacción con el Portal usa la cookie `_interaction` con path `/v1/portal` (salida A de AUTH-SPIKE-001 Q14).
4. Portal es UI del issuer, Astro SSR en el mismo origen público de Auth mediante reverse proxy (`/oidc/*`, `/v1/*`); Auth administra su cookie central host-only. Primera app demo: cliente confidencial detrás de BFF en origen propio, con cookie propia y tokens server-side. BFF genera/valida state/nonce y conserva PKCE verifier; Auth valida client/redirect/PKCE y redirige por browser al callback registrado. No obliga a todos los futuros clientes a usar BFF.
5. El primer operador se provisiona por bootstrap local one-shot; no existe master HTTP global. Tenant admin administra Membership/ApplicationAccess dentro de su Tenant, pero no suspende User global.
6. Defaults de ensayo: access token 300 s, skew 30 s, sesión central 8 h absoluta/30 min idle, refresh rotation con reuse detection transaccional. Logout central bloquea refresh; no promete invalidación instantánea de tokens existentes. Con `oidc-provider`: `clockTolerance` en 0, el idle de la sesión vive en el servicio (`sso_sessions`) y la sesión absoluta se aplica con `ttl.Session` + `expiresWithSession`. Suspender a un usuario revoca sus grants: al reactivarlo tiene que volver a iniciar sesión.
   - **Desvío menor de FR-06 (aceptado):** `exp` queda atado a la decisión de login (`exp <= t_decisión + 300`), pero `iat` es el instante de firma, que puede ser algo posterior (en operación normal, 0 o 1 s). Los consumidores validan con `exp`, nunca con `iat + max-age`. `expires_in` informa el tiempo restante, no 300 fijo.
7. No se requiere integración de eventos Auth→Realtime en este MVP. Ticket RT usa `authValidUntil` igual a `exp` del access token ya validado y lease máximo `min(authValidUntil, issuedAt + 300 s)`, con `issuedAt` del ticket, evitando sumar ventanas o recalcular desde conexión.
8. SMTP sandbox local; antes de exposición pública hay gate de proveedor/remitente y antiabuso.

## Consecuencias

El alcance es pequeño pero demuestra boundaries reales de identidad, organización, autorización y protocolo estándar. Mantener monolito modular reduce la carga operacional y deja evolución por capacidades. La dependencia OIDC aporta superficie de seguridad/upgrade y exige elegir una biblioteca mantenida, revisar su modelo de almacenamiento y mantener lockfile. BFF reduce exposición de refresh tokens al browser, a costa de operar una sesión del lado servidor.

`oidc-provider` tiene un solo maintainer: se mitiga con versión fija, lockfile y la librería detrás de un módulo propio. Por dentro corre Koa dentro de Fastify: los controles HTTP globales (rate limit, límite de body) tienen que ir en `onRequest` o en el proxy, porque las rutas OIDC no pasan por los schemas de Fastify.

Los TTL permiten una ventana de revocación nominal acotada en consumidores que verifican tokens en cada operación; offline validation implica que suspensión no invalida inmediatamente tokens ya emitidos. El portal no debe llamar a esto logout global instantáneo.

## Alternativas consideradas

- **Protocolo propio:** descartado por riesgo criptográfico y de interoperabilidad.
- **Microservicios Auth modularizado en varios servicios:** pospuesto; el MVP carece de necesidad operacional que compense fallos parciales y costo de coordinación.
- **Registro público:** pospuesto; aumenta abuso/claiming de identidad y no es necesario para demostrar invitación administrada.
- **SPA con tokens persistidos en browser:** no elegido para la demo; BFF permite guardar tokens fuera del browser.
- **Validación introspection obligatoria por request:** pospuesta; añade disponibilidad/latencia acoplada para cada consumidor. Reconsiderar si la ventana de 330 s no satisface requisito real.
- **Eventos realtime de revocación:** fuera del MVP; no prometer consistencia inmediata antes de definir delivery/retry/idempotencia.

## Fuera de esta decisión

No define esquema final, parámetros criptográficos exactos de firma/hash, proveedor de email de producción, SLA, región, backups, política de privacidad ni diseño UI. Esos puntos quedan especificados en documentos de requisitos y deben cerrarse antes de la etapa de implementación/producción. La elección OIDC la cerró el gate AUTH-SPIKE-001 (ver decisión 3).

## Referencias

- [AUTH-MVP-001](../specs/active/AUTH-MVP-001-identity-access.md).
- [AUTH-CAP-001](../specs/active/AUTH-CAP-001-identity-platform.md).
- [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html), [OIDC Core 1.0](https://openid.net/specs/openid-connect-core-1_0.html).
- [NEXO-MVP-001](../../../nexo-architecture/docs/specs/active/NEXO-MVP-001-portfolio.md).

> **Nota (2026-12-03):** Decisión 2 reemplazada en parte por [AUTH-010](./AUTH-010-open-signup-from-app.md).

