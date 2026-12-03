# AUT-15 · Registro abierto 2/2 · Crear cuenta con código, o sumar la app si ya tenés cuenta

<!-- Issue detallado de la tarjeta de Brújula AUT-15. No es una spec del pipeline (va después del MVP). Fecha: 2026-12-03.
Rama: feat/S0-cimientos, ENCIMA de AUT-14 (no arrancar sin AUT-14 aprobada). Decisión de producto: ADR AUTH-010.
Orquestado por Opus; lo revisa el crítico (Fable) antes de implementar; lo implementa Codex o Antigravity; lo revisa Opus. -->

**Sprint:** S1 (registro) · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `docs/adr/AUTH-010-open-signup-from-app.md`,
`docs/issues/AUT-14.md` (schema, Mailer, config) y `docs/issues/AUT-8.md` (GCRA, auditoría, timing, estilo de tests).
Estándares: `~/.claude/standards/backend-architecture-standards.md` y `database-architecture-standards.md`.
**Trazabilidad:** AUTH-010 (decisiones 3-6) · AUT-14 · AUT-8 (`throttle.ts`, `hash-limiter.ts`, `audit-events.ts`,
`sendRateLimited`) · AUT-6 (`finishLogin`, `authorizeClient`) · `mvp-contracts.md` (envelope) · AUP-12 (consume este
contrato) · BRU-46.
**Commits:** los agentes no commitean. Todo queda en el árbol de `feat/S0-cimientos` y se avisa; commitea Juan.

---

## 🎯 Objetivo

Tres endpoints del Portal que permiten crear una cuenta Nexo **desde la interacción de una app**, sin dejar enumerar
cuentas: pedir un código por mail, verificarlo y, si el email es nuevo, completar nombre y contraseña. Si el email ya tenía
cuenta, **el código alcanza para entrar** y Nexo le suma la app de origen.

## 🗺️ El flujo completo

```mermaid
flowchart TD
    S([Portal /registro/uid]) --> E[POST /v1/portal/signups<br/>email]
    E -->|siempre 202<br/>misma respuesta| M[(Mail con código<br/>nuevo ≠ existente)]
    M --> V[POST /v1/portal/signups/verify<br/>código]
    V -->|400 CODE_INVALID<br/>quedan N intentos| V
    V -->|400 CODE_EXPIRED<br/>vencido / agotado / reemplazado| E
    V -->|200 next=profile<br/>email nuevo| C[POST /v1/portal/signups/complete<br/>nombre + contraseña]
    V -->|200 next=continue<br/>email existente activo| L{¿tiene acceso<br/>a la app?}
    V -->|403 ACCOUNT_UNAVAILABLE<br/>user suspendido| X([Fin: cuenta no disponible])
    L -->|no, y nada suspendido| ADD[suma Membership +<br/>ApplicationAccess] --> OK
    L -->|ya lo tenía| OK
    L -->|membresía o acceso suspendido| DENY[denyInteraction<br/>access_denied]
    C -->|400 VALIDATION_FAILED<br/>todos los campos| C
    C -->|200| NEW[crea User + email verificado +<br/>credencial + Membership + Access<br/>UNA transacción] --> OK
    OK[finishLogin → continuation] --> APP([La app recibe el code])
    DENY --> APP2([La app recibe error=access_denied])
```

## 🔁 Ciclo de vida de un desafío (`signup_challenges`)

```mermaid
stateDiagram-v2
    [*] --> vivo: POST /signups (INSERT, expira en 600 s)
    vivo --> reemplazado: otro POST /signups en la misma interacción (superseded_at)
    vivo --> vivo: código mal (attempts + 1, quedan 5 - attempts)
    vivo --> agotado: attempts = 5
    vivo --> vencido: now >= expires_at
    vivo --> verificado: código bien (verified_at)
    verificado --> consumido: email existente → link + finishLogin (consumed_at)
    verificado --> consumido: /complete OK (consumed_at, misma transacción que el alta)
    verificado --> vencido: /complete después de verified_at + 900 s
    reemplazado --> [*]
    agotado --> [*]
    vencido --> [*]
    consumido --> [*]
```
Un desafío **vivo** es `consumed_at IS NULL AND superseded_at IS NULL` (lo garantiza el índice único parcial de AUT-14:
uno por interacción). "Agotado" y "vencido" no tienen columna: se derivan de `attempts` y de `expires_at`.

---

## 📜 Contrato (lo consume AUP-12: no lo cambies sin anotarlo en Desvíos y avisar)

Común a los tres endpoints:
- `onRequest`: **Origin estricto** igual que `POST /v1/portal/sessions` (403 `ACCESS_DENIED` si falta o difiere).
- Body JSON con schema typebox `additionalProperties: false`. Respuestas con `cache-control: no-store`.
- Interacción: la resuelve la cookie `_interaction` y el `interactionId` tiene que coincidir; si no, **404 `NOT_FOUND`**
  (el mismo de hoy).
