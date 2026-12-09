# AUT-25 · Administrar una app propia: direcciones, personas nuevas, secreto nuevo, pausa y borrado

<!-- Issue de la épica "Consola de NEXO" (código PROVISORIO). Fecha: 2026-12-09. Rama: feat/AUT-25-administrar-app, sacada de
`dev` DESPUÉS de que AUT-24 esté mergeada. Decisión: ADR AUTH-012 d10, d11, d13, d14, d15, d19, d20.
Orquestado por Opus; crítico Fable; implementa Sonnet; revisa Opus. -->

**Sprint:** a definir (épica Consola) · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`docs/adr/AUTH-012-self-service-app-console.md`, `docs/issues/AUT-22.md` (`revokeClientArtifacts`), `docs/issues/AUT-24.md`
(validación, `getOwnedApp`, frenos) y `docs/issues/AUT-18.md` (revocar en una transacción, "reactivar no revive").
Estándares: `~/.claude/standards/backend-architecture-standards.md`, `database-architecture-standards.md`.
**Trazabilidad:** AUTH-012 · diseño E, J1, J2, J3 (`_consola-canvas/project/E-Administrar-app.dc.html`, `J1-Secreto-nuevo.dc.html`,
`J2-Pausar.dc.html`, `J3-Eliminar.dc.html` y sus `Tab-*`/`Desk-*`).
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** AUT-24 → **AUT-25**. **En paralelo con AUT-26** (los dos tocan `src/account/routes.ts`: el segundo en mergear
resuelve el conflicto). **Bloquea a** AUP-20.

---

## 🎯 Objetivo

Que el dueño pueda cambiar las direcciones de su app, prender o apagar "Acepta personas nuevas", generar un secreto nuevo
(que invalida el anterior en el acto, sin cortar sesiones), pausar y reactivar la app (nadie entra mientras tanto, no se
borra nada) y eliminarla para siempre (las cuentas NEXO siguen).

**Qué hay hoy (verificado):** el canje compara el secreto contra la base en cada llamada, sin caché
(`src/oidc/adapter.ts:204-217`): reemplazar `secret_hash` invalida el anterior en el request siguiente. La librería cachea
el Client por hash de sus propiedades (`oidc-provider/lib/models/client.js:591-600`): un cambio de URIs vale en el request
siguiente. Las FK que frenan un borrado: `oauth_clients.application_id`, `application_accesses` (FK compuestas),
`signup_challenges.application_id`, `memberships.tenant_id`, `applications.tenant_id`
(`migrations/1795798773001_organization.sql`, `1795798773002_oauth-clients.sql:7`, `1796320143284_signup.sql:18`); las URIs
caen en cascada. `audit_events` no tiene FK a tenant (`1795798773006_audit-events.sql:7-20`).

## 📜 Contrato

Comunes a todas: **Orden de errores** (el primero que aplica gana): 403 `ACCESS_DENIED` por Origin (`requirePortalOrigin`, primer `onRequest`, solo mutaciones) → 401 `UNAUTHENTICATED` / 403 `ACCESS_DENIED` sin acceso a la consola (`requireAccount`, segundo `onRequest`, AUT-23 D4) → 429 `RATE_LIMITED` (`account_write`, tercer `onRequest`, solo mutaciones, igual que AUT-24 D7) → 400 de schema (Fastify) → 404 `NOT_FOUND` → 409 → 400 `VALIDATION_FAILED` con `details` (lo valida el handler, después de comprobar que la app existe, es de la persona y no está suspendida; igual que el DELETE). `Cache-Control: no-store`, **404 `NOT_FOUND` si la app no existe o no es de la persona**, y **409 `{ type:
"conflict", code: "APP_SUSPENDED" }`** si la app está `suspended` por NEXO, **también en el DELETE** (decisión de Juan del
2026-12-09, D-1, AUTH-012 d14).

**`PATCH /v1/portal/account/apps/:clientId`** — cualquier subconjunto no vacío de:

```jsonc
{ "homeUrl": "https://…", "redirectUri": "https://…", "postLogoutRedirectUri": null /* o "" o URL */, "acceptsNewPeople": false }
// 200 { "data": { "app": AppDetail } }   (AppDetail de AUT-24)
```

