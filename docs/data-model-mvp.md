# Modelo de datos MVP — Auth

**Estado:** propuesta lógica/física inicial sobre PostgreSQL. Requiere migraciones revisadas; no equivale a schema implementado. PK/FK/UNIQUE/CHECK son la autoridad final para invariantes que el motor puede expresar.

## Tablas y ownership

| Tabla | Campos relevantes propuestos | Constraints/índices clave |
|---|---|---|
| `users` | `id`, `status`, `display_name` (NULL, 1-80 chars), `security_version`, `created_at`, `updated_at`, `disabled_at` | PK; status acotado; `display_name` completado en registro (AUT-14); CAS version al cambiar estado global/password |
| `user_emails` | `id`, `user_id`, `email_normalized`, `verified_at`, `is_primary` | UNIQUE email normalizado según política global; FK user; índices lookup |
| `credentials` | `id`, `user_id`, `kind`, `secret_hash`, `created_at`, `changed_at`, `disabled_at` | FK user; `kind=password`; máximo una credential password activa por user; hash no recuperable |
| `tenants` | `id`, `name`, `status`, `security_version`, timestamps | PK; status acotado; CAS version |
| `memberships` | `id`, `tenant_id`, `user_id`, `status`, `security_version`, timestamps | FK; UNIQUE (`tenant_id`,`user_id`); índices por tenant/status y user/status; CAS version |
| `applications` | `id`, `tenant_id`, `name`, `status`, `self_signup` (`false` por defecto), `home_url` (nullable), `security_version` | FK tenant; UNIQUE tenant+slug; índice tenant/status; `self_signup` habilita registro abierto (AUT-14); `home_url` es la portada pública de la app para "Volver a {App}" (AUT-7): CHECK `applications_home_url_check` (<= 2048, `^https?://` sin espacios) y regla fina en `src/access/home-url.ts`; CAS version |
| `oauth_clients` | `id`, `application_id`, `client_id`, `client_type`, `secret_hash`/referencia secreta, `status` | UNIQUE client_id; FK application; secrets de cliente no legibles; nunca guardar secret en claro |
| `oauth_redirect_uris` | `client_id`, `redirect_uri` | FK client; UNIQUE client+URI; comparación exacta; no wildcard en MVP |
| `oauth_post_logout_redirect_uris` | `id`, `oauth_client_id`, `post_logout_redirect_uri`, `created_at` | FK client `ON DELETE CASCADE`; UNIQUE client+URI; a dónde vuelve la persona después del logout (AUT-17); comparación exacta; mismas reglas que `oauth_redirect_uris` |
| `application_accesses` | `id`, `tenant_id`, `membership_id`, `application_id`, `status`, `security_version`, timestamps | FK compuesto que fuerza mismo Tenant; UNIQUE membership+application; índices tenant/app y membership/status; CAS version |
| `invitations` | `id`, `tenant_id`, `email_normalized`, `token_hash`, `expires_at`, `consumed_at`, `revoked_at`, `invited_by_id`, `delivery_status`, `delivery_attempted_at`, `created_at` | token hash único; tenant/inviter FK; lifecycle por consumed/revoked/expiry; delivery independiente (`pending/sent/failed`); UNIQUE parcial tenant+email con consumed/revoked NULL |
| `invitation_applications` | `invitation_id`, `tenant_id`, `application_id`, `created_at` | PK invitation+app; FK tenant+Application para misma org; no cambiar scopes al aceptar |
| `request_idempotency` | `actor_id`, `tenant_id`, `route`, `key_hash`, `request_hash`, `result_ref`, `status`, `safe_response`, `expires_at` | UNIQUE actor+tenant+route+key; TTL 24 h; `result_ref` identifica invitación destino; safe_response sin bearer/secret; varias keys pueden apuntar al mismo recurso |
| `platform_role_grants` | `id`, `user_id`, `role` (`platform_operator`), `status`, `granted_by_id`, timestamps, `revoked_at` | FK user; UNIQUE user+role activo; role CHECK allowlist; auditoría de grant/revoke |
| `tenant_role_grants` | `id`, `membership_id`, `role` (`tenant_admin`), `status`, `granted_by_platform_user_id`, timestamps, `revoked_at` | FK Membership; UNIQUE membership+role activo; role CHECK allowlist; solo grant explícito de operador |
| `password_recovery_tokens` | `id`, `user_id`, `token_hash`, `expires_at`, `consumed_at` | hash único; index user/expiration; un uso |
| `sso_sessions` | `id`, `user_id`, `auth_time`, `security_version`, `created_at`, `last_seen_at`, `absolute_expires_at`, `revoked_at` | FK user; `auth_time` para claims OIDC conforme necesidad; index active expiry; CAS version |
| `oauth_authorizations` | `id`, `session_id`, `client_id`, `application_id`, `tenant_id`, `created_at`, `expires_at`, `revoked_at` | FK; index client/session/status; autorización explícita y scope acotado |
| `authorization_codes` | `code_hash`, authorization/client, PKCE challenge/method, `expires_at`, `consumed_at` | code hash único; corta expiración; consumo atómico; sin guardar code en claro |
| `refresh_token_families` y `refresh_tokens` (**no se crean**, AUT-16 D12) | — | La familia es el `grant_id` de `oidc_payloads` (hash del id, `grant_id`, `consumed_at`, `exp` en el payload): un reuse (`consumed_at` presente) borra el Grant y todos sus tokens, y deja `auth.refresh.reuse_detected` en `audit_events`. Las dos filas de abajo quedan como diseño original, sin implementar. |
| `refresh_token_families` | `id`, `authorization_id`, `user_id`, `created_at`, `expires_at`, `revoked_at`, `reuse_detected_at` | FK; index user/status y authorization/status |
| `refresh_tokens` | `id`, `family_id`, `token_hash`, `parent_id`, `issued_at`, `expires_at`, `consumed_at`, `revoked_at` | hash único; index family/expiry; solo un descendiente activo por familia según estado |
| `audit_events` | actor/tenant/resource/action/time/request ID y metadata permitida | append-only lógico; índices tenant/time y resource; metadata sin secreto/PII excesiva |
| `audit_events` (AUT-8, AUT-14) | `id` uuidv7, `occurred_at`, `action` (CHECK `auth.login.succeeded`/`auth.login.failed`/`auth.signup.code_requested`/`auth.signup.code_failed`/`auth.signup.account_created`/`auth.signup.app_linked`/`auth.refresh.reuse_detected`/`auth.logout`/`auth.user.suspended`/`auth.user.reactivated`, AUT-16), `actor_user_id` NULL FK RESTRICT, `tenant_id` NULL, `request_id`, `ip` inet NULL, `metadata` jsonb | trigger que rechaza `UPDATE`; metadata objeto <= 2048 bytes (`emailHash`, `clientId`, `reason`, `access`, `addedAccess`, `accountExists`; nunca password ni email en claro); índices `(occurred_at)` y `(actor_user_id, occurred_at)`; `DELETE` abierto para la retención (AUT-13) |
| `login_throttle` (AUT-8, AUT-14) | `scope` (`login_email`/`login_ip`/`signup_email`/`signup_ip`/`signup_verify_ip`/`signup_verify_email`), `key_hash` bytea (SHA-256, 32 B), `tat` timestamptz | PK `(scope, key_hash)`; GCRA: `tat` = theoretical arrival time; sin índice de `tat` hasta el job de limpieza (S2) |
| `signup_challenges` (AUT-14) | `id` uuidv7, `interaction_uid` (1-128), `client_id`, `application_id` FK `applications`, `email_normalized` (`COLLATE "C"`, minúsculas <= 254), `code_hmac` (32 B), `attempts` (0..5), `created_at`, `expires_at`, `verified_at`, `consumed_at`, `superseded_at` | CHECKs de formato/estado/expiración (`consumed_at IS NULL OR verified_at IS NOT NULL`); UNIQUE parcial `(interaction_uid)` WHERE `consumed_at IS NULL AND superseded_at IS NULL` |

