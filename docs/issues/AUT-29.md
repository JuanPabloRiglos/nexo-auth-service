# AUT-29 · Recuperar la contraseña por email (FR-09)

<!-- Issue de la tanda "Auth listo para producción" (decisión de Juan del 2026-12-10; épica S4 "Recuperar el acceso").
Reemplaza el placeholder del 2026-12-09. No es una spec del pipeline. Fecha: 2026-12-10. Rama:
feat/AUT-29-recuperar-contrasena, sacada de `dev`. Pantallas: AUP-24 (Portal). Orquestado por Opus; crítico Fable. -->

**Sprint:** a definir (tanda producción) · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`docs/specs/active/AUTH-MVP-001-identity-access.md` (FR-09, FR-10, FR-13, AC 7, 12, 13), `docs/data-model-mvp.md:24` y
`:74` (tabla y flujo "Recovery"), `docs/adr/AUTH-010-open-signup-from-app.md` (Consecuencias: la recuperación confía en la
casilla), `docs/adr/AUTH-011-session-lifecycle.md` d6, `docs/issues/AUT-15.md` (D3, D4: frenos y anti-enumeración del
registro), `docs/issues/AUT-18.md` (`revokeAccount`) y `docs/issues/AUT-22.md` D1 (cómo se reescriben los CHECK).
Estándares: `~/.claude/standards/backend-architecture-standards.md` y `database-architecture-standards.md`.
**Trazabilidad:** FR-09 · FR-10 · FR-13 · AUTH-MVP-001 AC 7, 12, 13 · AUTH-009 d2 · SEC-05 / SEC-T08.
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** en paralelo con AUT-13 (worktree; se mergea después de AUT-13). **Bloquea a** AUT-31 (la revocación
post-restore invalida los tokens de esta tabla). AUT-32 (limpia esta tabla y cambia el digest de sus frenos) se trabaja en
paralelo y se mergea después de este. AUP-24 se
trabaja contra el fixture de este contrato en paralelo y se mergea después de este. Trae **la única migración de la
tanda**, que reescribe `audit_events_action_check` y `login_throttle_scope_check`: suma también la acción
`ops.restore.revoked` y `auth.credential.locked` de AUT-31, que así no necesita migración. Si otro issue reescribe esos CHECK antes, se rearma la lista
sobre la vigente en `dev` (se mergea `dev` en la rama; nunca rebase).

---

## 🎯 Objetivo

Que una persona que olvidó su contraseña pida un link por email, elija una contraseña nueva y que eso cierre **todo** lo
que tenía abierto (sesión central, codes, grants, familias de refresh), como pide FR-09: respuesta siempre genérica, token
de un solo uso de 30 min guardado como hash, un pedido nuevo invalida el anterior, el cambio es una transacción y se
confirma por email.

**Qué hay hoy (verificado en `dev`):**

