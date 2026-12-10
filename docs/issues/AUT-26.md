# AUT-26 · Personas de una app: lista con último ingreso, búsqueda, bloquear y reactivar solo en esa app

<!-- Issue de la épica "Consola de NEXO" (código PROVISORIO). Fecha: 2026-12-09. Rama: feat/AUT-26-personas-app, sacada de
`dev` DESPUÉS de que AUT-24 esté mergeada. Decisión: ADR AUTH-012 d3, d12, d18, d19, d20.
Orquestado por Opus; crítico Fable; implementa Sonnet; revisa Opus. -->

**Sprint:** a definir (épica Consola) · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`docs/adr/AUTH-012-self-service-app-console.md`, `docs/issues/AUT-22.md` (`revokeClientArtifacts`, `last_login_at`),
`docs/issues/AUT-24.md` y `docs/issues/AUT-18.md`. Estándares: `~/.claude/standards/backend-architecture-standards.md`,
`database-architecture-standards.md`.
**Trazabilidad:** AUTH-012 d12 · AUTH-005 §6.1 (suspensión de ApplicationAccess) · diseño F
(`_consola-canvas/project/F-Personas-app.dc.html`, `Tab-F-personas.dc.html`, `Desk-F-personas.dc.html`) y el resumen de E
("[cantidad] personas · [cantidad] bloqueadas").
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** AUT-24 → **AUT-26**. **En paralelo con AUT-25** (conflicto chico en `src/account/routes.ts`). **Bloquea a**
AUP-21.

---

## 🎯 Objetivo

Que el dueño vea quién entró a su app con su cuenta NEXO y cuándo fue la última vez, filtre (todas, con acceso,
bloqueadas), busque por nombre o email, y bloquee (deja de poder entrar a ESA app y se le cierra la sesión en ella) o
reactive a una persona. El dueño figura en la lista y no se puede bloquear.

**Qué hay hoy (verificado):** el bloqueo por app ya tiene representación: `application_accesses.status = 'suspended'`
(`migrations/1795798773001_organization.sql:50-54`), que `authorizeClient` niega (`src/access/authorize-client.ts:34`) y que
el alta abierta no reactiva (`src/access/link-application.ts:15-19`). No hay mecanismo para cambiarlo. `oidc_payloads`
tiene `account_id` indexado (AUT-18) y AUT-22 deja `revokeClientArtifacts` y `last_login_at`.

## 📜 Contrato

Comunes: `Cache-Control: no-store`, **404 `NOT_FOUND` si la app no existe o no es de la persona**. **Orden de errores** (el primero que aplica gana): 403 `ACCESS_DENIED` por Origin (`requirePortalOrigin`, primer `onRequest`, solo mutaciones) → 401 `UNAUTHENTICATED` / 403 `ACCESS_DENIED` sin acceso a la consola (`requireAccount`, segundo `onRequest`, AUT-23 D4) → 429 `RATE_LIMITED` (`account_write`, tercer `onRequest`, solo mutaciones, igual que AUT-24 D7) → 400 de schema (Fastify) → 404 `NOT_FOUND` → 409. El GET no tiene Origin ni freno; el 409 es `APP_SUSPENDED` u `OWNER_NOT_BLOCKABLE`.

**`GET /v1/portal/account/apps/:clientId/people?filter=all|active|blocked&q=<texto>`** (`filter` default `all`; `q`
opcional, 1 a 100 caracteres; otro `filter` → 400)

```jsonc
{ "data": {
  "people": [
    { "userId": "0193…", "name": "Juan" /* o null */, "email": "juan@example.com", "access": "active", "isOwner": true,  "lastLoginAt": "2026-12-09T13:00:00.000Z" },
    { "userId": "0193…", "name": "Ana",   "email": "ana@example.com",  "access": "blocked", "isOwner": false, "lastLoginAt": null }
  ],
  "counts": { "total": 4, "active": 3, "blocked": 1 },  // de toda la app, sin filtro ni búsqueda (incluye al dueño)
  "truncated": false                                      // true si había más de 200 que cumplían filtro y búsqueda
} }
```