El modelado separa Application por Tenant de OAuth client técnico. El panel tenant-admin es una Application reservada dentro de cada Tenant; la consola platform es una Application reservada dentro del Tenant de sistema. Ambas usan `applications`/`oauth_clients` normales, sin tabla duplicada de management clients. `tenant_id` redundante solo se acepta con FK compuesta. Scopes derivan de grants vigentes y ApplicationAccess activa al panel del Tenant, validados server-side. No hay master secret. Bootstrap crea grant de operador y marca one-shot en el mismo commit.

## Invariantes de integridad

En AUT-15, un desafío vivo puede estar pendiente, verificado, vencido o agotado. En todos esos estados
`consumed_at` y `superseded_at` siguen nulos. Vence a los 600 s y admite hasta cinco intentos reservados de forma
atómica. Una verificación correcta habilita 900 s para completar un perfil nuevo, dentro de la vida de la interacción.
El vínculo de una cuenta existente consume el desafío al verificar. El alta nueva lo consume junto con la cuenta.
Un reenvío marca `superseded_at` en el anterior. El índice parcial sobre `interaction_uid` de filas reemplazadas
permite reconocer su HMAC y responder `CODE_EXPIRED` sin guardar el código en claro.

1. Membership conecta exactamente un User y Tenant; no se duplican pares.
2. Application pertenece a un único Tenant.
3. ApplicationAccess apunta a Membership y Application del mismo Tenant; una asociación por par.
4. OAuth client solo pertenece a una Application; redirect URIs se registran individualmente y comparan exactamente.
5. Token de invitación, recovery, authorization code y refresh token se persiste como hash, no valor bearer en claro. Invitación válida verifica email para NEW; no existe token separado de verificación.
6. Cada token de un solo uso puede consumirse una vez mediante update condicional/constraint.
7. Cambio de estado global, tenant, membership, app o access bloquea nuevas autorizaciones; estado de una membership no altera las de otros Tenants.
8. Estados se representan con conjunto finito validado (enum/check o tabla de catálogo justificada).
9. Campos sensibles no se copian a audit metadata.
10. Cada `invitation_applications` referencia Application del mismo Tenant que la invitación.
11. Los grants solo aceptan roles enumerados; ningún flujo de invite crea/revoca `tenant_role_grants`.
12. `tenant_admin` está asociado a una Membership y su Tenant; el rol no puede existir separado de esa pertenencia.
13. El bootstrap del operador es one-shot protegido por una marca durable transaccional; no se vuelve a habilitar por limpiar una variable o reintentar el request.
14. Invitación abierta se define como `consumed_at IS NULL AND revoked_at IS NULL`; expiradas se marcan revoked dentro de la transacción antes de crear otra. No usar `now()` en predicate de índice parcial.
15. Invitación ordinaria nunca concede rol ni reactiva Membership suspendida.
16. Grant admin solo existe si Membership activa y ApplicationAccess activa al panel administrativo reservado del Tenant.

