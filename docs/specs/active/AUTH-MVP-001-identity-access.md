# AUTH-MVP-001 — Identidad y acceso central para aplicaciones

**Estado:** PROPUESTA de especificación técnica. Juan acordó el objetivo de construir Auth y Realtime como MVP de portfolio; los requisitos detallados, decisiones de interacción y defaults de esta especificación no están aprobados como política final.

**Implementación:** no iniciada. **Verificación funcional:** no ejecutada.

## Alcance

Un flujo demostrable y seguro por invitación: operador provisiona Tenant/Application/cliente; administrador tenant-scoped invita; usuario confirma correo, crea password, autentica, autoriza la app por OIDC y recibe sesión; puede recuperar acceso y hacer logout. Primera integración: cliente confidencial detrás de BFF. No incluye registro público, permisos de negocio, social login, MFA, passkeys ni propagación de revocación en tiempo real.

## Requisitos funcionales

**FR-01 — Provisionamiento de plataforma.** Un operador autenticado provisionado puede crear Tenant, Application y cliente técnico; asigna el rol `tenant_admin` a una Membership mediante flujo explícito y auditado. La cuenta del primer operador se establece mediante bootstrap local transaccional de una sola ejecución; cuentas adicionales de operador requieren un procedimiento privilegiado seguro y auditado. No hay master secret HTTP ni se asigna rol administrativo al aceptar una invitación ordinaria.

**FR-02 — Invitación privada.** Un operador o `tenant_admin` invita email a Tenant y selecciona Applications ordinarias de ese Tenant; apps administrativas reservadas requieren operador por su flujo separado. Invitación conserva aplicaciones concedidas y actor. Tras presentar token válido a `/v1/invitations/context`, Auth revela contexto mínimo y modo NEW/EXISTING; antes no revela existencia de User. **NEW** exige `newPassword` + confirmación y crea cuenta/Credential con email verificado por la invitación. **EXISTING** exige `currentPassword` verificada contra Credential actual, User activo y email verificado coincidente; añade Membership/ApplicationAccess sin modificar Credential, y no crea sesión ni tokens ni exige SSO/OIDC. Ambas ramas rechazan campos de credencial de la otra. El servidor decide rama transaccionalmente con UNIQUE email: si desde context NEW el email pasó a existir, devuelve 409 `INVITATION_CONTEXT_CHANGED` sin consumir token ni sobrescribir password; UI consulta context y pide contraseña actual. Si perdió acceso, usa recovery separado. Invitación ordinaria no concede rol ni reactiva User o Membership suspendida.