400 `VALIDATION_FAILED` con los mismos `details` de AUT-24 (body vacío o campo extra → 400 sin `details`). Si
`postLogoutRedirectUri` viene `null`/`""`, queda la `homeUrl` resultante (la nueva si también vino).

**`POST /v1/portal/account/apps/:clientId/secret`** (body `{}`) → 200 `{ "data": { "clientSecret": "…" } }`.

**`POST /v1/portal/account/apps/:clientId/pause`** y **`/resume`** (body `{}`) → 200 `{ "data": { "app": AppDetail } }`.
Idempotentes: pausar una pausada o reactivar una activa → 200 sin cambios ni auditoría.

**`DELETE /v1/portal/account/apps/:clientId`** (body `{ "confirmName": "Brújula" }`) → 204. `confirmName` (con `trim`)
distinto del nombre → 400 `VALIDATION_FAILED` `details: [{ "field": "confirmName", "code": "MISMATCH" }]`. App
`suspended` → 409 `APP_SUSPENDED` (se chequea después del 404 y antes de comparar `confirmName`).

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | Todas las operaciones en `src/account/apps.ts`, cada una en **una transacción** que empieza con `SELECT … FROM applications a JOIN oauth_clients c … WHERE c.client_id = $1 AND a.owner_user_id = $2 FOR UPDATE OF a` (sin fila → 404). | Orden de locks de `data-model-mvp.md:76` (Application antes que accesos y artefactos); dos operaciones sobre la misma app se serializan. |
| D2 | **PATCH:** valida con `validateAppInput` en modo parcial (AUT-24 D1); actualiza `home_url`, `self_signup`, `updated_at`; si cambian las URIs, `DELETE` + `INSERT` de la fila del client en `oauth_redirect_uris` / `oauth_post_logout_redirect_uris`. El `DELETE` borra todas las filas del client en esa tabla: es correcto porque una app con dueño tiene **exactamente una** redirect URI y **a lo sumo una** post-logout (las de la consola nacen así, AUT-24; `app:owner` exige lo mismo para asignar dueño, AUT-27 D3). Si alguien carga más filas a mano por SQL, el PATCH las reemplaza por una sola: se documenta en el código. Si la app tiene `home_url` `NULL` (Brújula del seed con dueño asignado) y el PATCH deja la post-logout en `null`/`""` sin mandar `homeUrl` → 400 `VALIDATION_FAILED` `[{ field: "homeUrl", code: "REQUIRED" }]`: nunca se guarda una post-logout vacía. Auditoría `app.updated` con `fields` = nombres de los campos que **cambiaron** (si ninguno cambió: 200 sin auditoría). | AUTH-012 d11. Nunca valores en la auditoría. |
| D3 | **Secreto nuevo:** `UPDATE oauth_clients SET secret_hash = $hash, updated_at = $now`; **no** toca `oidc_payloads` ni `security_version`. Auditoría `app.secret_rotated`. | AUTH-012 d10: el anterior deja de servir en el acto; las sesiones abiertas no se cortan. |
| D4 | **Pausar:** `status = 'paused'`, `applications.security_version + 1` (columna de `1795798773001_organization.sql:35`; hoy solo un contador: el código lee únicamente `users.security_version`, `src/sessions/sso-sessions.ts:69`), `revokeClientArtifacts(client, { clientId })`, `app.paused`. Lo que corta el acceso es el `status` (que `authorizeClient` exige `active`) más el borrado de artefactos. **Reactivar:** `status = 'active'`, `app.resumed`; **no** revive nada. Con `status = 'suspended'` → 409 `APP_SUSPENDED`. | AUTH-012 d13 y d14. |
| D5 | **Eliminar**, en este orden y en la misma transacción: `revokeClientArtifacts`; `DELETE FROM signup_challenges WHERE application_id`; `DELETE FROM application_accesses WHERE application_id`; `DELETE FROM oauth_clients WHERE id` (URIs en cascada); `DELETE FROM applications WHERE id`; si el tenant quedó sin applications: `DELETE FROM memberships WHERE tenant_id` y `DELETE FROM tenants WHERE id`. Auditoría `app.deleted` `{ clientId }` (con `tenant_id` del tenant borrado: no hay FK). Con la app `suspended` → 409 `APP_SUSPENDED` sin borrar nada (D-1). | AUTH-012 d15. El tenant se borra solo si quedó vacío: una app de la plataforma con dueño asignado (AUT-27) vive en un tenant compartido. |
| D6 | Rutas en `src/account/routes.ts`. El DELETE lleva body JSON (Fastify lo parsea con `Content-Type: application/json`); sin body o sin `confirmName` → 400. | El servidor también verifica la confirmación: un cliente con un bug no borra por accidente. |
| D7 | Docs: `docs/api/mvp-contracts.md` (sección Consola) y `docs/data-model-mvp.md` (flujos de pausa y borrado). | — |