- Errores con el envelope `{ error: { type, code, message, requestId, details? } }` y el `sendError`/`sendRateLimited`
  existentes de `src/portal/routes.ts` (o movidos a un módulo compartido: no dupliques). **Hoy `sendError` no acepta
  `details`** (`routes.ts:33-44`): se le suma un parámetro opcional, sin cambiar las llamadas del login.
- ⚠️ **Los schemas typebox solo acotan tipo y tamaño bruto**, nunca reglas de dominio: el error handler convierte **todo**
  fallo de schema en `VALIDATION_FAILED` **sin** `details` (`src/app.ts:102-105`). Si el schema de `/complete` llevara
  `minLength: 15`, nunca saldrían `PASSWORD_TOO_SHORT` ni "todos los errores juntos". Topes brutos: `email` ≤ 320,
  `name` ≤ 400, `password` ≤ 1024 (evita hashear megas), `code` ≤ 16. Las reglas de D8, la forma del email y el formato
  del código (exactamente `^[0-9]{6}$`, sin limpiar nada) se validan **en el service** y salen con `details`. Un `code` mal
  formado se rechaza **antes** de los frenos por email y del desafío: no consume cupo de `signup_verify_email` ni un intento.

### 1) `POST /v1/portal/signups` — pedir el código

```jsonc
// request
{ "interactionId": "abc", "email": "Persona@Example.com " }
// 202 (SIEMPRE el mismo cuerpo, exista o no la cuenta)
{ "data": { "expiresInS": 600, "resendAfterS": 60 } }
```