**FR-03 — Verificación.** Link de invitación contiene secreto aleatorio de un solo uso almacenado como hash, TTL propuesto 24 h. Contexto se obtiene con `POST /v1/invitations/context` y token en body: válido devuelve 200 con NEW/EXISTING, email enmascarado y tenant/apps; inválido/expirado/usado/revocado devuelve 400 `INVITATION_INVALID` genérico. Contexto no consume ni fija la rama de aceptación. Context y accept usan `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, el mismo limitador acotado definido en arquitectura y Origin/CORS estrictos. UI limpia el token de URL/history inmediatamente al leerlo y no carga recursos de terceros. Reenvío idempotente genera secreto nuevo e invalida el anterior. Invitación vincula Tenant, email, `invitedBy`, Applications y expiración; no hay endpoint de verificación de email separado.

**FR-04 — Password.** Propuesta: un único Credential local tipo password por User; longitud 15–128 Unicode code points, sin trim ni truncamiento. Almacenar únicamente hash Argon2id con parámetros mínimos propuestos de 19 MiB, t=2, p=1, salt aleatorio generado por biblioteca; benchmark y límite de concurrencia previos al uso. No persistir ni loguear password. No imponer reglas artificiales de composición; permitir gestores y pegar. La verificación usa un hash dummy para el camino de cuenta inexistente y un límite acotado antes de calcular hashes; se busca reducir diferencias observables, sin afirmar igualdad perfecta de tiempo. Referencias: [OWASP Password Storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), [OWASP Authentication](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html).

**FR-05 — Login.** Email normalizado + password válido permite autenticar un User activo. La respuesta es indistinguible ante email inexistente, cuenta suspendida o password incorrecto, con status y límites de abuso consistentes. User sin acceso a una app puede autenticarse globalmente, pero no completar una autorización OIDC para esa app.

**FR-06 — OIDC.** App inicia Authorization Code + PKCE S256. BFF genera/valida `state`/`nonce` en callback y guarda PKCE verifier server-side; Auth provider valida client, redirect exacta y PKCE según biblioteca especializada. Auth no implementa protocolo manualmente. Auth valida User, Tenant, Application, Membership y ApplicationAccess vigentes al emitir code y nuevamente al canjearlo. `iat/exp` de token se fijan al instante de decisión serializada, no después de firma/respuesta tardía; AUTH-SPIKE-001 debe demostrar que la biblioteca permite este hook, si no el gate falla y se replantea el contrato. ID token solo para login; access token restringido por audience.

**FR-07 — Refresh.** El BFF guarda refresh token fuera del browser y lo rota en cada uso. Cada refresh vuelve a comprobar User, Tenant, Application, Membership, ApplicationAccess y sesión SSO vigentes. La emisión se serializa con suspensión, recovery y logout global mediante orden de locks/CAS de versión compartido en las filas de estado relevantes, no solo por fila de refresh. El commit de revocación define `t0`; una emisión concurrente queda linealizada completamente antes de `t0` o se rechaza después. Si se detecta reuse, se revoca la familia y también todo access token emitido por esa familia sigue sujeto a su expiración nominal; BFF exige login nuevo. La política estricta trata la respuesta perdida como login nuevo: BFF usa singleflight por sesión/token y no reintenta ciegamente un refresh ambiguo.

**FR-08 — Logout.** Logout local termina cookie/sesión del BFF. Logout central cierra la sesión NEXO e impide nuevos refresh para sus autorizaciones. Access tokens ya emitidos pueden seguir válidos hasta `exp`; no se promete revocación global inmediata ni se requiere realtime en este corte.

**FR-09 — Recuperación.** Solicitud de recovery siempre da respuesta genérica. Una solicitud nueva invalida tokens de recovery previos en la misma transacción; el token tiene TTL propuesto de 30 min y se persiste como hash. Al cambiar password se consume token, actualiza Credential y revoca sesiones centrales, códigos aún no canjeados, autorizaciones y familias de refresh del User en una transacción coordinada por versión/locks. El usuario debe volver a autenticarse. Confirmar el cambio por email.

**FR-10 — Email adapter.** Mensajes de invitación y recovery salen mediante adapter; desarrollo usa SMTP sandbox local. MVP persiste estado pending antes de enviar post-commit, responde `202 Accepted` genérico y registra estado de entrega failed/pending sin almacenar bearer token. Fallo SMTP queda visible a operador y requiere resend auditado; resend rota token e invalida anterior. No se promete retry durable ni outbox ni se almacena token en claro para enviar más tarde. Una caída entre commit y envío se recupera con resend. Antes de exposición pública se requiere remitente verificado y controles antiabuso.

**FR-11 — APIs de administración.** Las rutas exigen access token con audiencia `nexo-auth-management`, scopes allowlisted para el rol y grants vigentes cargados/validados en servidor; no confiar en role claims desactualizados. Emisión de ese token requiere app administrativa, Membership y ApplicationAccess vigentes. Todas las rutas platform requieren `platform_operator` + `platform:manage`. Las rutas tenant-scoped requieren respectivamente `tenant:invitations:write`, `tenant:members:write` o `tenant:access:write`, asignados en servidor solo al rol vigente y contexto autorizado según la matriz de contratos. `platform_operator` gestiona tenants, Applications, clientes técnicos y concesión/revocación explícita de `tenant_admin`; ambos roles administran recursos ordinarios dentro de scope autorizado. Solo operador modifica apps administrativas reservadas, sus clients/accesos y roles. `tenant_admin` no administra User global, OAuth clients ni roles, no opera fuera de su Tenant, no invita a apps administrativas ni muta su Membership administrativa u otras con rol administrativo vigente. Cuentas operador nuevas requieren procedimiento privilegiado separado y auditado.

**FR-12 — Aislamiento.** Toda lectura/mutación contextual recibe Tenant derivado de credencial/cliente validado o principal autenticado; jamás se toma un Tenant arbitrario del body como autorización. Application y Membership de ApplicationAccess deben compartir Tenant.

**FR-13 — Errores y límites.** APIs propias usan envelope unificado definido en `mvp-contracts.md`; protocolo OIDC conserva errores estándar. Respuestas públicas no revelan existencia de cuentas, secretos, stack, SQL ni configuración. Login, invitation y recovery aplican límites definidos en `architecture-mvp.md`; logs excluyen credenciales, tokens, cookies y links/códigos.

## Defaults temporales de sesión

- Access token: 300 s.
- Clock skew tolerado: 30 s.
- Ventana máxima nominal de autorización tras suspender estado, cuando consumidor valida cada operación: 330 s (300 s de token + 30 s de skew). No equivale a latencia real de propagación.
- Sesión central: 8 h absoluto, 30 min idle. Al vencer, no se emite refresh nuevo y se requiere login.
- Ticket de Realtime (cuando el flujo entre BFF y Realtime se integre): `authValidUntil` igual al `exp` del access token vigente validado por BFF; lease RT `<= min(authValidUntil, issuedAt + 300 s)`, con `issuedAt` del ticket. No recalcular desde conexión ni sumar una segunda ventana de 300 s.

Estos valores son propuestas técnicas no acordadas como política final; requieren review de seguridad/usabilidad antes de implementación y contrastarse con los contratos compartidos.

## Requisitos no funcionales

**NFR-01 Seguridad:** TLS en superficies expuestas; secretos externos al repo; hash de password; cookies BFF `Secure`, `HttpOnly`, `SameSite` y protección CSRF para mutaciones; state/nonce/PKCE; redirects por allowlist exacta.

**NFR-02 Consistencia:** invariantes de unicidad y pertenencia se refuerzan en PostgreSQL; operaciones multi-registro y refresh son transaccionales.

**NFR-03 Diagnóstico:** logs estructurados, request ID, métricas por ruta/resultado sin PII, health/readiness y error público estable.

**NFR-04 Portabilidad:** configuración validada al arranque, lockfile, PostgreSQL también en desarrollo, tests como gate de CI futuro.

## Criterios de aceptación

1. Invitación NEW válida verifica email y crea Credential una vez; replay/expiración/reemplazo no habilita cuenta.
2. Invitación EXISTING requiere primero token válido y luego `currentPassword` correcta, User activo y email verificado coincidente; no toca Credential ni crea SSO/access token. Context NEW seguido de creación concurrente devuelve `INVITATION_CONTEXT_CHANGED` sin consumir token ni cambiar credencial. Ataque de invitante que conoce email no puede reemplazar password ni descubrir existencia antes del token.
3. Usuario autenticado sin acceso a Application no obtiene authorization code/token para ella.
4. Suspender User/Tenant/Application/Membership/Access después de emitir code y antes del exchange impide emitir tokens. Barrier decisión→suspensión commit→firma/response tardía comprueba que no extiende `exp`; biblioteca debe permitir ligar `iat/exp` al instante de decisión o falla gate.
5. Usuario con acceso vigente completa OIDC Code + PKCE y BFF recibe claims issuer/audience/exp acordados.
6. Redirect no registrado y PKCE faltante/incorrecto fallan antes de emitir/canjear code.
7. Login/recovery no permite enumerar cuentas por contenido/status ni fuerza bruta sin rate limit.
8. Refresh concurrentes no dejan dos descendientes; reuse revoca familia completa, incluido hijo de la petición ganadora.
9. Refresh compitiendo con suspensión/recovery/logout se linealiza respecto del commit `t0`; no hay refresh válido emitido post-`t0`. Barrier tests controlan decisión→suspensión→firma y relojes separados issuer/consumer; no se suma TTL tras respuesta tardía.
10. Logout central bloquea refresh/code exchange; token previamente emitido expira dentro de ventana nominal.
11. Tenant admin no puede cruzar Tenant, suspender User global, editar OAuth client, conceder roles, invitar/otorgar acceso a apps administrativas reservadas ni mutar Membership administrativa propia o ajena; cada ruta exige el scope y grant vigente definido en la matriz.
12. Cambio de password invalida sesiones SSO, codes no canjeados, autorizaciones y refresh families en una transacción.
13. Delivery email retorna 202 genérico; fallo queda visible, resend rota token y no hay bearer guardado para retry.
14. Errores propios respetan envelope/status declarados; OIDC conserva errores estándar.
15. Ningún token, password, cookie o código secreto aparece en respuesta de error o log.

## GATE AUTH-SPIKE-001 — biblioteca e integración OIDC

Antes de implementar flows de protocolo, validar al menos una biblioteca candidata mantenida, soporte de Authorization Code + PKCE S256, callbacks/redirect matching, firma y rotación de keys (`kid`), persistencia de codes/sessions/refresh grants, hooks/adapters posibles en Fastify, threat advisories recientes y pruebas del caso de refresh concurrente/reuse. El spike entrega decisión registrada, versión exacta y matriz de capacidades/limitaciones. Si no hay candidata que satisfaga seguridad y persistencia, pausar solo el trabajo OIDC y revisar el perfil; no reemplazar por protocolo propio. No hace falta elegir la librería para aprobar esta especificación.

## Fuera del MVP

Registro público; usuarios anónimos; federation externa; MFA/passkeys; SCIM; RBAC de aplicación; permisos multi-rol complejos; SLO multi-región; revocación instantánea de access tokens; notificaciones Auth→Realtime; cliente OIDC público sin BFF; borrado/anonymización con políticas regulatorias. Cada punto necesita una especificación y un threat review propios.

## Referencias

- [RFC 9700 — Best Current Practice for OAuth 2.0 Security](https://www.rfc-editor.org/rfc/rfc9700.html).
- [OpenID Connect Core 1.0](https://openid.net/specs/openid-connect-core-1_0.html).
- [Fastify Hooks](https://fastify.dev/docs/latest/Reference/Hooks/).
- [AUTH-CAP-001](AUTH-CAP-001-identity-platform.md), [contratos](../../api/mvp-contracts.md), [datos](../../data-model-mvp.md) y [pruebas](../../testing.md).