## Índices y access paths

Diseñar índices desde consultas de flujo: resolución de User por email normalizado; membresías activas de User por Tenant; aplicaciones activas de Tenant; acceso por Membership+Application; cliente por `client_id`; code/refresh por hash; sesiones/familias activas de User. Revisar `EXPLAIN` con volúmenes de demo representativos antes de optimizar; evitar índices duplicados de constraints UNIQUE.

## Límites transaccionales

- **Aceptar invitación — NEW:** lock invitation row, comprobar token hash/expiry/unused/email destino y decidir rama en servidor; el modo de context/cliente no es autoritativo. Exigir `newPassword` + `passwordConfirmation` coincidentes, sin `currentPassword` u otros campos de credencial. Create User+email verified+Credential+Membership+ApplicationAccess desde `invitation_applications`, consumir invite y escribir audit en una transacción. UNIQUE email normalizado resuelve carreras: si el email pasó a existir desde context NEW, abortar sin consumir token con 409 `INVITATION_CONTEXT_CHANGED`; pedir nuevo context y `currentPassword`, nunca sobrescribir Credential ni cambiar de rama automáticamente. Toda falla revierte conjunto. No revelar rama existente/nueva antes de token válido.
- **Aceptar invitación — EXISTING:** después de validar token, comparar `currentPassword` con Credential actual y exigir User activo y email verificado coincidente; rechazar `newPassword`, confirmación u otros campos de credencial. No requiere SSO ni crea sesión/tokens. Bloquear invitation/User/Credential/Membership/access o validar sus versiones dentro de la decisión transaccional para evitar aceptar una contraseña reemplazada concurrentemente. Añadir solo Membership/ApplicationAccess faltantes desde scopes. Membership activa existente no se duplica; User o Membership suspendida rechaza sin reactivarla y exige acción autorizada separada. Consumir invite; nunca modifica Credential ni grants. Cuenta perdida sigue recovery.
- **Entrega email:** crear/rotar token hash y marcar `delivery_status=pending` en commit; enviar post-commit. Actualizar delivery `sent` o `failed` sin persistir bearer plaintext. Respuesta 202 genérica. Fallo SMTP queda visible a operador; no hay retry durable ni outbox. Caída después del commit se recupera con resend auditado que rota hash e invalida token anterior.
- **Idempotency de invitación:** persistir cada `Idempotency-Key` por actor+tenant+route+hash key y request hash canonizado en `request_idempotency` durante 24 h. En create y resend, registrar `result_ref` con el ID de la invitación destino y `safe_response` con DTO seguro (invitationId/deliveryStatus, sin token) en la misma transacción que crea/rota la invitación y audita la operación. Misma key/payload retorna ese resultado previo; key igual/payload distinto da 409. Keys distintas pueden referir el mismo recurso. Índice UNIQUE parcial en invitation abierta tenant+email previene duplicados; como expiry no entra en predicado, expiradas se revocan transaccionalmente antes de insertar. Resend requiere Idempotency-Key: repetición de key no rota segundo token; key distinta es resend intencional auditado que rota hash. La respuesta idempotente no reintenta el envío post-commit ni promete delivery durable.
- **Recovery:** nueva solicitud invalida tokens previos en transacción. Completar recovery usa lock/CAS común con sesión y grants, consume token, cambia hash password, incrementa auth/security version y revoca todas las sesiones SSO, authorization grants, codes no canjeados y refresh families. Revocation commit es `t0` de linealización; replay falla.
- **Authorization code:** antes de emitir code, decisión de autorización serializada lee/lockea estados actuales y asigna `iat/exp` al instante de esa decisión. Si firma/respuesta se demora, no recalcular ni extender expiración. Code exchange vuelve a bloquear/validar versiones de User/Tenant/Application/Membership/Access/session y `consumed_at IS NULL AND expires_at > now()`; code se consume una vez. Suspensión comprometida antes del exchange impide tokens. Spike debe verificar que biblioteca permite fijar expiración a tiempo de decisión; si no, revisar garantía/perfil.
- **Refresh concurrente y revocación:** orden global de locks (security version User → Tenant → Application → Membership → ApplicationAccess → SSO session/grant → refresh family/token, por ID). Suspensión, recovery, logout, code exchange y refresh usan el mismo orden o CAS version para evitar TOCTOU/deadlocks. Refresh valida filas vigentes y emite hijo/access solo si versiones siguen actuales. Commit de revocación es `t0`: emisión se linealiza pre-`t0` o se rechaza post-`t0`. Reuse revoca familia e invalida todos sus refresh descendants, incluido hijo del ganador concurrente; conservar token consumido/evidencia hasta family expiry + skew. Access token ya emitido antes de detectar reuse mantiene solo expiración fijada al instante de su decisión; operaciones de management vuelven a comprobar estado.
- **Idle y absolute expiry:** `sso_sessions.last_seen_at` se actualiza solo en actividad Auth válida y refresh exitoso; absolute expiry es `created_at + 8h` no deslizante, idle expiry `last_seen_at + 30min`. `auth_time` se asigna con reloj del servidor. Use clock injectable/fake en tests para que boundaries sean deterministas.
- **Administración y bootstrap:** role grant, suspensión y access toman locks/versiones de seguridad y audit event en la misma transacción. Grant `tenant_admin` requiere primero Membership activa y ApplicationAccess al panel administrativo del Tenant. Validar matriz de scopes/rutas del contrato con estados vigentes: apps administrativas reservadas, sus accesos/clients y roles solo los modifica operador; `tenant_admin` no muta Membership administrativa propia ni otra con rol administrativo vigente. Invitaciones ordinarias no conceden acceso a esas apps. Bootstrap operator crea grant y marca `bootstrap_consumed` dentro de transacción; no guarda master secret HTTP. Consola platform y panel tenant usan Applications/OAuth clients regulares reservados.