Orden: el dueño primero; después `last_login_at DESC NULLS LAST`, nombre, `userId`. Máximo 200 filas.

**`PATCH /v1/portal/account/apps/:clientId/people/:userId`** (Origin del issuer y freno `account_write`, en el orden de errores de "Comunes")

```jsonc
{ "access": "blocked" }   // o "active"
// 200 { "data": { "person": Person } }   (mismo shape que en la lista)
```

Errores: 400 si `access` no es uno de los dos o `:userId` no es uuid; 404 si la persona no tiene acceso a esa app (o la
app no es tuya); **409 `{ type: "conflict", code: "OWNER_NOT_BLOCKABLE" }`** si es el dueño y pide `blocked`; 409
`APP_SUSPENDED` si la app está suspendida por NEXO. Mismo estado que el pedido → 200 sin cambios ni auditoría.

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Lista** (`listAppPeople`, `src/account/people.ts`): accesos de la app (`application_accesses aa JOIN memberships m JOIN users u`, email primario de `user_emails`); `access` = `blocked` si `aa.status = 'suspended'`, si no `active` (la Membership suspendida o el user suspendido globalmente no se muestran distinto: son decisiones de operador). `q`: `lower(q)` con `%` y `_` escapados, `ILIKE` sobre `display_name` y `email_normalized`. `counts` en una segunda query sin filtro. `LIMIT 201` para saber `truncated`. | El diseño pide "Todas / Con acceso / Bloqueadas" y búsqueda por nombre o email. 200 filas alcanzan para el MVP sin paginar (el diseño no tiene "ver más"). |
| D2 | **Bloquear** (`setPersonAccess`), una transacción en el orden de `data-model-mvp.md:76`: app del dueño `FOR UPDATE OF a` → ApplicationAccess de ese user en esa app `FOR UPDATE` (sin fila → 404). Si es el dueño y pide `blocked` → 409. `blocked`: `status = 'suspended'`, `application_accesses.security_version + 1` (columna de `1795798773001_organization.sql:51`; hoy solo un contador: el código lee únicamente `users.security_version`, `src/sessions/sso-sessions.ts:69`; lo que corta es el `status` más `revokeClientArtifacts`), `updated_at`; `revokeClientArtifacts(client, { clientId, accountId: userId })`; auditoría `app.person.blocked` `{ clientId, targetUserId }`. `active`: `status = 'active'`, `updated_at` (no baja `security_version`, no revive nada); `app.person.reactivated`. | AUTH-012 d12: "se le cierra la sesión" en esa app y reactivar exige entrar de nuevo, como AUTH-011 d6. |
| D3 | El bloqueo **no** toca la Membership, la sesión central, `sso_sessions` ni los artefactos de otras apps. | Bloqueo por app ≠ suspensión global (AUT-18). |
| D4 | Rutas en `src/account/routes.ts`; `:userId` con schema uuid. | — |
| D5 | Docs: `docs/api/mvp-contracts.md` (sección Consola) y `docs/data-model-mvp.md` (bloqueo por app). | — |

## 🚫 Fuera de alcance

- Invitar personas (decisión de producto: sin invitaciones por mail). Exportar la lista. Paginación.
- Ver qué otras apps usa una persona (privacidad: solo se ve su relación con ESTA app).

## 🧱 Límites duros

- El dueño solo ve personas con acceso a SU app; nunca un listado global.
- Bloquear es una transacción: o queda bloqueada con sus artefactos de esa app borrados y la auditoría, o nada.

## 🪜 Pasos (tests primero)

