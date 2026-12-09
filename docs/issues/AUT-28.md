# AUT-28 · El SSO silencioso queda solo para las apps de NEXO: en una app de otra persona, la primera vez se pide entrar

<!-- Issue de la épica "Consola de NEXO" Entra en la tanda: Juan eligió la opción B el
2026-12-09 (ver "Decisiones para Juan" y AUTH-012 d21). Fecha: 2026-12-09. Rama: feat/AUT-28-sso-primera-parte, sacada de `dev` DESPUÉS de AUT-23. Decisión: AUTH-012 d21;
matiza AUTH-010 d9 y revierte en parte AUT-21 D3. Orquestado por Opus; crítico Fable; implementa Sonnet; revisa Opus. -->

**Sprint:** a definir (épica Consola) · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`docs/adr/AUTH-012-self-service-app-console.md` (d21), `docs/adr/AUTH-010-open-signup-from-app.md` (d9 y su **Supuesto**) y
`docs/issues/AUT-21.md` (D3, D3b, AC6, AC6b y los desvíos: recarga del Grant y guarda de reautenticación).
Estándares: `~/.claude/standards/backend-architecture-standards.md`.
**Trazabilidad:** AUTH-012 d21 · AUTH-010 d9 · AUT-21 D3.
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** AUT-22 → AUT-23 → **AUT-28** → AUT-24. Va después de AUT-23 porque modifica `ensureAccountClient`, que
crea AUT-23. **Tiene que estar en `dev` antes del merge de AUT-24** (desde AUT-24 cualquiera puede crear una app
abierta). Corre en paralelo con AUT-27, pero `app:owner` no se usa contra una base hasta que esta migración esté aplicada
(el backfill de D1 mira `owner_user_id IS NULL`: una app con dueño asignado antes quedaría `false`).

---

## 🎯 Objetivo

Hoy, si tenés la sesión de NEXO abierta y una página te manda al `/oidc/auth` de una app abierta, NEXO te da de alta en
esa app y le entrega tu `sub`, tu email y tu nombre **sin que toques nada**, también con `prompt=none` (AUT-21 D3,
`src/oidc/index.ts:166-193`). AUTH-010 d9 lo aceptó porque solo el operador prendía `self_signup` en apps de confianza
(`docs/adr/AUTH-010-open-signup-from-app.md:56`). Con la consola, cualquier persona puede tener una app abierta: el dueño de
una app maliciosa podría identificar en silencio a cualquier visitante logueado en NEXO.

Este issue hace que **el alta silenciosa por SSO valga solo para las apps de NEXO** (marcadas `first_party` por el
operador). En una app creada desde la consola, la primera vez que la persona entra se le pide la contraseña (o el código):
esa acción explícita es el consentimiento. Después, con acceso ya dado, el SSO vuelve a ser directo.

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Migración nueva `applications-first-party`:** `ALTER TABLE applications ADD COLUMN first_party boolean NOT NULL DEFAULT false`; backfill `UPDATE applications SET first_party = true WHERE owner_user_id IS NULL` (hoy: Brújula del seed y, si ya existe, `nexo-cuenta`). Down: `DROP COLUMN`. | Las apps que existen hoy son todas de NEXO. Separar "de NEXO" de "tiene dueño": Brújula va a tener dueño (Juan, AUT-27) y sigue siendo de NEXO. |
| D2 | `first_party` **solo lo escriben** el seed (`true`), `ensureAccountClient` de AUT-23 y una migración o el operador por SQL. **Este issue modifica `ensureAccountClient`** (`src/account/account-client.ts`, AUT-23 D2): al crear la app reservada escribe `first_party = true`, y si ya existe con `false` la pasa a `true` y devuelve `updated` (si ya estaba en `true`, `unchanged`). Así una base donde `pnpm account:setup` corrió antes de esta migración, o una donde alguien apagó la marca, queda bien con volver a correrlo. La consola **nunca** lo escribe (AUT-24 crea con el default `false`) y la CLI `app:owner` no lo cambia. | El supuesto de AUTH-010 d9 se vuelve un dato verificable en vez de una convención. |
| D3 | `findApplicationSignupInfo` (`src/access/authorize-client.ts:47-72`) suma `firstParty` al resultado. En el `Check` `nexo_session`, la rama de alta silenciosa (`src/oidc/index.ts:178-184`) se ejecuta **solo si la app es `firstParty`**; si no, `REQUEST_PROMPT` (la persona ve el login; con `prompt=none`, la app recibe `login_required`, AUT-21 AC6b). | Un cambio de una condición; el resto de AUT-21 queda igual. |
| D4 | **El camino por contraseña no cambia** (`POST /v1/portal/sessions` con `ensureOpenAccess` `via: 'password'`, `src/portal/routes.ts:212-215`) ni el del código: son acciones explícitas. | El consentimiento es tipear la contraseña o el código. |
| D5 | Con acceso ya existente a una app de terceros, el SSO sigue directo (no pasa por la rama de alta). | El consentimiento se da una vez por app, como en cualquier IdP. |
| D6b | **Tests existentes que cambian a propósito.** (a) `addOtherApp` de `test/db/open-access.test.ts:58-62` recibe un segundo parámetro `firstParty: boolean` y lo inserta; los casos de AUT-21 que ya la usan (AC6 en `:201-212`, AC6b en `:241-247` y los demás) pasan `true`, porque prueban el alta silenciosa en una app de NEXO; los casos nuevos de este issue pasan `false`. Sin esto, la app "otra" nace `false` (el backfill corre al migrar, antes del INSERT del test) y AC6/AC6b se rompen. (b) Subir en 1 los conteos de `migrate('down', N)`: `test/db/application-home-url.test.ts:58`, `oidc-schema.test.ts:95`, `open-access-audit.test.ts:41`, `post-logout-uris.test.ts:60`, `session-lifecycle-audit.test.ts:41`, `signup-schema.test.ts:175`, el test de esquema de AUT-22 (`console-apps`) y los dos `migrate('down', 2)` de `oidc-payloads-account.test.ts:27`/`:50` (a 3). Los dos cambios se anotan en Progreso como ediciones deliberadas de tests existentes. | Un test viejo que se edita sin decirlo esconde una regresión; acá el cambio es el comportamiento pedido. |
| D6 | **AUTH-010:** agregar al final una nota "Matizado por AUTH-012 d21 (2026-12-…): el alta silenciosa por SSO vale solo para apps `first_party`". `docs/api/mvp-contracts.md:16` (`prompt=none`): "sin posibilidad de alta en una app abierta **de NEXO**". `docs/data-model-mvp.md`: columna. | ADR inmutable: se marca, no se reescribe. |