| Status | `code` | Cuándo |
|--------|--------|--------|
| 202 | — | Código generado (y mail intentado). **Igual para email nuevo y existente.** |
| 400 | `VALIDATION_FAILED` | Email inválido tras normalizar: > 254, sin forma `local@dominio.tld`, o con cualquiera de `< > ( ) , ; : " [ ] \` o caracteres de control (`\u0000-\u001F`, `\u007F`). Regex sugerida: `^[^\s@<>(),;:"\[\]\\\u0000-\u001F\u007F]+@[^\s@<>(),;:"\[\]\\\u0000-\u001F\u007F]+\.[^\s@<>(),;:"\[\]\\\u0000-\u001F\u007F]+$`. `details: [{ field: "email", code: "EMAIL_INVALID" }]`. **Por qué tan estricta:** `a<victima@x.com>` o `x,victima@x.com` harían que el mail salga a otra dirección con otra clave de freno (mail bombing), y `\0` da 500 de Postgres. |
| 403 | `SIGNUP_CLOSED` (`authorization_error`) | La app no acepta registros (`signupAllowed` = false). Depende de la app, nunca del email. |
| 404 | `NOT_FOUND` | Interacción inválida. |
| 429 | `RATE_LIMITED` | Freno por IP o por email (D3), o reenvío **al mismo email** antes de 60 s en la misma interacción. `Retry-After` en segundos. |

### 2) `POST /v1/portal/signups/verify` — verificar el código

```jsonc
// request
{ "interactionId": "abc", "code": "042917" }          // el Portal saca espacios y guiones; el service NO saca nada y exige ^[0-9]{6}$
// 200, email nuevo
{ "data": { "next": "profile" } }
// 200, email existente activo
{ "data": { "next": "continue", "continuation": "/oidc/auth/abc",
            "account": { "access": "granted", "addedApp": "Brújula", "otherApps": ["Forja"] } } }
//   access: "granted" (puede entrar a la app) | "denied" (membresía o acceso suspendido: la continuation termina en
//           error=access_denied y el Portal NO muestra "ya tenías cuenta", navega directo como el login)
//   addedApp: nombre de la app si se sumó en este paso; null si ya tenía acceso o si access = "denied"
//   otherApps: apps con acceso activo de la persona, sin la actual, ordenadas por nombre, máx. 10 ([] si access = "denied")
```

| Status | `code` | Cuándo |
|--------|--------|--------|
| 200 | — | Ver arriba. |
| 400 | `CODE_INVALID` (`validation_error`) | Código incorrecto y **quedan** intentos. `details: [{ field: "code", code: "CODE_INVALID", attemptsLeft: 3 }]`, con `attemptsLeft` entre 4 y 1 (nunca 0). |
| 400 | `CODE_EXPIRED` (`validation_error`) | No hay desafío vivo, venció, se agotó (el 5.º intento fallido ya responde esto, no `CODE_INVALID` con 0), ya se verificó, o perdió una carrera con otro `verify` correcto. El Portal vuelve a pedir un código. |
| 403 | `SIGNUP_CLOSED` | La app dejó de aceptar registros (o se suspendió app o tenant) después del pedido del código (D6b). |
| 400 | `VALIDATION_FAILED` | `code` con formato inválido. |
| 403 | `ACCOUNT_UNAVAILABLE` (`authorization_error`) | El email es de un user `suspended`. El desafío queda consumido. |
| 404 / 429 | como arriba | |

### 3) `POST /v1/portal/signups/complete` — datos de la cuenta nueva

```jsonc
// request
{ "interactionId": "abc", "name": "Ana Pérez", "password": "una frase larga y propia" }
// 200
{ "data": { "continuation": "/oidc/auth/abc" } }
```

| Status | `code` | Cuándo |
|--------|--------|--------|
| 200 | — | Cuenta creada y login completado. |
| 400 | `VALIDATION_FAILED` | **Todos** los campos inválidos juntos en `details`: `NAME_REQUIRED`, `NAME_TOO_LONG` (> 80), `PASSWORD_TOO_SHORT` (< 15 code points), `PASSWORD_TOO_LONG` (> 128), `PASSWORD_EQUALS_EMAIL`. |
| 400 | `CODE_EXPIRED` | No hay desafío verificado vivo para la interacción, o pasaron más de 900 s desde `verified_at`, o ya se consumió (doble envío). |
| 409 | `ACCOUNT_EXISTS` (`validation_error`) | Carrera: el email se registró entre `verify` y `complete` (choque del UNIQUE de `user_emails`). El Portal manda a pedir un código nuevo, que ahora va por el camino "existente". |
| 403 | `SIGNUP_CLOSED` | La app dejó de aceptar registros después del pedido del código (D6b). |
| 404 / 429 | como arriba | 429 también si la cola de hashes está llena (`HashCapacityError`, `Retry-After: 5`, como AUT-8 D7). |

---

## 🧭 Decisiones técnicas (tomadas)

- **D1. Código:** `crypto.randomInt(0, 1_000_000)` con `padStart(6, '0')`. Se guarda
  `HMAC-SHA256(SIGNUP_CODE_KEY, interactionUid + "\0" + emailNormalized + "\0" + code)` (32 bytes). Comparación con
  `crypto.timingSafeEqual`. **Por qué HMAC atado a interacción y email:** sin la clave, una copia de la base no permite
  probar el millón de códigos; y el mismo código no sirve para otra interacción ni para otro email.
- **D2. Intentos atómicos:** primero se **reserva** el intento y después se compara:
  `UPDATE signup_challenges SET attempts = attempts + 1 WHERE id = $1 AND attempts < 5 AND expires_at > $now AND verified_at IS NULL RETURNING attempts, code_hmac`.
  Sin fila → `CODE_EXPIRED`. Con fila → comparar:
  - **No coincide:** si `attempts < 5`, `CODE_INVALID` con `attemptsLeft = 5 - attempts`; si `attempts = 5`, `CODE_EXPIRED`
    (reason `exhausted`).
  - **Coincide:** abre la transacción del paso siguiente y lo **primero** que hace es
    `UPDATE … SET verified_at = $now WHERE id = $1 AND verified_at IS NULL AND superseded_at IS NULL`. **0 filas → rollback y
    `CODE_EXPIRED`** (perdió la carrera contra otro `verify` correcto concurrente). En el camino "existente", `verified_at`,
    el link de D6 y `consumed_at` van en **esa misma** transacción.

  **Por qué:** con 10 intentos concurrentes, leer y después escribir dejaría pasar más de 5 (el mismo bug que AUT-8 AC4).
- **D3. Frenos** (`throttle.ts` de AUT-8, scopes de AUT-14). Todos antes de tocar desafíos o mandar mails; IP primero y,
  si la IP rechaza, no se toca el email:

  | Scope | Endpoint | Clave | Límite / ventana | `T` |
  |-------|----------|-------|------------------|-----|
  | `signup_ip` | `/signups` | SHA-256 de `ipKey(ip)` | 20 / 900 s | 45 s |
  | `signup_email` | `/signups` | `emailDigest(email)` | 3 / 900 s | 300 s |
  | `signup_verify_ip` | `/verify` y `/complete` | SHA-256 de `ipKey(ip)` | 30 / 900 s | 30 s |
  | `signup_verify_email` | `/verify` | `emailDigest` del email **del desafío** | **10 / 86 400 s** | 8640 s |
  | (por desafío) | `/verify` | fila | 5 intentos | — |
  | (por interacción) | `/signups` | desafío vivo **del mismo email** | 1 cada 60 s | — |

  Config con defaults (`SIGNUP_IP_LIMIT`, `SIGNUP_EMAIL_LIMIT`, `SIGNUP_VERIFY_IP_LIMIT`, ventana compartida
  `SIGNUP_WINDOW_S` ≤ 900). El reenvío antes de 60 s da 429 con `Retry-After` = segundos que faltan.
  **Solo cuenta si el email es el mismo del desafío vivo:** con otro email (la persona corrigió un typo con "Cambiar email")
  se crea el desafío nuevo y se supersede el anterior sin esperar. El abuso por rotación de emails ya lo frenan
  `signup_ip` y `signup_email`. **Por qué:** sin esto, corregir un typo antes de 60 s muestra "Hiciste muchos intentos"
  (revisión de AUP-12).

  **`signup_verify_email` (fuerza bruta del código contra una cuenta, hallazgo 4 del crítico):** sin él, 3 desafíos cada
  15 min × 5 intentos = 1440 intentos por día sobre un millón de códigos (~0,14 % por día de entrar a una cuenta ajena sin
  credencial). Con 10 verificaciones por email por día cae a ~0,37 % **por año**. Se consume en **cada** `/verify` (correcto
  o no) después de encontrar el desafío vivo y antes de reservar el intento; una persona real verifica 1 o 2 veces. Es
  configurable (`SIGNUP_VERIFY_EMAIL_LIMIT`, ventana fija de 86 400 s: **no** está sujeta al tope de 900 s de
  `SIGNUP_WINDOW_S`). Su `Retry-After` puede pasar de 900 s: el Portal lo topa en 900 y, si vuelve a chocar, muestra otra vez
  "muchos intentos". **Efecto secundario aceptado (lo confirma Juan al pasar AUTH-010 a ACORDADO):** mientras sostenga el
  ataque (alcanza con una verificación cada ~2,4 h), un atacante puede **impedir el registro** de un email que todavía no
  tiene cuenta y la entrada por código de uno existente. Solo quien ya tiene contraseña conserva otro camino. Se revisa en
  AUT-13.
- **D4. Anti-enumeración en `/signups`:** ambos caminos hacen el mismo trabajo: buscar si el email existe (una query),
  supersede + insert del desafío en una transacción, **después del commit** mandar el mail (template distinto) y auditar.
  La respuesta es idéntica salvo `requestId`. El `send` se espera (`await`) en los dos caminos; si tira, se loguea
  `warn` `signup.mail_failed` (sin email, sin código, sin error crudo del transporte) y la respuesta **sigue siendo 202**:
  un 5xx solo cuando falla el mail delataría algo y no le sirve al usuario (puede pedir otro a los 60 s).
  **User `suspended` en `/signups`:** recibe el template "existente" (no se le dice nada distinto por mail; el
  `ACCOUNT_UNAVAILABLE` llega recién después de un código correcto).
- **D5. Templates de mail** (`src/signup/mail-templates.ts`, funciones puras). **El código nunca va en el asunto** (se ve
  en las notificaciones del celular y en la bandeja sin abrir):
  - Nuevo · asunto "Tu código para crear tu cuenta Nexo" · cuerpo: "Tu código para crear tu cuenta Nexo y entrar a
    {App} es: **123 456**. Vence en 10 minutos. Si no fuiste vos, ignorá este mail: nadie puede crear la cuenta sin el código."
  - Existente · asunto "Tu código para entrar a {App} con Nexo" · cuerpo: "Ya tenés una cuenta Nexo con este email. Tu
    código para entrar a {App} es: **123 456**. Vence en 10 minutos. Si no fuiste vos, ignorá este mail y no compartas el código."
  - Texto plano obligatorio; HTML opcional y mínimo (sin imágenes ni links externos). El código en dos grupos de 3.
- **D6. Email existente activo (`/verify` → `next: "continue"`)**, en **una** transacción (la misma que marca `verified_at`, D2):
  1. `INSERT INTO memberships (tenant_id, user_id) … ON CONFLICT (tenant_id, user_id) DO NOTHING`, y **después un `SELECT
     id, status FROM memberships WHERE tenant_id = $1 AND user_id = $2`**: `ON CONFLICT DO NOTHING RETURNING` no devuelve
     la fila existente.
  2. **Si la membresía existe `suspended`, NO se inserta el access** (quedaría un access activo colgado de una membresía
     suspendida). Si está `active`: `INSERT INTO application_accesses (tenant_id, membership_id, application_id) …
     ON CONFLICT (membership_id, application_id) DO NOTHING`.
  3. **Nunca reactivar** una membresía o un acceso `suspended`: si existían suspendidos, quedan así (lo suspendió un admin).
  4. `consumed_at = now`, auditoría `auth.signup.app_linked` (`metadata: { emailHash, clientId, addedAccess: bool }`).
  Después del commit: `authorizeClient` → si da acceso, `finishLogin(userId)` y `access: "granted"`; si no (algo
  suspendido), `denyInteraction('access_denied')`, `access: "denied"`, `addedApp: null` y `otherApps: []`. **El login por
  código no toca la credencial** (no la necesita ni la cambia).
- **D6b. `self_signup` se revalida** dentro de la transacción de D6 y de D7 (la misma query que arma `signupAllowed` de
  AUT-14 D6: app y tenant `active` y `self_signup = true`). Si dejó de valer → rollback y 403 `SIGNUP_CLOSED`. **Por qué:**
  sin esto, una app que se cierra o se suspende sigue sumando accesos hasta 25 minutos después del pedido del código.
- **D6c. Sesión previa de otra persona en el navegador** (computadora compartida): si hay sesión de A y el código entra
  como B, la librería responde a la `continuation` con un formulario de logout que se envía solo
  (`lib/actions/authorization/resume.js:49-70`), no con el redirect. Ya pasa en el login. No se cambia acá: **un test lo
  fija** (AC5) para que el comportamiento no cambie sin que nadie se entere.
- **D7. Email nuevo (`/complete`)**: validación completa → hash con el `hash-limiter` (**la misma instancia** que usa el
  login: hoy se crea dentro de `buildApp`, `src/app.ts:137`; pasala al módulo de signup, no crees otra, o el tope de 3
  hashes en vuelo se duplica) fuera de la transacción (Argon2 tarda ~40 ms y no tiene que tener una conexión tomada) →
  **una** transacción: `users (display_name)`, `user_emails
  (email_normalized, verified_at = now, is_primary = true)`, `credentials (kind 'password')`, `memberships`,
  `application_accesses`, `consumed_at` del desafío (con `WHERE consumed_at IS NULL`: si no actualiza 1 fila, rollback y
  `CODE_EXPIRED`) y auditoría `auth.signup.account_created`. Error `23505` en `user_emails_email_normalized_key` →
  rollback → 409 `ACCOUNT_EXISTS`. Después del commit, `finishLogin`.
  **El desafío consumido es la idempotencia**: un doble submit encuentra el desafío consumido y da `CODE_EXPIRED`, nunca
  dos cuentas.
- **D8. Política de contraseña** (NIST SP 800-63B-4, factor único): de 15 a 128 code points, sin reglas de composición, sin
  `trim`, distinta del email (comparación con `normalizeEmail` de los dos lados). Nombre: `trim`, de 1 a 80 code points.
  **Por qué 15:** es el mínimo de NIST cuando la contraseña es el único factor y coincide con lo que ya exige el seed.
  En la pantalla se explica como "una frase sirve" (AUP-12).
- **D9. Claim `name`:** scope `profile` habilitado con `claims: { profile: ['name'] }`; `findAccount` devuelve
  `name: display_name ?? undefined`; `loadExistingGrant` agrega `profile` a los scopes OIDC del grant. Brújula lo pide
  (BRU-46). Los clients que no pidan `profile` no reciben `name`.
- **D10. Capas:** `src/signup/` con `routes.ts` (solo HTTP: schemas, frenos, mapeo de errores), `service.ts` (reglas y
  transacciones; recibe `db`, `mailer`, `clock`, `config`; nunca `request`/`reply`), `challenges.ts` (SQL del desafío),
  `code.ts` (generar y HMAC), `mail-templates.ts`. Errores de dominio como clases (`CodeInvalidError`, `CodeExpiredError`,
  `AccountExistsError`, …) que `routes.ts` mapea a la tabla del contrato **en un solo lugar**. La ruta de login no cambia.
- **D11. Auditoría** (tabla de AUT-8, actions de AUT-14). Metadata permitida: `emailHash`, `clientId`, `reason`
  (`mismatch|expired|exhausted|suspended`), `addedAccess`, `accountExists` (solo en `code_requested`). Los tipos
  `AuditAction` y de metadata de `src/audit/audit-events.ts` se amplían en AUT-14; si falta un valor, se suma acá. **Nunca** código,
  HMAC, email en claro, nombre, contraseña ni `interactionId`. Los 429 no se auditan (como AUT-8).

---

## 🚫 Fuera de alcance

- Pantallas (AUP-12) y Brújula (BRU-46).
- Login por código **sin** pasar por registro (un "entrar con código" en el login): no está pedido.
- Cambiar el email de una cuenta, segundo email, MFA, recuperación (S4), invitaciones (S3).
- Job de limpieza (S2) y todo lo de AUT-13.

## 🧱 Límites duros

| ⛔ No | Por qué |
|------|---------|
| Responder distinto en `/signups` según exista o no el email (status, cuerpo, headers o un `await` que solo corre en un camino) | Es la regla de oro de AUTH-010. |
| Decir en `/verify` cuántos intentos quedan **antes** de reservar el intento | Carrera (D2). |
| Reactivar una membresía o un acceso `suspended` | Lo suspendió un admin (D6). |
| Crear la cuenta en varias transacciones o mandar el mail antes del commit | Estándar de backend: side effects después de persistir; nada a medio crear. |
| Guardar o loguear el código en claro, o meterlo en el asunto del mail | D1 y D5. |
| Usar `SHA-256` pelado para el código | 6 dígitos se revierten offline (D1). |
| Duplicar `sendError`, `sendRateLimited` o el chequeo de Origin | Una sola forma de error (estándar de backend). |

---

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

0. **Retoques de la revisión de AUT-14** (antes de empezar):
   - `test/unit/smtp-mailer.test.ts`: además del header, afirmar que `msg.envelope.to` **no** contiene `victima@x.com`
     (el envelope es el RCPT TO real).
   - `src/mail/smtp-mailer.ts`: sacar la opción `jsonTransport` que solo usan los tests; recibir las opciones de transporte
     desde afuera (por ejemplo `transport?: SMTPTransport.Options | { jsonTransport: true }`).
   - `docs/api/mvp-contracts.md`: documentar `prompt=create` en `/oidc/auth` (redirige a `/registro/<uid>`) y
     `prompt_values_supported`; anotar en `docs/CHANGELOG.md` que se sacó `maskedEmail?` de la fila del GET de interacción
     (nunca se devolvió).
   - Reformatear la indentación de `.oxlintrc.json`.
1. **Unit en rojo** (`test/unit/`): `signup-email.test.ts` (la validación del contrato rechaza `a<victima@x.com>`,
   `x,victima@x.com`, `a@b.c\u0000` y acepta `ana.perez+tag@ejemplo.com.ar`), `signup-code.test.ts` (6 dígitos con ceros a la izquierda; mismo código con otra
   interacción u otro email da otro HMAC; `verifyCode` usa comparación de tiempo constante: espiá `timingSafeEqual`),
   `signup-policy.test.ts` (D8: 14 y 15 code points con emojis; 128 y 129; igual al email con mayúsculas y espacios; nombre
   `'   '`, 80 y 81), `signup-mail-templates.test.ts` (el código no aparece en el asunto; aparece en el cuerpo agrupado; nombre
   de la app), `config.test.ts` (los `SIGNUP_*`).
2. **Harness:** **cada caso de test usa un email propio** (o trunca `login_throttle` en el `afterEach`): el cupo de 10
   verificaciones por email por día es justo para los propios tests, y compartir email convierte un `CODE_EXPIRED` esperado
   en un 429. Fake mailer que guarda los mensajes; helper `codeFromMail(fake, to)` que saca el código del texto (es la
   forma de leerlo en los tests: **nunca** desde la base). Sumar `signup_challenges` a los `TRUNCATE`.
3. `test/db/signup-request.test.ts` en rojo → `/signups` hasta verde (AC2).
4. `test/db/signup-verify.test.ts` en rojo → `/verify` hasta verde (AC3, AC5).
5. `test/db/signup-complete.test.ts` en rojo → `/complete` hasta verde (AC4).
6. `test/db/signup-timing.test.ts` y `signup-audit.test.ts` (AC6), con el patrón de AUT-8.
7. D9 (`name`) + AC7.
8. **Docs:** `mvp-contracts.md` (los 3 endpoints con la tabla de errores de arriba), `data-model-mvp.md` (estados del
   desafío), `architecture-mvp.md` (módulo `signup` y frenos), `.env.example` (`SIGNUP_*`), `docs/CHANGELOG.md`, `CLAUDE.md`.

## 🧪 Criterios de aceptación

Cada test lleva el ID (`AUT-15-AC3: …`) y en Progreso se anota la mutación que lo rompió.

| ID | Criterio (Dado / Cuando / Entonces) | Mutación que lo tiene que romper |
|----|--------------------------------------|----------------------------------|
| AC1 | Unit del paso 1 en verde. | `padStart` fuera (código de 5 dígitos); HMAC sin el email. |
| AC2 | **Pedir código.** Dados un email nuevo y uno del seed, cuando piden código en dos interacciones distintas, entonces status, headers (salvo `x-request-id`) y cuerpo son idénticos, y el fake recibió un mail de cada template. Un segundo pedido en la misma interacción antes de 60 s da 429 con `Retry-After` 1-60; a los 60 s (`Date` falso) da 202 y **el código viejo ya no sirve** (`CODE_EXPIRED`). Con **otro** email en la misma interacción antes de 60 s: 202 y el desafío anterior queda superseded. El 4.º pedido del mismo email en la ventana da 429 sin crear desafío ni mandar mail. App con `self_signup = false`: 403 `SIGNUP_CLOSED` sin desafío ni mail. Si `mailer.send` tira: 202 igual, log `signup.mail_failed` sin email ni código. | Responder 200 vs 202 según exista; no supersede del desafío anterior; mandar el mail sin `await` solo en un camino. |
| AC3 | **Verificar.** Código mal → 400 `CODE_INVALID` con `attemptsLeft` 4, 3, 2, 1; el 5.º mal da `CODE_EXPIRED`; después, **incluso el código correcto** da `CODE_EXPIRED`. A los 601 s del pedido (la interacción vive 1800 s), `CODE_EXPIRED`. 10 `verify` concurrentes con códigos malos → exactamente 5 cuentan (`attempts = 5`) y el resto da `CODE_EXPIRED`. 2 `verify` concurrentes con el código **correcto** → uno avanza y el otro da `CODE_EXPIRED`, y en la base hay un solo link/alta. Un `verify` repetido tras uno exitoso → `CODE_EXPIRED`. **Freno por email:** con 3 interacciones distintas del mismo email, la 11.ª verificación del día da 429 sin reservar intento. Interacción vencida (+1801 s) → 404 `NOT_FOUND`. | Leer `attempts` y escribir en dos statements; contar solo los fallos después de comparar; no chequear las filas del `UPDATE verified_at`. |
| AC4 | **Email nuevo.** `verify` → `next:"profile"`; `complete` con datos inválidos → 400 con **todos** los `details`; con datos válidos → 200 y, siguiendo la `continuation`, el `redirect_uri` recibe `code` y el canje da tokens con `sub` del user nuevo. En la base: un user `active` con `display_name`, email `verified_at` no nulo y primario, credencial Argon2id que verifica con la contraseña, membership y access `active` de Brújula. Si el insert del access falla (inyectado), **no queda nada** (ni user ni email). Doble `complete` → el segundo `CODE_EXPIRED` y un solo user. `complete` a los 901 s del `verify` → `CODE_EXPIRED`. Carrera: un user con ese email creado entre `verify` y `complete` → 409 `ACCOUNT_EXISTS`. | Crear en varias transacciones; no chequear `consumed_at` en el `UPDATE` (doble submit crea dos o choca con 500). |
| AC5 | **Email existente.** Dado el user del seed con acceso solo a una app "Forja" (creada en el test, otro client), cuando se registra desde Brújula y verifica el código, entonces `next:"continue"`, `access:"granted"`, `addedApp:"Brújula"`, `otherApps:["Forja"]`, se creó el access, la contraseña no cambió y la `continuation` termina en `code` (sin volver a `/registro`). Si ya tenía Brújula: `addedApp:null`, `access:"granted"`. Con el access de Brújula `suspended`: sigue `suspended`, `access:"denied"`, `addedApp:null`, `otherApps:[]` y la app recibe `error=access_denied`. Con la **membresía** del tenant `suspended`: no se crea ningún access. User `suspended` → 403 `ACCOUNT_UNAVAILABLE` y no se crea nada. App con `self_signup` apagado **entre** `/signups` y `/verify` → 403 `SIGNUP_CLOSED` sin link. **Sesión previa de otra persona** (D6c): queda fijado por test lo que devuelve la `continuation`. | Reactivar el access suspendido; insertar el access con la membresía suspendida; listar la app actual en `otherApps`; no revalidar `self_signup`. |
| AC6 | **Auditoría, timing y logs.** Cada camino deja su fila (`code_requested` con `accountExists`, `code_failed` con `reason`, `account_created`, `app_linked` con `addedAccess`) sin código, email, nombre ni contraseña en ninguna columna; 429 sin fila. Timing de `/signups` (30 rondas intercaladas): `mediana(existente) >= 0.5 × mediana(nuevo)` y viceversa. Logs capturados de AC2-AC5 sin email, código, nombre ni contraseña. | Loguear el email en `signup.mail_failed`; saltear la query de existencia en un camino. |
| AC7 | **Claim `name`.** Con `scope=openid email profile api`, el ID token del user nuevo trae `name`; sin `profile`, no. | No agregar `profile` al grant. |
| AC8 | Toda la suite (AUT-1 a AUT-14) sigue verde; `typecheck` y `lint` limpios. | (regresión) |

```sh
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" db:up
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" test:unit                        # AC1
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" exec vitest run --project db test/db/signup-request.test.ts test/db/signup-verify.test.ts test/db/signup-complete.test.ts test/db/signup-audit.test.ts test/db/signup-timing.test.ts
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" test                             # todo (AC8)
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" typecheck
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" lint
```

**Manual (Juan, con `curl` o desde AUP-12):** pedir código con un mail inventado y con `dev@example.com`, ver los dos mails
en `http://127.0.0.1:8025` (distintos) y comprobar que las respuestas HTTP son iguales.

## 📎 Obligaciones para otras tarjetas

- **AUP-12:** el contrato de arriba es la fuente. Fixture único en `e2e/fixtures/auth-contrato.ts`, como AUP-3.
- **BRU-46:** pedir `scope=openid email profile api` y `prompt=create` en "Crear cuenta". El callback tiene que aceptar un
  `sub` que Brújula no conoce (primer ingreso) y crear o vincular a su persona: eso lo decide BRU-46 en su repo.
- **AUT-13 (antes de exponer):** HMAC con clave también para `emailDigest` de los scopes `signup_*`; proveedor SMTP real;
  revisar si 3 códigos/15 min por email alcanza contra el spam a casillas ajenas; **revisar el bloqueo dirigido de registro**
  que habilita `signup_verify_email` (D3), por ejemplo con device cookie o CAPTCHA a partir de cierto umbral.
- **S2:** limpieza de `signup_challenges`.

## ❓ Decisiones para Juan

Ninguna abierta. Tomadas por defecto (reversibles): contraseña de 15 a 128 caracteres (D8); los mails dicen el nombre de la
app; `otherApps` muestra hasta 10 apps.

## 📈 Progreso

- 2026-12-03: issue armado por el orquestador (Opus).
- 2026-12-03: crítica de Fable con CHANGES REQUIRED. Aplicado: validación estricta del email (mail bombing), `access`
  granted/denied en `/verify`, sin `attemptsLeft: 0`, `details` en `sendError` y schemas solo con topes brutos, carrera de
  dos `verify` correctos, template del user suspendido, membresía suspendida sin access, SELECT después del
  `ON CONFLICT`, revalidación de `self_signup` (D6b), sesión previa de otra persona fijada por test (D6c), freno
  `signup_verify_email` contra la fuerza bruta del código y la misma instancia del hash-limiter.
- 2026-12-03: segunda vuelta de Fable con **APPROVED**. Retoques: el bloqueo dirigido de registro queda declarado (D3 y ADR)
  y pasa a obligación de AUT-13; un email por caso de test; `code` mal formado no consume cupo. Listo para implementar.
- 2026-12-03: implementados los pasos 0 a 8 en `feat/S0-cimientos`. Los tests de validación, solicitud, verificación,
  alta y claim `name` se agregaron y ejecutaron antes de conectar sus implementaciones. Se agregó cobertura de auditoría,
  30 rondas de timing intercaladas, carreras de emisión, verificación y alta, rollback del alta y revalidación de
  `self_signup` dentro de la transacción de vínculo. La suite enfocada de AUT-15 pasó con 30 tests DB en cinco archivos.
- Con PostgreSQL y Mailpit locales saludables se probó `POST /v1/portal/signups` por HTTP con el adaptador SMTP real
  y una base efímera. Un email nuevo y el email del seed devolvieron el mismo 202 y su mismo body. Mailpit recibió
  las dos plantillas correspondientes.
- La primera suite completa detectó que la aserción exacta de defaults de AUT-1 todavía no incluía `signup`.
  Se actualizó para comprobar los cinco defaults y que el bloque nuevo esté congelado. `pnpm test:unit` pasó con 97 tests.
- **AC8:** `pnpm test` pasó con 240 tests en 39 archivos usando la URL de prueba de `.env.example`. También pasaron
  `pnpm typecheck`, `pnpm lint` y `git diff --check`. Queda para revisión en `feat/S0-cimientos`.
- Mutaciones temporales ejecutadas y revertidas:
  - **Paso 0:** pasar el destinatario como string volvió a introducir `victima@x.com` en `envelope.to`.
  - **AC1:** quitar el relleno produjo `42` en lugar de `000042`. Quitar el email del HMAC hizo iguales los HMAC de
    dos emails con el mismo código e interacción.
  - **AC2:** aplicar la espera a cualquier email convirtió la corrección del email en 429. Quitar `supersede`
    hizo fallar la inserción por el índice único de desafíos vivos.
  - **AC3:** quitar la cota del `UPDATE` de intentos provocó un 500 en lugar de `CODE_EXPIRED`.
  - **AC4:** quitar `BEGIN` dejó un usuario persistido después del fallo de creación del acceso.
  - **AC5:** ignorar el estado de la membresía creó un acceso activo indebido. Saltear la revalidación transaccional
    devolvió 200 en lugar de `SIGNUP_CLOSED`.
  - **AC6:** incluir el email en el log de fallo SMTP rompió el test de privacidad.
  - **AC7:** quitar `profile` del grant nuevo omitió `name` aun cuando el client había pedido ese scope.

- 2026-12-03, segunda revisión: **AC3** sincroniza las dos reservas reales para un email nuevo antes de marcar
  el desafío como verificado. Con la guarda, las respuestas son 200 con `next: "profile"` y 400 con
  `CODE_EXPIRED`. La mutación que reemplazó `if (!(await markVerified(...))) throw new CodeExpiredError();`
  por `await markVerified(...);` hizo fallar el test con dos respuestas 200. Se revirtió la mutación.
- **AC6:** se comprueba la fila de auditoría por request para `expired`, `exhausted` y `suspended`. En el caso
  suspendido también se comprueba el ID del actor. La prueba con dos reservas simultáneas del último intento
  reprodujo `expired` en la solicitud perdedora. Al releer el contador del desafío pendiente, ambas solicitudes
  quedaron auditadas como `exhausted` y conservaron el 400 con `CODE_EXPIRED`. Pasaron los 19 tests de verificación
  y auditoría.
- Validación de la segunda revisión en `feat/S0-cimientos`: `pnpm typecheck`, `pnpm lint` y `pnpm test`
  en verde. La suite completa pasó con 244 tests en 39 archivos contra PostgreSQL local, con la URL de prueba de
  `.env.example`. Queda para revisión.

### Desvíos respecto del issue

- Se agregó una migración nueva con un índice parcial para desafíos reemplazados. El contrato exige
  `CODE_EXPIRED` si se ingresa el código anterior aunque exista un desafío nuevo. La verificación compara contra
  los HMAC reemplazados de la misma interacción y el índice evita escanear toda la tabla. Las migraciones anteriores
  conservan su contenido.
- La emisión usa un advisory lock transaccional por interacción para serializar también la primera solicitud
  concurrente, cuando todavía no hay una fila que bloquear.
- Al comprobar paridad de headers se excluye `Date`, generado por HTTP, además de `X-Request-Id`. Los headers de
  contrato se comparan completos.