## ⚠️ Riesgos

- **Carrera entre un alta y el borrado.** Si mientras corre el DELETE alguien está terminando un registro con código
  (`signup_challenges`) o un login que le suma acceso a esta app (`linkApplication`), su INSERT espera el lock de la fila
  de `applications` (la FK toma `FOR KEY SHARE`, que choca con el `FOR UPDATE` de D1) y, cuando el DELETE confirma, falla
  con violación de FK (`23503`) → **500** para esa persona. No deja datos inconsistentes (la transacción del alta se
  deshace) y la ventana es de milisegundos. Se acepta en el MVP; si aparece en logs, el arreglo es mapear `23503` en esos
  caminos a "app no disponible". El test no lo cubre (no es determinista).
- **App suspendida con datos de terceros.** Como el dueño no puede borrar una app suspendida (D-1), sus datos quedan
  hasta que root decida; no hay CLI de borrado en esta tanda (AUTH-012 d14).

## 🚫 Fuera de alcance

- Personas y bloqueo (AUT-26). Suspensión por root (AUT-27). Editar el nombre. Secreto con período de gracia.
- Avisar por email a las personas de una app pausada o borrada.

## 🧱 Límites duros

- El secreto nuevo solo en el 200 de `/secret`. Nada de valores de URL en la auditoría.
- Cada operación es una transacción; un error deja la app como estaba.
- El borrado nunca toca `users`, `user_emails`, `credentials`, `sso_sessions` ni Memberships/accesos de otras apps.

## 🪜 Pasos (tests primero)

1. **DB en rojo:** `test/db/account-manage-app.test.ts` (AC1 a AC7).
2. D1 a D6. Docs (D7), `docs/CHANGELOG.md`, `CLAUDE.md`.
3. `pnpm typecheck`, `pnpm lint`, `pnpm test`.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Direcciones.** PATCH de `redirectUri` → el `/oidc/auth` siguiente con la URI vieja da el error de la librería y con la nueva llega al callback (sin reiniciar el proceso). PATCH con `http://x.example.com` → 400 `HTTPS_REQUIRED` y nada cambia. PATCH `{ "postLogoutRedirectUri": null, "homeUrl": "https://nueva.example.com" }` → la post-logout queda `https://nueva.example.com/`. Un `app.updated` con `fields` exactos y sin URLs. | Validar el PATCH con una regla distinta del alta. |
| AC2 | **Personas nuevas.** `acceptsNewPeople: false` → una cuenta sin acceso que hace login recibe `denied` (sin `reason`); una que ya tenía acceso entra. `true` → la cuenta sin acceso entra (AUT-21). | — |
| AC3 | **Secreto nuevo.** Con un refresh R vigente: POST `/secret` → 200 con un secreto distinto; `/oidc/token` con el viejo → `invalid_client`; con el nuevo, el canje de R → 200 (la sesión no se cortó). Un `app.secret_rotated` sin el secreto. | Rotar borrando `oidc_payloads` (R deja de servir). |
| AC4 | **Pausa.** Con R y un code sin canjear: `/pause` → R y el code `invalid_grant`; login → `reason: "paused"`. `/resume` → R sigue `invalid_grant` (no revive) y un login nuevo entra. Segundo `/pause` seguido → 200 sin otro `app.paused`. | Pausa que solo cambia el `status` (R revive al reactivar). |
| AC5 | **Suspendida por NEXO** (`status = 'suspended'` puesto a mano): PATCH, `/secret`, `/pause`, `/resume` y DELETE (con `confirmName` correcto) → 409 `APP_SUSPENDED`, sin cambios: la app, su client, sus accesos y sus artefactos siguen; sin auditoría. | Dejar que el dueño reactive o borre lo que suspendió root (D-1). |
| AC6 | **Eliminar.** App con 3 personas (una bloqueada), un desafío de registro y refresh vigentes: DELETE con `confirmName: " Brújula "` → 204; no quedan filas de esa app en `applications`, `oauth_clients`, URIs, `application_accesses`, `signup_challenges` ni sus artefactos en `oidc_payloads`; el tenant y sus Memberships desaparecen; las 3 cuentas siguen `active` con su email y su contraseña, y una de ellas sigue entrando a Brújula del seed. `/oidc/auth` con el `client_id` borrado → error de la librería. Un `app.deleted`. `GET /v1/portal/account` ya no la lista y el tope libera un lugar. Con `confirmName: "brujula"` → 400 `MISMATCH` y nada cambia. | Borrar el tenant aunque tenga otras apps; borrar sin revisar `signup_challenges` (FK → 500). |
| AC7 | **Ajena e inexistente:** las 5 operaciones sobre la app de otra persona → 404 y sin cambios; sin Origin → 403 sin cambios. | Filtrar solo por `client_id`. |
| AC8 | La suite previa sigue en verde. | — |