## 🚫 Fuera de alcance

- Una pantalla de consentimiento propia ("¿Entrar a {App} con tu cuenta NEXO?"): no está en el diseño aprobado; la
  contraseña cumple ese rol.
- Cambiar el comportamiento de las apps cerradas o de los accesos suspendidos.

## 🧱 Límites duros

- Migración nueva. Sin dependencias nuevas. Los únicos tests existentes que se editan son los de D6b (parámetro
  `firstParty` de `addOtherApp` y conteos de `migrate('down', N)`), declarados en Progreso; ninguna aserción de AUT-21 cambia.

## 🪜 Pasos (tests primero)

1. **Tests en rojo:** casos nuevos en `test/db/open-access.test.ts` (AC1 a AC4), un test de migración (AC5) y el de
   `ensureAccountClient` (AC7).
2. D1 y D6b (migración, `addOtherApp` con `firstParty`, conteos). D2 a D5. Docs (D6), `docs/CHANGELOG.md`, `CLAUDE.md`.
3. `pnpm typecheck`, `pnpm lint`, `pnpm test`.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **App de terceros, primera vez, SSO.** Sesión central válida (login en Brújula); app abierta con `first_party = false` sin acceso de la persona: `/oidc/auth` → redirige a `/login/<uid>`, **sin** filas nuevas ni `auth.access.self_granted`. Con `prompt=none` → callback con `error=login_required`, sin filas. | Dejar la rama de alta sin la condición. |
| AC2 | **Primera vez con contraseña.** En AC1, el login con la contraseña → `granted`, Membership y acceso nuevos, `self_granted` con `via: 'password'`. Después, otro `/oidc/auth` de esa app con la misma sesión → callback con `code` sin pasar por `/login`. | — |
| AC3 | **Apps de NEXO no cambian.** Brújula (`first_party = true`) y la app "otra" de `addOtherApp(…, true)`: AUT-21 AC6 y AC6b siguen en verde con sus aserciones sin cambios (solo cambia la llamada a `addOtherApp`, D6b). | Backfill que no marca las apps existentes; `addOtherApp` que ignora `firstParty`. |
| AC4 | `nexo-cuenta` es `first_party` (por `ensureAccountClient`): entrar a la consola con la sesión abierta sigue siendo directo (AUT-23 AC2). | — |
| AC5 | **Migración.** Tras migrar, filas con `owner_user_id NULL` quedan `true` y con dueño `false`; el down quita la columna. | — |
| AC6 | La suite previa sigue en verde, con solo las ediciones de D6b. | — |
| AC7 | **`ensureAccountClient` marca la app reservada.** Base sin `nexo-cuenta` → la crea con `first_party = true` (`created`). Con `nexo-cuenta` existente en `false` → queda `true` y devuelve `updated`. Segunda corrida → `unchanged`. | Escribir `first_party` solo al crear (una base migrada con la app ya creada queda `false`). |