1. **DB en rojo:** `test/db/account-people.test.ts` (AC1 a AC6).
2. D1 a D4. Docs (D5), `docs/CHANGELOG.md`, `CLAUDE.md`.
3. `pnpm typecheck`, `pnpm lint`, `pnpm test`.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Lista.** App con dueño (sin ingresos), Ana (ingresó ayer), Martín (hace 3 días) y Lucía (bloqueada): `filter=all` → dueño primero con `isOwner: true`, después Ana, Martín, Lucía; `counts` `{4, 3, 1}`. `filter=blocked` → solo Lucía (counts iguales); `filter=active` → dueño, Ana, Martín. `q=ANA` → Ana; `q=martin@` → Martín; `q=%` → ninguna (escapado). Una persona con acceso a OTRA app del mismo dueño no aparece. | `ILIKE` sin escapar `%`; contar con el filtro aplicado. |
| AC2 | **Bloquear corta esa app y solo esa.** Ana con refresh vigente en esta app y en Brújula del seed: PATCH `blocked` → 200 `access: "blocked"`; su refresh de esta app → `invalid_grant`; el de Brújula → 200; su login a esta app → `denied` con `reason: "blocked"`; su sesión central sigue (`/oidc/auth` de Brújula entra por SSO). Un `app.person.blocked` con `targetUserId`. | Revocar por `account_id` sin filtrar el client (se cae Brújula). |
| AC3 | **Reactivar no revive.** Después de AC2, PATCH `active` → 200; el refresh viejo de esta app sigue `invalid_grant`; un login nuevo entra. Un `app.person.reactivated`. Repetir `active` → 200 sin otra fila de auditoría. | Reactivar que restaura artefactos o que audita cada vez. |
| AC4 | **Alta abierta no deshace el bloqueo.** Con la app abierta y Lucía bloqueada, su login con contraseña → `denied` y su acceso sigue `suspended`. | — |
| AC5 | **Dueño y ajenos.** PATCH `blocked` sobre el dueño → 409 `OWNER_NOT_BLOCKABLE`, sin cambios. Sobre un user sin acceso a la app → 404. Sobre la app de otra persona → 404. Sin Origin → 403. App suspendida por NEXO → 409 `APP_SUSPENDED`. | Permitir que el dueño se bloquee. |
| AC6 | **Último ingreso real.** Un login con canje del code de Ana actualiza su `lastLoginAt` en la lista (AUT-22 D7). | — |
| AC7 | La suite previa sigue en verde. | — |

## ❓ Decisiones para Juan

- Ninguna.

## 📈 Progreso

- 2026-12-09: issue armado por el orquestador (Opus) sobre AUTH-012.
- 2026-12-10: implementado (Sonnet): `src/account/people.ts` (`listAppPeople`, `setPersonAccess`), rutas GET/PATCH en `routes.ts`, `withOwnedApp`/`LockedApp` exportados de `apps.ts`, docs (`mvp-contracts.md`, `data-model-mvp.md`, `CHANGELOG.md`, `CLAUDE.md`), `.vitest/` en `.gitignore` (artefacto del reporter JSON) y `test/db/account-people.test.ts` (AC1 a AC6). Una sesión anterior se cortó a medias; se auditó contra el contrato y se completó.
- 2026-12-10: fix del escape del `ILIKE`: en el template literal de JS la barra invertida no llegaba al SQL (el patron y el `ESCAPE` estaban mal escritos); ahora se escribe con doble barra y `q=%`, `q=_` y `q=\` son literales.
- 2026-12-10: fix de la revisión (ALTA): el 409 `OWNER_NOT_BLOCKABLE` se esquivaba con el UUID del dueño en mayúsculas (comparación de strings en JS contra un uuid de Postgres). Ahora `is_owner` sale de SQL (`m.user_id = a.owner_user_id`) sobre la fila bloqueada y el `userId` canónico sale de la fila (revocación, auditoría y respuesta). Test AC5 con mayúsculas (409, sin cambios, sin revocar ni auditar). El test de escape usa una persona con `%`, `_` y barra invertida. Documentado que la app suspendida da 409 antes del 404.
- Desvíos menores fuera de alcance: en "Administrar una app" (AUT-25) de `mvp-contracts.md` se precisó que el 400 de schema es `VALIDATION_FAILED`, el JSON roto `BAD_REQUEST` y que secret/pause/resume/DELETE sin body dan 400; comentarios de `routes.ts` y `validation.ts` actualizados y `throttleKey` compartido entre `consumeAppCreate` y `consumeAccountWrite` (refactor sin cambio de comportamiento).
- Verificación: typecheck y lint limpios; suite completa verde (ver el reporte de la entrega para los números).