## ❓ Decisiones para Juan

- Ninguna.

## 🔀 Desvíos

- El issue dice que `validateAppInput` "tiene modo parcial" (AUT-24 D1), pero el código no lo tenía: se agregó `validateAppPatch` en `src/account/validation.ts` (mismas reglas, reusa `parseConsoleUrl`) en vez de tocar `validateAppInput`.
- El `afterEach` de `account-create-app.test.ts` no se tocó: no se sumaron tablas con FK a ese archivo y `account-manage-app.test.ts` trae su propio cleanup (incluye `signup_challenges`). Cada archivo `db` levanta su base efímera.

## 📈 Progreso

- 2026-12-09: implementado por back-bd (Sonnet), sin commitear (lo propone la sesión principal tras la revisión). Hecho: `validateAppPatch` (`validation.ts`), `updateOwnedApp`, `rotateOwnedAppSecret`, `setOwnedAppPaused` y `deleteOwnedApp` (`apps.ts`), cinco rutas con `strictValidatorCompiler` y `account_write` (`routes.ts`), `test/db/account-manage-app.test.ts` (16 tests, un `AUT-25-ACn:` por AC) y docs (`mvp-contracts.md`, `data-model-mvp.md`, `CHANGELOG.md`, `CLAUDE.md`). Sin migración (no hay conteos de `migrate('down', N)` que subir).
- Mutaciones que hicieron fallar cada AC (corridas una por una sobre el test del AC y restauradas; todas dejaron el test en rojo):
  - AC1: validar `redirectUri` del PATCH sin la regla HTTPS del alta; PATCH con el validador por defecto de Fastify (coerción de `"true"`); post-logout vacía que no sigue a la `homeUrl`; auditar `homeUrl` aunque no cambie.
  - AC2: que el PATCH ignore `acceptsNewPeople`.
  - AC3: rotar el secreto borrando los artefactos del client (R deja de servir); meter el secreto en la auditoría.
  - AC4: pausar solo con el `status` (sin `revokeClientArtifacts`); pausar sin idempotencia (audita dos veces).
  - AC5: sacar el chequeo de `suspended` del bloqueo de la app.
  - AC6: borrar el tenant aunque tenga otras apps; borrar sin revisar `signup_challenges`; borrar sin revocar artefactos; comparar `confirmName` sin `trim`.
  - AC7: filtrar solo por `client_id` (sin dueño); sacar el Origin de las mutaciones.
  - AC8: suite completa (ver verificación en la entrega).
