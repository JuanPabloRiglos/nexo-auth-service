# AUT-21 · En una app abierta, toda cuenta Nexo activa entra sin que nadie la apruebe

<!-- Issue de la tarjeta de Brújula AUT-21, épica S2. Fecha: 2026-12-04. Rama: feat/AUT-21-acceso-abierto, sacada de `dev`.
Orquestado por Opus; lo revisa el crítico (Fable) antes de implementar; lo implementa Codex o Sonnet; lo revisa Opus. -->

**Sprint:** S2 · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`, `docs/adr/AUTH-010-open-signup-from-app.md`
(decisiones 4 y 9), `docs/issues/AUT-7.md` (señal `access: "denied"`) y `docs/issues/AUT-14.md` (`linkApplication`).
Estándares: `~/.claude/standards/backend-architecture-standards.md` y `database-architecture-standards.md`.
**Trazabilidad:** AUTH-010 d4 y d9 · FR-06 · decisión de Juan (04/12): "no quiero que alguien lo tenga que aprobar para
Brújula; las personas que usan Brújula van a poder crear su usuario".
**Commits:** el implementador no commitea. Con la revisión de Opus aprobada, el orquestador commitea y mergea a `dev`.

**🔀 Orden:** **arranca después de que AUT-16 esté mergeada en `dev`** (B1): su migración `session-lifecycle-audit`
(AUT-16 D10) reescribe `audit_events_action_check` y esta trae otra migración que lo vuelve a reescribir con la lista
completa. No espera a AUT-17 a AUT-20. Si AUT-18 entra antes, el tipo `via` ya tiene `'cli'` y se le suman los dos de D4;
si entra después, AUT-18 suma `'cli'` a la unión que deja este issue. Nunca rebase: se mergea `dev` en la rama.
**Nota para AUT-19:** su AC1 ("app Y sin acceso") con este issue solo vale para una app **cerrada** o con acceso
suspendido: sus tests usan una app con `self_signup = false`.

---

## 🎯 Objetivo

Hoy hay un hueco. Una persona con cuenta Nexo (creada desde otra app, por seed o por invitación) que entra a Brújula
**con su contraseña** ve "No tenés acceso a Brújula", aunque Brújula acepte registros (`self_signup = true`). Solo el
camino del código por email (AUT-14/AUT-15) le suma la app. Lo mismo pasa por SSO: con la sesión de Nexo abierta desde
otra app, el `Check` `nexo_session` pide login y el login termina en "denied".

Juan decidió que en una app abierta nadie aprueba el acceso. Este issue hace que el login con contraseña y el SSO sumen
la app igual que el código: Membership + ApplicationAccess, si faltan, en una transacción.

## 🧭 Decisiones

| ID | Decisión | Por qué |
|----|----------|---------|
| D0 | **Migración nueva `open-access-audit`** (después de la de AUT-16): reemplaza `audit_events_action_check` con la lista **vigente en `dev` al implementar** (la de `session-lifecycle-audit`) más `auth.access.self_granted`. El down restaura la de AUT-16. Test en `test/db/`: `auth.access.self_granted` pasa, `auth.otra` da `23514`. | Sin esto el INSERT de auditoría da `23514`, la transacción hace rollback y la persona recibe 500 en vez de entrar (B1). |
| D1 | **Una función de dominio** `ensureOpenAccess(db, userId, clientId, audit)` en `src/access/` (nuevo archivo `open-access.ts`). El helper `transaction` de `src/signup/service.ts` (hoy privado) se mueve a `src/shared/db.ts` y lo usan los dos. En **una** transacción: lee la Application del client con `findApplicationSignupInfo(client, clientId, true)` (que ya calcula `self_signup` con app, tenant y client `active`); si no es abierta, no hace nada; si lo es y el User está `active` (`FOR SHARE`), llama a `linkApplication` (de `src/signup/accounts.ts`, se mueve a `src/access/` y signup lo importa de ahí). Si sumó algo, audita `auth.access.self_granted` con `{ clientId, via: 'password' \| 'sso' }` en la misma transacción. Devuelve `void`: después **siempre** se llama `authorizeClient`, que sigue siendo la única regla de acceso. | Una regla, un lugar. `linkApplication` ya usa `ON CONFLICT DO NOTHING`: una fila suspendida **no** se reactiva, y `authorizeClient` la sigue negando (AUTH-010 d9). |
| D2 | **Login con contraseña** (`POST /v1/portal/sessions`, `src/portal/routes.ts`): después de credenciales correctas y **antes** de `authorizeClient`, `ensureOpenAccess(..., via: 'password')`. La auditoría `auth.login.succeeded` queda igual (`access: granted` o `denied`, ya con el alta hecha). | Mismo orden que el camino por código. |
| D3 | **SSO** (`Check` `nexo_session` de `src/oidc/index.ts`): si `authorizeClient` falla y hay `accountId`, primero `isSsoSessionValid` (con `touch: false`); **solo con la sesión central válida**, `ensureOpenAccess(..., via: 'sso')` y se vuelve a llamar a `authorizeClient`. Si sigue fallando, `REQUEST_PROMPT` como hoy. Con `ctx.oidc.result?.login` (recién logueado por D2) no hace falta: D2 ya sumó la app. **El alta por SSO es silenciosa** (sin pantalla ni acción de la persona, también con `prompt=none`): propuesta del orquestador del 04/12, confirmada por delegación ese día con Juan ausente; Juan puede revertirla. Supuesto e impacto en AUTH-010 d9 (I1, I2). | Una sesión vencida no puede dar de alta nada: primero se prueba que la persona sigue adentro. La promesa de Nexo es "una cuenta para todas tus apps": pedir la contraseña con la sesión abierta contradice eso. El `code` solo viaja a la `redirect_uri` registrada de la app, así que una página que fuerce el GET no obtiene nada. |
| D3b | **Auditoría dentro del `Check`** (I3): `request_id` = `ctx.req.reqId` (lo pone `src/app.ts:70`); `ip` = `auditIp(request.ip)`, que el hook de `src/app.ts` ya copia a `request.raw.clientIp` junto a `reqId` (lo agregó AUT-16 en su revisión: se reutiliza, no se duplica) (Fastify solo confía en loopback); **nunca** `ctx.ip` (la librería tiene `proxy = true` y confía en cualquier `X-Forwarded-For`). `emailHash: null`. `tenant_id` = el tenant de la app. | `request_id` es `NOT NULL` y la IP tiene que ser la misma en la que confía el resto de la auditoría. |
| D4 | **Tipo `AuditEvent`** (`src/audit/audit-events.ts`): `AuditAction` suma `'auth.access.self_granted'` y `metadata` suma `via?: 'password' \| 'sso'` (se une con el `'cli'` de AUT-18 D5, ver Orden). | Saber quién entró solo y por qué camino (I4). |
| D5 | **El Portal no cambia.** `POST /v1/portal/sessions` sigue devolviendo `granted` o `denied`; no hay aviso de "sumamos Brújula a tu cuenta" en el login con contraseña. | Es el comportamiento que la persona espera: entrar. La bienvenida es de Brújula (provisión de su propio usuario por `sub`, NXA1). |
| D6 | **"Sin acceso" sigue** para apps sin `self_signup` y para accesos suspendidos. No se toca AUT-7 ni AUP-4. | Las apps cerradas existen (S3, invitaciones). |

## 🚫 Fuera de alcance

- Datos propios de cada app (perfil, preferencias, rol en Brújula): los guarda la app con el `sub` de Nexo, en su base.
  Nexo solo guarda identidad (email, nombre, contraseña).
- Reactivar accesos suspendidos, invitaciones, apps cerradas (S3).
- Pantallas nuevas en el Portal.

## 🪜 Pasos

1. Tests primero (ver AC). Harness de `test/db/login-no-access.test.ts` y `signup-verify.test.ts`.
2. Migración D0 y su test.
3. Mover `linkApplication` a `src/access/` y `transaction` a `src/shared/db.ts` sin cambiar su comportamiento; `pnpm test`
   de signup en verde.
4. `ensureOpenAccess` (D1), D4, D2, D3 y D3b.
5. `docs/api/mvp-contracts.md`: en `POST /v1/portal/sessions`, `denied` solo si la app no es abierta o el acceso está
   suspendido. `CHANGELOG.md`.
6. `pnpm lint`, `pnpm typecheck`, `pnpm test`.

## 🧪 Criterios de aceptación

| ID | Criterio | Rompe si |
|----|----------|----------|
| AC1 | **Contraseña, app abierta, sin Membership:** usuario activo de otro tenant/app entra a Brújula (`self_signup = true`) → 200 `access: "granted"` con `continuation`; quedan Membership y ApplicationAccess `active`; un evento `auth.access.self_granted` con `via: 'password'`. | El usuario ve "Sin acceso" en una app abierta. |
| AC2 | **Contraseña, app abierta, con Membership y sin ApplicationAccess:** igual que AC1, sin duplicar la Membership. | Falla por la unique de `memberships`. |
| AC3 | **Contraseña, app cerrada** (`self_signup = false`): 200 `access: "denied"`, sin filas nuevas ni evento `self_granted`. | Una app cerrada queda abierta. |
| AC4 | **Acceso suspendido** (ApplicationAccess o Membership `suspended`) en app abierta: `denied`, la fila sigue `suspended`, sin evento. | Una suspensión se deshace sola. |
| AC5 | **Tenant, Application o client no `active`:** `denied`, sin filas. | Se suma acceso a algo apagado. |
| AC6 | **SSO:** con sesión central válida creada por login en la app A, `/oidc/auth` de Brújula (abierta, sin acceso previo) termina en el callback con `code`, sin pasar por el login; evento con `via: 'sso'`. Con la sesión central vencida o revocada: pide login y **no** crea filas. | El SSO no suma la app, o una sesión vencida da de alta. |
| AC6b | **SSO con `prompt=none`:** mismo escenario que AC6 con `prompt=none` → callback con `code` y evento `via: 'sso'`. Con `prompt=none` a una app **cerrada** o con la sesión central vencida: callback con `error=login_required`, sin filas ni evento. | El alta silenciosa no vale con `prompt=none`, o `prompt=none` abre una app cerrada. |
| AC7 | **Ya tiene acceso:** login normal, sin evento `self_granted`. | Se audita en cada login. |
| AC8 | **Carrera:** dos logins simultáneos del mismo usuario a la misma app abierta → los dos `granted`, una sola Membership y un solo ApplicationAccess. | 500 por unique. |
| AC9 | **Contraseña incorrecta** en app abierta sin acceso: 401 `INVALID_CREDENTIALS`, **cero** filas nuevas y sin evento `self_granted`. | `ensureOpenAccess` corre antes de validar credenciales. |
| AC10 | **SSO a app cerrada** (`self_signup = false`) con sesión central válida: pide login (redirect a `/login/<uid>`), sin filas ni evento. | El SSO abre apps cerradas. |
| AC11 | **Orden y datos de auditoría:** en AC1, `auth.access.self_granted` (con `tenant_id` del tenant de la app) va antes que `auth.login.succeeded` con `access: "granted"`. En AC6, el evento SSO tiene `request_id` no nulo, con `X-Forwarded-For: 198.51.100.1, 203.0.113.7` en el `/oidc/auth`, `ip = 203.0.113.7` (el último valor, el que toma Fastify; `ctx.ip` de la librería tomaría el primero, ver `test/integration/client-ip.test.ts:25-27`) y `emailHash: null`. | Auditoría sin request o con la IP de `ctx.ip`. |
| AC12 | Los tests anteriores siguen en verde. `login-no-access.test.ts` usa Brújula **abierta** (seed): los casos `'sin access'` (DELETE de la línea 53) y "user sin membresía ni access" (línea 98) cierran la app **solo en ese caso** (`self_signup = false`) y la restauran en `afterEach`; los de `suspended`, `login-audit`, `oidc-login` (AUT-6-AC5) y AUT-15-AC5 no cambian. | Se rompe lo anterior o se cierra la app para todo el archivo. |

## ❓ Decisiones para Juan

- Ninguna para arrancar: la tomó el 04/12. El alta silenciosa por SSO (D3) se confirmó por delegación con Juan ausente: queda
  para que la ratifique o la revierta (la alternativa es pedir login la primera vez que se entra por SSO a cada app abierta;
  revertir es sacar D3/D3b, sin migración de datos).

## 📈 Progreso

- 2026-12-04: issue armado por el orquestador (Opus) por la decisión de Juan del 04/12.
- 2026-12-04: crítica de Fable (CHANGES REQUIRED). Aplicado: B1 (migración D0, orden después de AUT-16), I1 e I2 (AUTH-010
  d9 matiza AUTH-003 y declara el supuesto), I3 (D3b), I4 (D4 y orden con AUT-18), I5 (AC9 a AC11), M1 (AC12), M2 (D1),
  M3 (nota para AUT-19).
- 2026-12-04: re-control de Fable APPROVED con M4 (AC11 con `X-Forwarded-For` de dos valores) y M5 (autoría en d9), aplicados.
- 2026-12-04: implementado (back-bd) y corregido tras la revisión de Opus (guarda de reautenticación, ver Desvíos).

## Desvíos respecto del issue

- **Recarga del Grant en el `Check` (D3).** En oidc-provider 9.15.1 `loadGrant` corre ANTES que las policies: sin acceso deja un Grant vacío y la autorización termina en `access_denied` ("no scope was granted"). Tras el alta silenciosa el `Check` recarga el Grant con `loadExistingGrant` (`ensureClientContainer`, `grantIdFor`, `entity('Grant')`).
- **`login_required` (AC6b).** El `Check` `nexo_session` pasa `'login_required'` como error; sin eso la librería responde `interaction_required` con `prompt=none`. Cambia también ese error para sesión vencida o sin acceso.
- **Guarda de reautenticación (revisión).** Si el request pide reautenticar (`prompt=login`, `max_age` vencido o `id_token_hint` de otra cuenta) el `Check` devuelve `REQUEST_PROMPT` sin alta silenciosa; el alta la hace D2 con `via: 'password'` tras el login.