## Retención y migración

Tokens expirados se limpian por job con ventana de seguridad; tokens consumidos de refresh se conservan hasta expiración de familia + skew para detectar reuse. Definir retención de datos personales con requisitos de privacidad antes de producción. Migraciones versionadas, pequeñas y expand-contract para cambios incompatibles. Prohibido depender de sincronización automática de ORM como fuente de verdad del schema. Diseñar plan de backup/restore y prueba de restore para un entorno productivo.


## Actualización AUT-6

- `oidc_payloads` (kind, id_hash SHA-256 bytea, payload jsonb sin jti, grant_id, uid, expires_at, consumed_at): adapter de la librería; resuelve `oauth_authorizations` y `authorization_codes` en S1 (no se crean esas tablas).
- `oidc_payloads.account_id` (AUT-18, text, índice parcial `WHERE account_id IS NOT NULL`): cuenta dueña del payload (raíz `accountId`; en la Interaction, `result.login.accountId` y si no `session.accountId`). Suspensión (AUT-18): en una transacción, `FOR UPDATE` del user, `status=suspended`, `security_version+1`, `sso_sessions` revocadas (`security_version`) y `DELETE FROM oidc_payloads WHERE account_id = user`; reactivar solo vuelve `status=active` y no revive nada.
- Logout central (AUT-20): `revokeCentralSession` (`src/oidc/revocation.ts`) borra en UNA transacción los payloads de los Grants de la sesión, los `Grant` y la `Session` de `oidc_payloads`, pone `sso_sessions.revoke_reason = 'logout'` y registra `auth.logout` (`metadata: { clientId: string | null, reason: 'rp_logout' | 'switch_account' }`). El commit es `t0`.
- `sso_sessions` agrega `oidc_session_uid` y `revoke_reason` (expired, reauthenticated, logout, security_version); UNIQUE parcial por uid vigente.