## ❓ Decisiones para Juan

**Resuelta por Juan el 2026-12-09: opción B** (el SSO silencioso queda solo para las apps de NEXO). Queda la pregunta
original como registro:

**¿Una app que crea otra persona desde la consola puede recibir en silencio tus datos si ya tenés la sesión de NEXO abierta?**

- **Opción A — Sí, como hoy con Brújula (AUT-21 para todas).** Cero fricción: entrás a cualquier app abierta sin tipear
  nada. Riesgo: cualquiera que cree una app abierta puede armar una página que, sin que la persona toque nada, le saque
  el email y el nombre a todo visitante que tenga la sesión de NEXO abierta (como un "¿quién me visitó?" con nombre y
  email). Reversible, pero si pasa, el dato ya salió. Costo: ninguno (se descarta este issue).
- **Opción B — Solo en las apps de NEXO; en las de otras personas, la primera vez se entra con la contraseña (o el código).**
  Fricción: un paso más la primera vez en cada app de terceros; después, entra directo. Costo: este issue (chico: una
  columna y una condición). Reversible: se cambia un booleano o se borra la condición.
- **Recomendación: B.** Es lo que hace cualquier proveedor de identidad serio (Google, GitHub): nunca le entrega tus datos
  a una app de un tercero sin que hagas algo. Brújula y tu cuenta NEXO siguen siendo directas.

## 📈 Progreso

- 2026-12-09: issue armado por el orquestador (Opus) sobre AUTH-012 d21.
- 2026-12-09: Juan eligió la opción B; el issue deja de ser condicional y entra en la tanda.
- 2026-12-09 (implementación, Sonnet): hecho D1 (migración `1796320143292_applications-first-party.sql`), D2 (seed con `first_party = true` en alta y en reconciliación; `ensureAccountClient` crea con `true` y repara con `false` -> `updated`), D3 (`findApplicationSignupInfo` suma `firstParty`; el `Check` `nexo_session` hace `REQUEST_PROMPT` si la app no es `first_party`), D4/D5 sin cambios de código, D6 (nota en AUTH-010, `mvp-contracts.md`, `data-model-mvp.md`, `CHANGELOG.md`, `CLAUDE.md`).
- **Ediciones deliberadas de tests existentes (D6b):** (a) `addOtherApp` de `open-access.test.ts` recibe `firstParty` y todos los casos de AUT-21 pasan `true` (también los de app cerrada, para que sigan probando lo mismo); sin cambios en aserciones. (b) Conteos de `migrate('down', N)` +1: `application-home-url` 6->7, `oidc-schema` 12->13, `open-access-audit` 3->4, `post-logout-uris` 5->6, `session-lifecycle-audit` 4->5, `signup-schema` 8->9, `oidc-payloads-account` 2->3 (los dos). `console-apps-schema.test.ts`: `migrate('down')` (1) -> `migrate('down', 2)`.
- Tests nuevos (mutación que hizo fallar cada uno): AUT-28-AC1 (`open-access.test.ts`): se quita la condición `firstParty` del `Check` -> falla. AUT-28-AC2 (idem): misma mutación -> falla (el primer SSO daría de alta en silencio). AUT-28-AC3 (idem): `addOtherApp` ignora `firstParty` (inserta `false`) -> fallan AC3 y los AUT-21 AC6/AC6b; también seed que no marca Brújula -> falla AC3. AUT-28-AC4 (`account-session.test.ts`): `ensureAccountClient` crea con `false` -> falla. AUT-28-AC5 (`first-party-schema.test.ts`): se borra el `UPDATE` de backfill de la migración -> falla. AUT-28-AC7 (`account-client.test.ts`): la reparación solo al crear (`marked = false`) -> falla; crear con `false` también. AC6: suite completa, ver verificación final.

## Desvíos

- El issue y el pedido dicen que los `migrate('down')` sin conteo pasan a 3; el único sin conteo (`console-apps-schema.test.ts:125`) pasa a **2** (deshacer `applications-first-party` y luego `console-apps`). Con 3 también se desharía `oidc-payloads-account` y el test dejaría de probar solo lo suyo.
- El test de AC5 hace un solo `down` y un `up` (no `down` -> `up` -> `down`): el segundo `down` falla en node-pg-migrate con "Not run migration identity is preceding already run migration" (el orden por `run_on` de la base efímera, con todas las migraciones en una sola transacción, no tolera re-correr una migración suelta y bajarla de nuevo). El `down` queda probado por la primera baja (la columna desaparece).
- `data-model-mvp.md` y `AUTH-010` se tocaron como pide D6; la fecha de la nota de AUTH-010 es 2026-12-09.