- No hay nada de recuperación: `grep -ri recover src/` solo encuentra un comentario de `src/observability/logger.ts:34`; no
  hay tabla, ruta ni plantilla. La bienvenida del Portal lo dice ("La recuperación de contraseña todavía no está
  disponible", `nexo-auth-portal/src/pages/index.astro:296`).
- El modelo ya la prevé: tabla `password_recovery_tokens` en `docs/data-model-mvp.md:24`, flujo en `:74` y rutas propuestas
  `POST /v1/password-recovery-requests` / `POST /v1/password-recoveries` en `docs/api/mvp-contracts.md:42-43` y `:79-80`.
  Límites propuestos: 3 por IP por hora y 1 por email por hora (`docs/architecture-mvp.md:54`).
- Lo reutilizable: frenos GCRA (`consume`, `src/security/throttle.ts:55`), digest de email que no enumera (`emailDigest`,
  `src/identity/email.ts:9`), puerto `Mailer` (`src/mail/mailer.ts`), limitador de hashes (`src/identity/hash-limiter.ts`),
  política de contraseña 15-128 y distinta del email (`profileDetails`, `src/signup/policy.ts`), Origin estricto
  (`requirePortalOrigin`, `src/portal/routes.ts:52-58`) y la revocación total de la suspensión: `FOR UPDATE` del user,
  `security_version + 1`, `sso_sessions` revocadas con `security_version` y `revokeAccount`
  (`src/identity/user-status.ts:19-35`, `src/oidc/revocation.ts:23-26`).
- El registro manda el mail **esperándolo** en los dos caminos porque los dos mandan (`src/signup/service.ts:103-108`). En
  la recuperación solo manda el camino de la cuenta que existe: esperar el envío delataría la cuenta por tiempo.

## 📜 Contrato (rutas nuevas; las consume AUP-24)

Las tres llevan `requirePortalOrigin`, body estricto (`additionalProperties: false`) y `cache-control: no-store`. Se
nombran bajo `/v1/portal/` como el resto de lo que consume el Portal (desvío consciente de `mvp-contracts.md:42-43`, que se
actualiza).

```jsonc
// 1) Pedir el link. email: string <= 320.
POST /v1/portal/password-recovery-requests   { "email": "ana@ejemplo.test" }
202 { "data": { "expiresInS": 1800 } }       // SIEMPRE el mismo cuerpo: exista o no la cuenta, esté o no frenado el email
400 VALIDATION_FAILED  details: [{ "field": "email", "code": "EMAIL_INVALID" }]   // solo la forma del email
429 RATE_LIMITED (Retry-After)                // solo el freno por IP
403 ACCESS_DENIED                             // Origin distinto del issuer

// 2) ¿El link sirve? (no lo consume). token: ^[A-Za-z0-9_-]{43}$
POST /v1/portal/password-recoveries/check    { "token": "…" }
200 { "data": { "valid": true } }
400 { "error": { "type": "validation_error", "code": "RECOVERY_TOKEN_INVALID", … } }  // inexistente, vencido, usado, reemplazado o persona suspendida
429 RATE_LIMITED

// 3) Cambiar la contraseña. newPassword: string <= 1024 (la política la valida el servicio).
POST /v1/portal/password-recoveries          { "token": "…", "newPassword": "…" }
204                                          // sin cuerpo (mvp-contracts.md:80)
400 RECOVERY_TOKEN_INVALID                   // mismo cuerpo que en (2)
400 VALIDATION_FAILED details: [{ "field": "newPassword", "code": "PASSWORD_TOO_SHORT" | "PASSWORD_TOO_LONG" | "PASSWORD_EQUALS_EMAIL" }]
429 RATE_LIMITED                             // freno por IP o cola de hashes llena
```

**Link del mail:** `<origen del issuer>/recuperar/nueva#t=<token>`. El token va en el **fragmento**: el navegador no lo
manda al servidor, así no queda en logs del edge, del Portal ni en el `Referer`. El origen sale de `OIDC_ISSUER`, nunca de
`Host` ni de `X-Forwarded-Host` (evita el "password reset poisoning").

**Mails** (texto plano, como el registro; `src/recovery/mail-templates.ts`):

- Pedido: asunto `Recuperá tu contraseña de NEXO`; cuerpo `Pediste cambiar tu contraseña de NEXO. Para elegir una nueva,
  abrí este link: <link>. Vence en 30 minutos y sirve una sola vez. Si no lo pediste, ignorá este mail: tu contraseña no
  cambia.`
- Confirmación: asunto `Tu contraseña de NEXO cambió`; cuerpo `Tu contraseña de NEXO cambió y cerramos tus sesiones
  abiertas en todas las apps. Si no fuiste vos, pedí una contraseña nueva desde «Olvidé mi contraseña» en la pantalla de
  ingreso y revisá la seguridad de tu correo.`

**Vocabulario del token:** **vivo** = `consumed_at IS NULL AND invalidated_at IS NULL` (es lo que cuenta el índice único
parcial; no mira `expires_at` porque un índice no puede usar `now()`); **válido** = vivo, `expires_at > now` y la persona
`active`. Un token vivo pero vencido igual se invalida al pedir uno nuevo.

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Migración nueva `password-recovery`.** Up: (a) tabla `password_recovery_tokens` (`id uuid PK DEFAULT uuidv7()`, `user_id uuid NOT NULL REFERENCES users (id)`, `token_hash bytea NOT NULL` con `UNIQUE` y `CHECK octet_length = 32`, `created_at`, `expires_at` con `CHECK expires_at > created_at`, `consumed_at`, `invalidated_at`, `CHECK NOT (consumed_at IS NOT NULL AND invalidated_at IS NOT NULL)`); índice único parcial `password_recovery_tokens_one_live_per_user_idx ON (user_id) WHERE consumed_at IS NULL AND invalidated_at IS NULL`; índice `(expires_at)` para la limpieza de AUT-32. (b) `login_throttle_scope_check` = lista vigente (`1796320143291_console-apps.sql:19-30`) + `recovery_ip`, `recovery_email`, `recovery_verify_ip`. (c) `audit_events_action_check` = lista vigente (`1796320143291_console-apps.sql:33-58`) + `auth.recovery.requested`, `auth.recovery.completed`, `auth.recovery.failed`, `ops.restore.revoked` y `auth.credential.locked` (las dos últimas las usa AUT-31: revocación post-restore y `user:lock-password`). Down al revés (falla con filas que usen lo nuevo: esperable, como AUT-22 D1). **Conteos de `migrate('down', N)` a subir en 1** (con su comentario, nombrados en Progreso): `application-home-url.test.ts:58` 7→8, `console-apps-schema.test.ts:125` 2→3, `first-party-schema.test.ts:25` sin conteo→`migrate('down', 2)`, `oidc-payloads-account.test.ts:27` y `:50` 3→4, `oidc-schema.test.ts:95` 13→14, `open-access-audit.test.ts:41` 4→5, `post-logout-uris.test.ts:60` 6→7, `session-lifecycle-audit.test.ts:41` 5→6, `signup-schema.test.ts:175` 9→10. | Una sola reescritura de cada CHECK en la tanda. |
| D2 | **Token:** 32 bytes de `randomBytes` en base64url (43 caracteres). Se guarda SHA-256 (sin clave: 256 bits de entropía no se pueden adivinar; mismo criterio que `oidc_payloads.id_hash`). TTL 1800 s. La tabla **no** guarda de qué app venía la persona (recorte de la crítica: sin cruce con la interacción). | FR-09 y data-model-mvp:51. |
| D3 | **Pedido** (`src/recovery/service.ts`, `requestRecovery`): Origin → schema → freno `recovery_ip` (429; se consume **siempre**, exista o no la cuenta) → `signupEmail` (400) → freno `recovery_email` (**si rechaza: 202 sin token ni mail**, y el token válido anterior sigue valiendo) → buscar la persona: elegible si existe, `status = 'active'` y tiene credencial `password` activa → en una transacción: `SELECT … FROM users WHERE id = $1 FOR UPDATE` (primer lock del orden global), `invalidated_at = now` del token vivo, insert del nuevo → auditar `auth.recovery.requested` → responder. El mail sale **después** de responder y sin esperarlo. Toda respuesta 202 sale **no antes de 300 ms** desde que empezó el handler (`RECOVERY_RESPONSE_FLOOR_MS`). | Anti-enumeración por contenido y por tiempo; el piso tapa la diferencia de una transacción. Silenciar el freno por email impide que un atacante invalide el link de la víctima más de una vez por hora. |
| D4 | **Si el envío falla** (`catch` del envío diferido): log `warn` `recovery.mail_failed` (sin email ni token) y **se borra la fila `recovery_email` de esa clave** en `login_throttle`, así un segundo pedido inmediato vuelve a mandar. El handler diferido **nunca propaga**: todo su cuerpo (envío y borrado) va en `try/catch` y un error del borrado se loguea con `describeDbError` (sin rechazos sin atender que tumben el proceso). Los envíos en curso se registran en un `Set` de promesas y un hook `onClose` las espera (`Promise.allSettled`), así `app.close()` no corta un envío ni deja queries después del cierre. FR-10 ("fallo visible y re-envío") se cumple con el log y el re-pedido; **no** se persiste estado de entrega (decisión de la crítica). | Sin esto, un SMTP caído deja a la persona una hora sin poder pedir otro link. |
| D5 | **Auditoría:** `auth.recovery.requested` con `emailHash` y `reason`: `sent`, `unknown_email`, `suspended`, `no_credential` o `throttled` (los tres del medio ya existen en el tipo). `auth.recovery.completed` con `targetUserId` igual al actor. `auth.recovery.failed` solo si el token existe pero no sirve (`expired`, `consumed`, `invalidated`, `suspended`), con `actorUserId`; un token inexistente no se audita (sería una puerta para llenar la tabla) y deja un log `recovery.token_unknown` sin el token. `AuditEvent.metadata.reason` suma `sent`, `throttled`, `consumed`, `invalidated`. | Append-only, sin email en claro ni token. |
| D6 | **Check** (`checkRecoveryToken`): freno `recovery_verify_ip` → busca por hash → responde según "válido". Solo lectura. | UX: mostrar "este link ya no sirve" antes de que la persona escriba. 256 bits hacen inútil adivinar; el freno por IP corta el ruido. |
| D7 | **Completar** (`completeRecovery`): freno `recovery_verify_ip` → token válido (lectura sin lock; si no, 400) → política con `profileDetails` adaptada (`newPassword`, contra los emails de la persona) → hash con `hashLimiter` **fuera** de la transacción → transacción: **primero** `users … FOR UPDATE`, **después** token `FOR UPDATE` y revalidación (válido), `UPDATE credentials SET secret_hash, changed_at` de la `password` activa, `consumed_at` del token, `revokeEverythingForUser` (D8), `superseded_at` de los `signup_challenges` vivos de sus emails (un código de entrada pendiente no sobrevive al cambio), auditoría `auth.recovery.completed`. El COMMIT es `t0`. Después, el mail de confirmación sin esperarlo (si falla, solo el log). `user_emails.verified_at` **no** se toca. | FR-09, AUTH-MVP-001 AC 12 y data-model-mvp:74 (mismo orden de locks que la suspensión). |
| D8 | **Revocación compartida:** se extrae de `src/identity/user-status.ts:23-35` una `revokeEverythingForUser(client, userId, now)` (en `src/identity/revoke-user.ts`: `security_version + 1`, `sso_sessions` vivas → `revoke_reason = 'security_version'`, `revokeAccount`) y la usan la suspensión y D7. Los tests de AUT-18 no cambian. | Una sola definición de "cerrar todo lo de una persona". |
| D9 | **Config** (`loadConfig`, `.env.example`): `RECOVERY_IP_LIMIT` (3), `RECOVERY_EMAIL_LIMIT` (1), `RECOVERY_WINDOW_S` (3600, máx. 86 400), `RECOVERY_VERIFY_IP_LIMIT` (30), `RECOVERY_VERIFY_WINDOW_S` (900, máx. 900). El `Retry-After` del pedido puede pasar de 900 s: el Portal lo topa (como `signup_verify_email`). | `architecture-mvp.md:54`. |
| D10 | **Módulo** `src/recovery/` (`routes.ts`, `service.ts`, `tokens.ts` con el SQL, `mail-templates.ts`, `errors.ts`), registrado en `buildApp`. Sin dependencias nuevas. Logs sin email, token, password ni body (`recovery.mail_failed`, `recovery.token_unknown`, `login.throttled` con `scope`). | Mismo molde que `src/signup/`. |
| D11 | **Docs:** `docs/api/mvp-contracts.md` (filas de `:42-43` y `:79-80` reemplazadas por las tres rutas de arriba, link y mails), `docs/data-model-mvp.md` (tabla real, scopes y acciones), `docs/CHANGELOG.md`, `CLAUDE.md` (una línea de estado). | El contrato vive en el repo. |

## 🚫 Fuera de alcance

- Pantallas (AUP-24). Cambiar la contraseña con sesión iniciada desde la consola (otro issue, sin diseño).
- Volver a la app desde la que se pidió el link (recorte de la crítica): al terminar, la persona va a su cuenta NEXO o
  vuelve a la pestaña del login.
- Estado de entrega persistido y reenvío por operador (D4: log + re-pedido). Outbox o reintentos durables (FR-10 lo excluye).
- Mandar un mail a un email sin cuenta ("alguien pidió recuperar…"): se descarta, convierte la ruta en un emisor de spam.
- Atar el link al navegador que lo pidió: se descarta (rompe "lo pedí en la compu y lo abrí en el celular"); el token de
  256 bits, el TTL de 30 min y el uso único alcanzan (OWASP Forgot Password).
- HMAC con clave para los digests (AUT-32 lo hace para todos los frenos, estos incluidos).

## 🧱 Límites duros

- Migración nueva; ninguna aplicada se edita. Sin dependencias nuevas.
- El token en claro solo existe en memoria del proceso y en el mail: nunca en la base, logs, auditoría ni respuestas.
- Ninguna respuesta distingue si la cuenta existe (cuerpo, status y tiempo).

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Tests en rojo:** `test/db/recovery-schema.test.ts` (D1), `test/db/recovery-request.test.ts` (D2 a D5),
   `test/db/recovery-timing.test.ts` (D3), `test/db/recovery-complete.test.ts` (D6, D7, D8),
   `test/unit/recovery-mail-templates.test.ts` y casos en `test/unit/config.test.ts` (D9). Un harness
   `test/db/recovery-harness.ts` sobre `oidc-harness.ts` con un `FakeMailer` que captura, puede fallar a pedido y tiene una
   **compuerta** (el `send` queda pendiente hasta que el test la abre).
2. Migración D1 y conteos de `migrate('down', N)`.
3. D8 (con la suite de AUT-18 en verde), después D2 a D7, D9, D10.
4. Docs (D11).
5. `pnpm typecheck`, `pnpm lint`, `pnpm test` en verde.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Esquema.** Tras migrar: dos tokens vivos del mismo user dan `23505`; uno vivo y otro consumido conviven; `token_hash` de 31 bytes, `expires_at <= created_at` y consumido + invalidado dan `23514`; los 3 scopes y las 5 acciones nuevas pasan y `recovery_otro` / `auth.recovery.otra` dan `23514`; las acciones previas (`app.person.reactivated`, `auth.access.self_granted`) siguen pasando. El down deja el esquema como antes. | CHECK de auditoría armado con una lista vieja (se cae una acción de la Consola). |
| AC2 | **Pedido de una cuenta activa.** 202 con `{ data: { expiresInS: 1800 } }`; queda UN token vivo con `token_hash = sha256(token del mail)`; el mail va a esa dirección y su link cumple `^<origen del issuer>/recuperar/nueva#t=[A-Za-z0-9_-]{43}$`; el token del mail no aparece en ninguna columna de texto de la base ni en `audit_events.metadata`; auditoría `auth.recovery.requested` con `reason: 'sent'`. Un segundo pedido (pasada la ventana del freno de email) deja el primero `invalidated_at` y su token da 400 en `check`; lo mismo si el primero ya estaba vencido sin invalidar. | Insertar sin invalidar el anterior (el índice parcial tira 23505 → 500), o invalidar solo los no vencidos. |
| AC3 | **Anti-enumeración por contenido.** Email inexistente, user `suspended`, user sin credencial activa y email frenado: el mismo 202 con el mismo cuerpo (igualdad profunda), cero tokens nuevos, cero mails, auditoría con su `reason`. Con email frenado, el token válido anterior sigue pasando `check`. | Responder 429 con el email frenado, o invalidar el token anterior antes de mirar el freno. |
| AC4 | **Anti-enumeración por tiempo.** Con el `FakeMailer` con la compuerta **cerrada** (el `send` nunca resuelve durante la medición), con `RECOVERY_IP_LIMIT` y `RECOVERY_EMAIL_LIMIT` altos en la config del test (si no, los frenos cortan las rondas y se mide otra cosa), 20 rondas intercaladas de email existente e inexistente: las dos medianas ≥ 300 ms y su diferencia < 60 ms; recién después se abre la compuerta. | Esperar el `send` antes de responder (el camino existente no responde nunca y el test se corta por timeout). |
| AC5 | **Freno por IP, también sin cuenta.** Con emails **inexistentes** y distintos, el 4.º pedido de la misma IP en la hora → `429 RATE_LIMITED` con `Retry-After` entre 1 y 1200; otra IP pasa. 31 `check` desde una IP en 15 min → el 31.º 429. | No consumir el freno de IP si la cuenta no existe (el 4.º pedido con email inexistente da 202: oráculo). |
| AC6 | **Completar cierra todo.** Con la persona logueada (cookie central), un code sin canjear, un refresh vigente de Brújula, la consola abierta y un desafío de registro vivo para su email: `POST /v1/portal/password-recoveries` → 204. Después: login con la contraseña vieja → 401 y con la nueva → `granted`; `/oidc/auth` con la cookie vieja pide login (redirige a `/login/<uid>`); el canje del code y el refresh → `400 invalid_grant` sin auditar `auth.refresh.reuse_detected`; `GET /v1/portal/account` con la cookie vieja → 401; `security_version` subió 1; sus `sso_sessions` quedaron revocadas con `security_version`; el desafío quedó `superseded_at`; `user_emails.verified_at` no cambió; auditoría `auth.recovery.completed`; llegó el mail de confirmación. | Saltear `revokeAccount` (el refresh sigue andando) o revocar fuera de la transacción del cambio. |
| AC7 | **Un solo uso, vencimiento y carrera.** Reusar el token → 400 `RECOVERY_TOKEN_INVALID` y el `secret_hash` no cambia; con el reloj en `expires_at + 1 s` → 400 y auditoría `failed`/`expired`; persona suspendida después del pedido → 400; token mal formado → 400 `VALIDATION_FAILED` sin tocar la base. Dos `complete` concurrentes con el mismo token → exactamente un 204 y un 400, y el hash final verifica la contraseña del 204. Un `complete` concurrente con una suspensión de la misma persona: o el cambio ocurre entero antes y la suspensión revoca después, o el `complete` da 400; nunca queda la contraseña nueva con la persona suspendida y sesiones vivas. | Revalidar el token antes de tomar el lock del user. |
| AC8 | **Política sin consumir.** `newPassword` de 14 caracteres → 400 `PASSWORD_TOO_SHORT`; igual al email → `PASSWORD_EQUALS_EMAIL`; cola de hashes llena → 429. En los tres el token sigue vivo y un `complete` válido posterior da 204. | Consumir el token antes de validar la política o de hashear. |
| AC9 | **Link sin envenenar.** Pedido con `Host: evil.example` y `X-Forwarded-Host: evil.example` (desde loopback, que es confiable) → el link del mail empieza con el origen de `OIDC_ISSUER`. | Armar el link con el host de la request. |
| AC10 | **Sin secretos en logs ni respuestas.** En todos los casos anteriores, los logs capturados (`test/helpers/logs.ts`) y los cuerpos de error no contienen el token, el email ni la contraseña. | Loguear el body o el link. |
| AC11 | **Envío fallido, re-pedido inmediato.** Con el `FakeMailer` fallando una vez: el primer pedido da 202, queda el log `recovery.mail_failed` y no existe la fila `recovery_email` de esa clave; un segundo pedido inmediato (dentro de la hora) da 202, invalida el primer token y **sí** manda el mail. | No borrar la fila del freno en el `catch` (el segundo pedido queda silenciado una hora). |
| AC12 | La suite previa sigue en verde (salvo los conteos de migración de D1, nombrados en Progreso). La suspensión de AUT-18 sigue pasando con D8. | — |

## 📎 Obligaciones para otras tarjetas

- **AUP-24:** consume este contrato. Fixture `recuperacion.*` en `e2e/fixtures/auth-contrato.ts`. Un `RECOVERY_TOKEN_INVALID`
  y cualquier 400 que no sea de política se muestran como "este link ya no sirve". El 204 del `complete` es el éxito.
- **AUT-31:** la revocación post-restore invalida los tokens vivos de `password_recovery_tokens` y audita
  `ops.restore.revoked` (la acción ya existe por D1). La reconciliación trata `auth.recovery.completed` posterior al snapshot
  con `user:lock-password` (audita `auth.credential.locked`, también de D1).
- **AUT-32:** limpia la tabla por `expires_at` y pasa `recovery_email`/`recovery_ip` al digest con clave.

## ❓ Decisiones para Juan

- Ninguna. Tomadas por el orquestador (reversibles): sin sesión iniciada al terminar (FR-09: volver a autenticarse); sin
  mail a emails sin cuenta; link no atado al navegador; sin estado de entrega persistido (D4).

## 🔎 Control del crítico

- **Vuelta 1 (Fable, 2026-12-10): CHANGES REQUIRED.** Aplicado: I7 (AC4 con compuerta en vez de 200 ms), I8 (D4: borrar la
  fila `recovery_email` si el envío falla, AC11 nuevo; FR-10 con log + re-pedido, sin estado persistido), I9 (sin
  `coalesce(verified_at, now)`), I10 (AC5 con emails inexistentes y mutación "no consumir si la cuenta no existe"; AC7 con
  mutación "revalidar antes de tomar el lock del user"), mecánicos (`throttle.ts:55`; lista real de conteos de
  `migrate('down', N)`; definición de token vivo sin `expires_at`) y recorte 1 (sin `client_id`, sin `interactionId`, sin
  `clientName`/`homeUrl`: el `complete` responde 204).

- **Vuelta 2 (Fable, 2026-12-10): APPROVED con mecánicos.** Aplicado: AC4 con `RECOVERY_IP_LIMIT` y
  `RECOVERY_EMAIL_LIMIT` altos en el test; mutación de AC7 sin "(o sin `FOR UPDATE`)"; D4 con el handler diferido que
  nunca propaga (`try/catch` y `describeDbError`) y `onClose` que espera los envíos pendientes.

## 📈 Progreso

- 2026-12-09: placeholder del orquestador (Opus) al planificar la Consola.
- 2026-12-10: issue completo armado por el orquestador (Opus) para la tanda de producción; vueltas 1 y 2 del crítico aplicadas.
- 2026-12-10: implementado (back-bd). Hecho: migración `1796320143293_password-recovery.sql` (D1) y los 10 conteos de `migrate('down', N)` subidos en 1, cada uno con su comentario (`application-home-url` 7→8, `console-apps-schema` 2→3, `first-party-schema` sin conteo→2, `oidc-payloads-account` :27 y :50 3→4, `oidc-schema` 13→14, `open-access-audit` 4→5, `post-logout-uris` 6→7, `session-lifecycle-audit` 5→6, `signup-schema` 9→10); D8 `src/identity/revoke-user.ts` (la suspensión la usa, AUT-18 en verde); `src/recovery/` (D2 a D7, D10); config `RECOVERY_*` (D9); docs (D11). Tests: `recovery-schema`, `recovery-request` (AC2, AC3, AC5, AC9, AC10, AC11, D4 onClose), `recovery-timing` (AC4), `recovery-complete` (AC6, AC7, AC8, D6), `recovery-mail-templates` (unit) y config (D9). Suite: ver el resumen de la entrega.
- Mutaciones (cada una hizo fallar su test, restauradas): AC1 lista vieja de auditoría sin `app.person.reactivated`; AC2 no invalidar el anterior / invalidar solo los no vencidos; AC3 ignorar el freno de email; AC4 esperar el `send`; AC5 no consumir el freno de IP; AC6 sin `revokeAccount`, sin `security_version`, sin superseder desafíos, `coalesce(verified_at, now)`; AC7 lock del token antes que el del user y sin revalidar tras el lock; AC8 consumir el token antes de la política; AC9 origen distinto del issuer; AC10 loguear el link; AC11 no borrar la fila `recovery_email`; D4 sin `drain` en `onClose`.
- Ajustes post-revisión (rama `fix/AUT-29-ajustes`): (1) `app.drainRecoveryMail` expuesto y esperado en el `afterEach` del harness (antes `vi.waitFor(() => undefined)` no esperaba nada); (2) `revokeEverythingForUser` invalida también el token de recuperación vivo de la persona (suspender y reactivar dentro de los 30 min ya no revive el link; test AC7 nuevo); (3) `recovery.mail_failed` loguea `mailError` con solo `errCode` (el `code` del error; la clave `code` la censura el logger) y `responseCode` del error, nunca el mensaje (test D4).

## Desvíos respecto del issue

- Las tres rutas usan `strictValidatorCompiler` (de la consola, AUT-24) para que "body estricto" sea un 400 ante campo extra o tipo incorrecto; el ajv por defecto de Fastify descarta los extras en silencio.
- El piso de 300 ms es un bucle (no un solo `sleep`) porque un timer puede despertar antes. AC4 depende de que el trabajo de la cuenta que existe dure menos que el piso: con la base compartida muy cargada (otros agentes corriendo tests, ~25 a 100 ms por consulta) la mediana de la cuenta existente subió a ~665 ms y el test falló; con carga normal pasa. Re-correrlo solo.
- `StackOptions.mailer` (nuevo, opcional) en `test/db/oidc-harness.ts` para inyectar el mailer con compuerta.
- `passwordCodes` (nueva, en `src/signup/policy.ts`) comparte la política de contraseña entre el registro y la recuperación; `profileDetails` sigue dando lo mismo.
- Sin credencial `password` activa al completar (deshabilitada tras el pedido) se responde 400 `RECOVERY_TOKEN_INVALID` y se audita `failed`/`invalidated`.
- El mail de confirmación va al email primario de la persona.

