# Pruebas y calidad — Auth MVP

**Estado:** estrategia para implementación futura. Esta especificación no afirma que existan tests ni pipeline configurado.

## Pirámide y límites

- Unitarias para políticas y casos de uso sin Fastify/DB.
- Integración contra PostgreSQL real/versionado compatible para constraints, aislamiento y concurrencia; no SQLite como sustituto.
- Integración OIDC contra biblioteca/config de prueba y cliente BFF de demo; cubrir requests/redirects/PKCE/keys.
- Pruebas de API para schemas, errores, scopes, rate limits y no enumeración.
- E2E acotadas para invitación→verificación→login→acceso y recovery/logout.
- Seguridad automatizada: dependencias, secreto accidental y casos de abuso principales; review de threat model previo a exposición.

## Matriz requisito → evidencia

| Requisito | Prueba mínima verificable |
|---|---|
| FR-01 provisionamiento | bootstrap concurrente solo permite un consumo; operator crea/suspende Tenant/Application/client/User; rol admin solo se concede por operador y queda auditado |
| FR-02, FR-03 invitación | Context con token válido da 200 NEW/EXISTING y contexto mínimo; inválido/expirado/usado/revocado da 400 INVITATION_INVALID; no-store y limitador compartido context/accept acotado. NEW exige password+confirmación y crea primera credencial; EXISTING exige currentPassword contra Credential actual, User activo y email verificado, sin SSO/OIDC previo, sesión/token ni cambio de password. Rechazar campos de otra rama; carrera NEW→EXISTING da 409 INVITATION_CONTEXT_CHANGED sin consumir token/sobrescribir Credential; recovery concurrente invalida contraseña vieja. Invite no concede rol ni reactiva User/Membership suspendida; replay/expiry/re-send, scopes tenant mismatch fallan |
| FR-04, FR-05 credential/login | password 15–128 codepoints sin trim/truncate; configuración Argon2id mínima; dummy hash y rate limit bounded; confirmar que no hay diferencia fuerte observable, sin requerir igualdad de timing |
| FR-06 OIDC | Code+PKCE S256 success; challenge/state/nonce/redirect/client incorrectos fallan; suspender User/Tenant/App/Membership/Access tras emitir code y antes exchange impide canje; aud/iss/exp; ID token rechazado management API |
| FR-07 refresh | PostgreSQL test concurrente: carreras de dos refresh y refresh vs suspend/recovery/logout; detectar reuse revoca familia incluido primer hijo; emisión concurrente linealizada a t0; usado retenido hasta family expiry+skew; respuesta perdida no retry y BFF singleflight |
| FR-08 logout | logout central bloquea code exchange/refresh y revoca SSO/grants; access token previo vence dentro de baseline; BFF local limpia solo cookie propia |
| FR-09 recovery | respuesta constante; request nuevo invalida token anterior; password change transaccional revoca session, auth codes/grants/refresh; replay falla |
| FR-10 email adapter | solo sandbox; delivery pending/failed visible al operador; 202 genérico, no bearer guardado; commit/send crash se resuelve por resend auditado que rota token. Create/resend e idempotency se confirman o revierten juntos; result_ref apunta a invitación, safe_response no incluye token. Misma key/payload repite resultado sin rotar ni reenviar; payload distinto da 409; nueva key permite resend intencional; registro dura 24 h |
| FR-11 admin | no token/wrong audience/scope/grant/state vigente falla; probar matriz por ruta: platform:manage exclusivo de operador, scopes tenant:members:write/tenant:access:write/tenant:invitations:write según contexto vigente. Tenant admin no toca User global, OAuth clients, roles, otro Tenant, apps administrativas reservadas ni Membership administrativa propia/ajena; no puede invitar u otorgarse management access. Emisión token y cada operación necesitan app administrativa+Membership+ApplicationAccess+grant vigentes |
| FR-12 aislamiento | matriz Tenant A/B para invite scopes, Membership, ApplicationAccess, admin-client grant, lookup por ID; operaciones cruzadas denegadas |
| FR-13 errores/límites | éxito {data}, error.error con requestId y SCREAMING_SNAKE_CASE; X-Request-Id en éxitos/errores propios, 204 sin body; OIDC errors no transformados; schema errors, 429 y redacción de logs |
| NFR-01 | flags Secure/HttpOnly/SameSite, CSRF en mutaciones, allowlist exacta, secretos ausentes en bundle/log |
| NFR-02 | constraint tests y rollback ante fallos multi-tabla |
| NFR-03/04 | logs/métricas sin PII; config inválida falla arranque; readiness DB; lockfile/build reproducible |

## Gates del spike OIDC

AUTH-SPIKE-001 debe generar pruebas de concepto para: ciclo Code+PKCE válido e inválido; validación issuer/audience/redirect; almacenamiento y consumo de code; rotación/reuse de refresh concurrente; integración Fastify sin bypass de errores; publicación de JWKS con `kid`; tests mantenidos por biblioteca. El resultado incluye evidencia, versión exacta, limitaciones y decisión ADR; un tutorial que solo completa login no satisface el gate.

## Reloj y concurrencia deterministas

Casos de expiración usan reloj inyectable/controlado, nunca `sleep` de tiempo real: 30 min idle, 8 h absolute, 300 s access token, 30 s skew y expiración de invitación/recovery. Integración PostgreSQL sincroniza transacciones con barrera para reproducir carreras de creación de email, aceptación y cambio de Credential; aceptación EXISTING debe verificar la credencial vigente y no requiere ventana de reautenticación. Verificar estado inmediatamente a ambos lados de commit (`t0`) de suspensión/recovery/global logout y code exchange/refresh. La operación debe linealizar pre-t0 o rechazar post-t0 según orden de serialización compartido.

## CI futuro

Pipeline propuesto: instalación reproducible desde lockfile → formato/lint → typecheck → unit → integración PostgreSQL → pruebas OIDC/API → análisis de dependencias/secretos → build → smoke en staging. Tests rojos bloquean merge/release. Las migraciones se ejecutan en base efímera y se prueba rollback/compatibilidad según el cambio. No se añade etapa deploy hasta definir entornos y aprobación de portfolio.

## Definición de terminado

Cada requerimiento implementado enlaza test automatizado o evidencia manual reproducible; no quedan secretos ni artefactos locales sensibles; contratos y migraciones actualizados; límites no probados expresados. Los casos de refresh concurrente, suspensión linealizada y aislamiento entre Tenants son gates críticos; requieren PostgreSQL/clock controlados y no se aceptan solo con mocks.
