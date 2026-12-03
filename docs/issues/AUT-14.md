# AUT-14 · Registro abierto 1/2 · Base: mails, política por app y modo "crear cuenta"

<!-- Issue detallado de la tarjeta de Brújula AUT-14. No es una spec del pipeline (va después del MVP). Fecha: 2026-12-03.
Rama: feat/S0-cimientos (encima de a9f9550, AUT-8). Decisión de producto: ADR AUTH-010 (registro abierto desde la app, con código).
Orquestado por Opus; lo revisa el crítico (Fable) antes de implementar; lo implementa Codex o Antigravity; lo revisa Opus. -->

**Sprint:** S1 (registro) · **Lo implementa:** back-bd. Antes de tocar código leé, en este orden: `CLAUDE.md` del repo,
`docs/adr/AUTH-010-open-signup-from-app.md`, este issue entero y `docs/issues/AUT-8.md` (de ahí salen el freno GCRA, la
auditoría y el estilo de tests). Estándares: `~/.claude/standards/backend-architecture-standards.md`,
`database-architecture-standards.md` y `operability-standards.md` §1 (config y secretos).
**Trazabilidad:** AUTH-010 (decisiones 1, 2, 7, 8) · AUTH-009 (decisión 2, reemplazada en parte; decisión 8, SMTP sandbox) ·
`data-model-mvp.md` · `mvp-contracts.md` (GET de la interacción) · AUT-8 (`throttle.ts`, `audit_events`) · AUT-15 (la usa) ·
AUP-12 (Portal) · BRU-46 (Brújula).
**Commits:** los agentes no commitean. Todo queda en el árbol de `feat/S0-cimientos` y se avisa; commitea Juan.

---

## 🎯 Objetivo (en una línea)

Dejar los cimientos del registro, **sin endpoints de registro todavía**: el schema, el envío de mails (Mailpit en local), la
marca "esta app acepta registros" y que una app pueda abrir Nexo directamente en modo **crear cuenta**.

## 🗺️ Dónde encaja

```
                      ┌──────────────────────── AUT-14 (este issue) ────────────────────────┐
                      │  schema · Mailer + Mailpit · self_signup · prompt=create · GET mode  │
                      └──────────────────────────────────┬──────────────────────────────────┘
                                                         │ usa
                      ┌──────────────────────────────────▼──────────────────────────────────┐
                      │  AUT-15: POST /v1/portal/signups · /verify · /complete               │
                      └──────────────────────────────────┬──────────────────────────────────┘
                                                         │ consume (contrato fijado en AUT-15)
          AUP-12 (Portal: pantallas)  ◀──────────────────┘──────────────────▶  BRU-46 (Brújula: "Crear cuenta")
```

## ✅ Alcance

**Adentro:**
1. ADR AUTH-010 (ya escrito, PROPUESTO) + nota en AUTH-009.
2. Migración `signup` (ver D1): `applications.self_signup`, `users.display_name`, tabla `signup_challenges`, CHECKs ampliados
   de `login_throttle.scope` y `audit_events.action`.
3. Puerto `Mailer` (`src/mail/mailer.ts`) con adaptador SMTP (`src/mail/smtp-mailer.ts`) y fake en memoria para tests
   (`test/helpers/fake-mailer.ts`: el directorio de helpers existente). Mailpit en `docker-compose.yml`.
4. Config nueva: `MAIL_SMTP_URL`, `MAIL_FROM`, `SIGNUP_CODE_KEY` (D4). `pnpm keys:dev` genera también `SIGNUP_CODE_KEY`.
5. OIDC: `prompt=create` (D5) con `finishLogin` que resuelve también `create`, `prompt_values_supported` en discovery,
   `ttl.Interaction` 1800 (D5b), `interactions.url` a `/registro/<uid>` cuando corresponde, y el
   `GET /v1/portal/interactions/:id` devuelve `mode` (`login` | `signup`) y `signupAllowed` (D6).
6. Seed: Brújula con `self_signup = true` (D7).
7. Tests y docs.

**🚫 Fuera de alcance (NO lo hagas acá):**
- Los endpoints `POST /v1/portal/signups*`, la generación y verificación de códigos y los templates de mail: son de **AUT-15**.
- Cualquier cambio en `nexo-auth-portal` (es de AUP-12) o en Brújula (BRU-46).
- El job de limpieza de `signup_challenges` (S2, junto con `login_throttle`).
- Proveedor SMTP real, SPF/DKIM y todo lo de AUT-13.
- Invitaciones (S3) y recuperación (S4).

## 🧱 Límites duros (si te ves haciendo esto, frená)

| ⛔ No | Por qué |
|------|---------|
| Editar una migración existente | Regla del repo: las migraciones son siempre nuevas. |
| Importar `oidc-provider` fuera de `src/oidc/` | Regla de lint y AUTH-009 §3: la librería queda detrás de un módulo propio. |
| Loguear `MAIL_SMTP_URL`, `SIGNUP_CODE_KEY`, emails o bodies | `CLAUDE.md`: logs sin secretos ni datos personales. Los errores de config nombran el campo, nunca el valor. |
| Mandar mails desde un test contra Mailpit real en `pnpm test` | Los tests usan el fake. Mailpit es para la prueba manual y el e2e del Portal. |
| Exponer Mailpit fuera de `127.0.0.1` | Es una bandeja con códigos de acceso. |
| Agregar ORM, Redis, una cola o un outbox | Sin caso actual (estándar de dependencias). |
| Cambiar el contrato de `POST /v1/portal/sessions` | AUP-3 lo consume tal cual. |

---

## 🧭 Decisiones técnicas (tomadas)

### D1. Schema (una migración nueva: `pnpm db:migrate:create signup`, archivo `.sql`)

```mermaid
erDiagram
    applications ||--o{ signup_challenges : "registro desde"
    applications {
        uuid id PK
        boolean self_signup "NUEVA · NOT NULL DEFAULT false"
    }
    users {
        uuid id PK
        text display_name "NUEVA · NULL (users previos) · 1-80 chars"
    }
    signup_challenges {
        uuid id PK "uuidv7()"
        text interaction_uid "NOT NULL · 1-128"
        text client_id "NOT NULL"
        uuid application_id FK "NOT NULL → applications"
        text email_normalized "COLLATE C · NOT NULL · minúsculas · <= 254"
        bytea code_hmac "NOT NULL · 32 bytes"
        smallint attempts "NOT NULL DEFAULT 0 · 0..5"
        timestamptz created_at "NOT NULL (lo pone la app)"
        timestamptz expires_at "NOT NULL · > created_at"
        timestamptz verified_at "NULL"
        timestamptz consumed_at "NULL"
        timestamptz superseded_at "NULL"
    }
```

Reglas en la base (no solo en código):
- `signup_challenges_attempts_check CHECK (attempts BETWEEN 0 AND 5)`.
- `signup_challenges_code_hmac_check CHECK (octet_length(code_hmac) = 32)`.
- `signup_challenges_email_check CHECK (email_normalized = lower(email_normalized) AND char_length(email_normalized) <= 254)`.
- `signup_challenges_expiry_check CHECK (expires_at > created_at)`.
- `signup_challenges_consumed_check CHECK (consumed_at IS NULL OR verified_at IS NOT NULL)`: no se consume lo que no se verificó.
- **Un solo desafío vivo por interacción:** `CREATE UNIQUE INDEX signup_challenges_one_live_per_interaction_idx ON
  signup_challenges (interaction_uid) WHERE consumed_at IS NULL AND superseded_at IS NULL`.
- `users_display_name_check CHECK (display_name IS NULL OR char_length(btrim(display_name)) BETWEEN 1 AND 80)`.
  **Por qué nullable:** el usuario del seed y cualquier user previo no tiene nombre; un `NOT NULL` obligaría a inventarlo.
  Toda cuenta creada por registro lo completa.
- `login_throttle_scope_check` pasa a `IN ('login_email','login_ip','signup_email','signup_ip','signup_verify_ip','signup_verify_email')`
  (DROP + ADD del constraint dentro de la migración nueva; el down vuelve al CHECK original). **En TypeScript**, ampliar el
  tipo `ThrottleScope` (`src/security/throttle.ts:28`).
- `audit_events_action_check` pasa a sumar `'auth.signup.code_requested'`, `'auth.signup.code_failed'`,
  `'auth.signup.account_created'` y `'auth.signup.app_linked'` (mismo patrón). **En TypeScript**, ampliar `AuditAction` y el
  tipo de su metadata (`src/audit/audit-events.ts:5-19`: hoy `clientId` es obligatorio y `reason` es una unión cerrada; sumar
  los valores de AUT-15 D11).
- **Down** deja todo como estaba. Si hay filas con scopes o actions nuevos, el down falla: está bien, no se borra auditoría
  para bajar una migración.

**Por qué una tabla de desafíos y no reusar `oidc_payloads`:** el desafío tiene contadores y estados que hay que actualizar
de forma atómica con SQL (`UPDATE … SET attempts = attempts + 1 WHERE … RETURNING`), con CHECKs que la base haga cumplir.
Un payload JSON de la librería no da nada de eso.

### D2. Puerto `Mailer` (no "enviar mail" desperdigado)

```ts
// src/mail/mailer.ts
export type MailMessage = { to: string; subject: string; text: string; html?: string };
export type Mailer = { send(message: MailMessage): Promise<void> };
```
- `createSmtpMailer({ url, from })` en `src/mail/smtp-mailer.ts`, **único** módulo que importa la librería SMTP.
- `buildApp` recibe el `Mailer` por dependencias: campo nuevo `AppDeps.mailer?: Mailer` (`src/app.ts:23-29`). Si no viene,
  `buildApp` crea el SMTP con la config. Los tests le pasan un fake que guarda los mensajes en memoria. Nada de mocks de módulo.
- **El adaptador pasa `to` como objeto** (`{ address: message.to }`), nunca como string. Con un string, nodemailer parsea
  listas y nombres (`a<victima@x.com>`, `x,victima@x.com`) y el mail sale a otra dirección (hallazgo 5 del crítico). Test unit
  con esos dos casos usando `jsonTransport`.
- `send` tira en un error de transporte; **quien lo llama** decide (AUT-15: loguea `mail.send_failed` sin datos y no le
  cambia la respuesta al usuario).
- **Dependencia nueva:** `nodemailer` (versión exacta + lockfile; `@types/nodemailer` en dev). **Por qué:** escribir SMTP a
  mano (STARTTLS, AUTH, escape de puntos, encoding de headers) es superficie de bugs sin ganancia; es la librería de facto,
  sin dependencias transitivas. Anotalo en el CHANGELOG con este porqué.

### D3. Mailpit en desarrollo

```yaml
# docker-compose.yml (servicio nuevo, junto a db)
  mail:
    image: axllent/mailpit:<tag exacto, verificado en Docker Hub el día que lo hagas>
    ports:
      - "127.0.0.1:1025:1025"   # SMTP
      - "127.0.0.1:8025:8025"   # bandeja web
```
- `pnpm db:up` levanta los dos (ya usa `--wait`; sumale healthcheck a Mailpit si la imagen lo trae, o que `--wait` no se
  cuelgue).
- `.env.example`: `MAIL_SMTP_URL=smtp://127.0.0.1:1025` y `MAIL_FROM="Nexo <no-reply@nexo.localhost>"`.

### D4. Config nueva (en `loadConfig`, con los mismos patrones)

| Variable | Obligatoria | Validación | Error (nombra el campo, nunca el valor) |
|----------|-------------|------------|------------------------------------------|
| `MAIL_SMTP_URL` | sí | URL con protocolo `smtp:` o `smtps:` | `/MAIL_SMTP_URL` |
| `MAIL_FROM` | sí | 3-254 chars, sin **ningún** carácter de control (`\u0000-\u001F`, `\u007F`): header injection | `/MAIL_FROM` |
| `SIGNUP_CODE_KEY` | sí | base64url ≥ 43 chars (≥ 32 bytes), igual que las cookie keys | `/SIGNUP_CODE_KEY` |

- `pnpm keys:dev` (`src/cli/dev-keys.ts`) imprime también `SIGNUP_CODE_KEY=`.
- **Por qué clave obligatoria y no un default:** con un default conocido, cualquiera con una copia de la base recalcula los
  códigos (6 dígitos = 1 millón de HMAC: instantáneo).

### D5. `prompt=create` (estándar *OpenID Connect Prompt Create 1.0*)

`oidc-provider` 9.15.1 no trae el prompt `create`: se agrega uno propio en `src/oidc/index.ts`, **antes** de `login` en la
policy. **Verificado por el crítico ejecutando la librería** (revisión del 2026-12-03, hallazgo 1).

```mermaid
sequenceDiagram
    autonumber
    participant B as Brújula (BFF)
    participant A as Auth /oidc
    participant P as Portal
    B->>A: GET /oidc/auth?client_id=brujula-dev&prompt=create&...
    A->>A: policy: prompt "create" pedido → interacción
    A-->>P: 303 /registro/<uid>   (interactions.url)
    P->>A: GET /v1/portal/interactions/<uid>
    A-->>P: 200 {interactionId, clientName, mode:"signup", signupAllowed:true}
    Note over P,A: AUT-15: email → código → (nuevo|existente)
    P->>A: (AUT-15) finishLogin(userId) → interactionResult({ login, create: {} })
    A->>A: policy: "create" resuelto porque el result trae la clave create
    A-->>B: 303 redirect_uri?code=...&state=...
```

- `policy.add(new interactionPolicy.Prompt({ name: 'create', requestable: true }), 0)`, **sin Check propio**. Con
  `requestable: true` la librería agrega sola el check `create_prompt` (`lib/helpers/interaction_policy/prompt.js:39-47`).
  `requestable: false` no sirve, porque `checkPrompt` rechaza el valor (`lib/actions/authorization/request_parameters.js:135-139`).
- ⚠️ **La trampa del loop:** al volver de la interacción, un prompt pedido sigue pendiente **hasta que el result tenga su
  clave** (`lib/helpers/oidc_context.js:85-91`, que solo descuenta `Object.keys(result)`). Con `{ login }` solo, la librería
  vuelve a mandar a `/registro/<uid>` para siempre. **Corrección obligatoria:** `getInteraction` devuelve también el prompt
  de la interacción (`'login' | 'create'`), y `finishLogin` manda `{ login: { accountId, remember: true }, create: {} }`
  cuando el prompt es `create`. Vale para **todo** camino que resuelva una interacción `create`: el registro (AUT-15) y
  también `POST /v1/portal/sessions`, porque desde `/registro` la persona puede ir a "¿Ya tenés cuenta? Entrá" con la misma
  interacción. `denyInteraction` no cambia: un `error` corta cualquier prompt.
- `prompt=create` junto con `prompt=none` es inválido: la librería ya devuelve `error=invalid_request` sin interacción
  (verificado). Queda fijado por test.
- `interactions.url`: `/registro/<uid>` si el prompt de la interacción es `create`; si no, `/login/<uid>` (como hoy). La
  cookie `_interaction` sigue con path `/v1/portal`; Caddy ya manda `/registro/*` al Portal (es el `handle` por defecto).
- **Discovery:** la librería **no** publica `prompt_values_supported` sola (verificado: sale `undefined`). Se agrega
  `discovery: { prompt_values_supported: ['none', 'login', 'create'] }` en la config del provider
  (`lib/actions/discovery.js:163` mezcla `configuration.discovery`).

### D5b. La interacción pasa de 10 a 30 minutos

`ttl.Interaction: 600` (`src/oidc/index.ts:203`) pasa a **1800**. `interactionResult` conserva el `exp` original
(`lib/provider.js:233`), así que todo el registro tiene que entrar en la vida de **una** interacción: escribir el email,
esperar el mail, tipear el código, el nombre y una contraseña de 15 caracteres. Con 10 minutos, una persona que tarda en
encontrar el mail pierde todo y ve "Ingreso no válido". Los 10 minutos del código y los 15 de la ventana de `/complete`
(AUT-15) quedan **dentro** de los 30. El login no se ve afectado: la interacción vive más, pero sigue siendo de un solo uso.

### D6. `GET /v1/portal/interactions/:interactionId` suma dos campos

```jsonc
// 200 — hoy: { "data": { "interactionId", "clientName", "mode": "login" } }
{ "data": { "interactionId": "…", "clientName": "Brújula", "mode": "signup", "signupAllowed": true } }
```
- `mode`: `"signup"` si la interacción vino con `create`; si no, `"login"`.
- `signupAllowed`: `applications.self_signup` de la app del client **y** app y tenant `active`. Nunca depende del usuario.
- `getInteraction` de la fachada OIDC devuelve también `prompt` (`'login' | 'create'`); `findApplicationName` pasa a
  `findApplicationSignupInfo` (o se suma una función) que devuelve `{ name, selfSignup }` en **una** query.
- **Compatibilidad:** el Portal de AUP-3 ignora campos de más (verificalo en `nexo-auth-portal/src/login/api.ts`: solo lee
  `clientName`). No hace falta tocar el Portal acá.

### D7. Seed

`SEED_APP_SELF_SIGNUP` opcional (`true|false`, default `true`) en `seed-config.ts`; el seed hace
`UPDATE applications SET self_signup = $1` sobre la app del seed (también si ya existía: el seed reconcilia, como los
redirect URIs). Test en `seed.test.ts`.

---

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Unit en rojo:** `test/unit/config.test.ts` (las 3 variables: faltantes, URL `http:` rechazada, `MAIL_FROM` con `\n`
   rechazado, clave corta rechazada; el mensaje de error nunca contiene el valor), `test/unit/seed-config.test.ts`
   (`SEED_APP_SELF_SIGNUP`), `test/unit/smtp-mailer.test.ts` (arma el mensaje con `from` de config y no loguea nada; usá el
   transporte `jsonTransport`/`streamTransport` de nodemailer, sin red). Implementar hasta verde.
2. **Migración** + `test/db/signup-schema.test.ts`: cada CHECK y el índice único parcial rechazan con su SQLSTATE y nombre
   de constraint; insertar un segundo desafío vivo para la misma interacción falla y, con el primero `superseded_at`, pasa;
   `login_throttle` acepta los scopes nuevos y sigue rechazando `foo`; `audit_events` acepta las actions nuevas;
   `display_name` de 81 chars o `'   '` rechazado. Actualizar `schema.test.ts` (ojo: el "7" está escrito a mano en
   `schema.test.ts:165-166`) y `oidc-schema.test.ts` (los `down` cuentan una migración más), y sumar `signup_challenges` a
   los `TRUNCATE` de los `afterEach` que lo necesiten.
3. **OIDC + GET** en rojo, en `test/db/oidc-signup-prompt.test.ts` (reusá `oidc-harness.ts`): AC4 y AC5; después el código.
4. **Seed** (AC6).
5. **Mailpit:** `docker-compose.yml`, `.env.example`, `keys:dev`. Prueba manual: `pnpm db:up` y un script de una línea o un
   test manual que mande un mail con `createSmtpMailer` y se vea en `http://127.0.0.1:8025` (anotá en Progreso cómo lo
   probaste; no queda como test automático).
6. **Docs:** ADR AUTH-010 (dejarlo PROPUESTO; lo pasa a ACORDADO Juan), nota al final de AUTH-009 ("Decisión 2 reemplazada
   en parte por AUTH-010, 2026-12-03": **no** se borra ni se reescribe el texto viejo), `data-model-mvp.md` (tabla nueva,
   columnas nuevas, scopes y actions), `mvp-contracts.md` (GET con `mode` y `signupAllowed`; `prompt=create`),
   `architecture-mvp.md` (módulo `mail`), `.env.example`, `docs/CHANGELOG.md` y `CLAUDE.md` ("Estado del repo": Mailpit,
   `MAIL_*`, `SIGNUP_CODE_KEY`).

## 🧪 Criterios de aceptación

Cada test lleva el ID en el nombre (`AUT-14-AC2: …`). Cada uno tiene que poder fallar: en Progreso anotá la mutación que lo rompió.

| ID | Criterio (Dado / Cuando / Entonces) | Mutación que lo tiene que romper |
|----|--------------------------------------|----------------------------------|
| AC1 | Dado un entorno sin `MAIL_SMTP_URL`, `MAIL_FROM` o `SIGNUP_CODE_KEY` (o inválidos), cuando arranca, entonces `loadConfig` falla nombrando el campo y sin el valor. | Aceptar `http://`, o un `MAIL_FROM` con `\n`. |
| AC2 | Dada la migración, cuando se viola cada regla de D1, entonces la base la rechaza con el constraint esperado; el down vuelve atrás limpio en una base sin filas nuevas. | Sacar el índice único parcial (dos desafíos vivos pasan). |
| AC3 | Dado el fake mailer, cuando `buildApp` arranca, entonces no se abre ninguna conexión SMTP (los tests corren sin Mailpit). El adaptador SMTP arma `from` de config y el `to`/`subject`/`text` recibidos. | Importar nodemailer fuera de `src/mail/smtp-mailer.ts` (agregá una regla de lint o un test que lo detecte). |
| AC4 | Dado `GET /oidc/auth?…&prompt=create` de un client válido, cuando no hay sesión, entonces redirige a `/registro/<uid>` y el GET de la interacción da `mode:"signup"`; sin `prompt`, `/login/<uid>` y `mode:"login"`; `prompt=create none` da `error=invalid_request` sin interacción. Discovery publica `prompt_values_supported` = `["none","login","create"]`. | Agregar el prompt en otra posición que no sea antes de `login`, o sacar `discovery` de la config. |
| AC5 | Dada una interacción `create` resuelta con `finishLogin` (en el test, llamando la fachada directo con el user del seed), cuando el navegador sigue la `continuation`, entonces llega al `redirect_uri` con `code` y **no** vuelve a `/registro`. **Lo mismo** si la interacción `create` se resuelve con `POST /v1/portal/sessions` (contraseña del seed). `signupAllowed` es `true` para Brújula del seed y `false` si `self_signup = false` o la app o el tenant están `suspended`. Una interacción creada hace 1700 s sigue viva (`ttl.Interaction` 1800). | Sacar `create: {}` del result de `finishLogin` (loop: vuelve a `/registro`). |
| AC6 | Dado el seed, cuando corre dos veces con `SEED_APP_SELF_SIGNUP=true` y después `false`, entonces la app queda con el último valor. | Insertar `self_signup` solo al crear la app. |
| AC7 | Toda la suite de AUT-1 a AUT-8 sigue verde. | (regresión) |

```sh
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" db:up
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" db:migrate
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" test:unit                        # AC1, AC3
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" exec vitest run --project db test/db/signup-schema.test.ts test/db/oidc-signup-prompt.test.ts test/db/seed.test.ts
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" test                             # todo (AC7)
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" typecheck
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" lint
```
⚠️ **El `.env` de Juan:** las tres variables nuevas son obligatorias, así que sin ellas `pnpm dev` no arranca. El agente
**no** toca `.env` (AGENTS.md): en su resumen final le dice a Juan que copie `MAIL_SMTP_URL` y `MAIL_FROM` de
`.env.example` y que corra `pnpm keys:dev` para sacar `SIGNUP_CODE_KEY`.

**Manual (Juan, ~2 min):** `pnpm db:up`, abrir `http://127.0.0.1:8025` y ver la bandeja vacía de Mailpit; después, con el
stack arriba, abrir `https://auth.localhost/oidc/auth?client_id=brujula-dev&prompt=create&…` (la URL completa la deja el
implementador en Progreso) y ver que cae en `/registro/<uid>` (el Portal todavía no tiene esa página: da su 404, y está bien).

## 📎 Obligaciones para otras tarjetas

- **AUT-15:** usa `signup_challenges`, los scopes `signup_*`, las actions `auth.signup.*`, el `Mailer` y `SIGNUP_CODE_KEY`.
  No crea migraciones salvo que encuentre un hueco (y entonces lo anota como desvío).
- **AUP-12:** página nueva `src/pages/registro/[uid].astro`; el GET ahora trae `mode` y `signupAllowed`; el link "Creá una"
  del login se muestra solo si `signupAllowed`.
- **BRU-46:** el BFF de Brújula agrega `prompt=create` al armar `/oidc/auth` cuando la persona toca "Crear cuenta".
- **S2 (limpieza):** sumar `signup_challenges WHERE expires_at < now() - interval '1 day'` al job, con índice de `expires_at`.

## ❓ Decisiones para Juan

Ninguna abierta. Al aprobar AUT-14, Juan pasa AUTH-010 a ACORDADO.

## 📈 Progreso

- 2026-12-03: issue armado por el orquestador (Opus).
- 2026-12-03: crítica de Fable con CHANGES REQUIRED. Aplicado: el loop de `prompt=create` (D5, con `create: {}` en
  `finishLogin`), `prompt_values_supported` explícito, interacción de 30 min (D5b), `to` como objeto y `MAIL_FROM` sin
  caracteres de control, `AppDeps.mailer`, `test/helpers/`, tipos `ThrottleScope` y `AuditAction`, scope
  `signup_verify_email` y aviso del `.env`.
- 2026-12-03: se verificó la implementación en `feat/S0-cimientos`. Se corrigió el tipado de las aserciones
  de OIDC y se agregó una prueba de arranque con el mailer inyectado y el puerto SMTP cerrado.
- Mutaciones temporales verificadas y revertidas:
  - **AC1:** permitir `http:` en `MAIL_SMTP_URL` hizo fallar el test de configuración.
  - **AC2:** convertir el índice parcial en no único hizo que la base aceptara dos desafíos vivos.
  - **AC3:** pasar `to` como string cambió el destinatario interpretado por Nodemailer. Ignorar `AppDeps.mailer`
    hizo fallar la prueba del fake. Importar `nodemailer` desde `src/app.ts` dio error en lint.
  - **AC4:** quitar `discovery.prompt_values_supported` hizo fallar la prueba de discovery.
  - **AC5:** omitir `create: {}` en `finishLogin` hizo que la continuación no llegara al callback con un código.
  - **AC6:** quitar el `UPDATE` de `self_signup` en el seed dejó el valor en `true` después de correr con `false`.
  - **AC7:** `pnpm test` pasó con 194 tests en 30 archivos, incluidos los tests de AUT-1 a AUT-8, con
    `TEST_DATABASE_URL` de `.env.example`. También pasaron `pnpm test:unit` (81 tests), `pnpm typecheck` y `pnpm lint`.
- SMTP local: `docker compose up -d --wait` dejó PostgreSQL y Mailpit saludables. Se envió un correo ficticio con
  `createSmtpMailer` por el puerto 1025 y se encontró su asunto en la API de la bandeja (`/api/v1/messages`).
  El tag [`axllent/mailpit:v1.34.0`](https://hub.docker.com/layers/axllent/mailpit/v1.34.0/images/sha256-f73f9f655ef3860b5a18a625010cb611ceae4788690d8ea12347e746a40c4061)
  está publicado en Docker Hub. `node src/cli/dev-keys.ts` generó `SIGNUP_CODE_KEY` con el formato esperado.
- HTTPS local verificado a través de Caddy con una instancia temporal de Auth y un seed de prueba en una base
  efímera. `/oidc/auth` respondió 303 a `/registro/<uid>` y el GET de la interacción respondió 200 con
  `mode: "signup"` y `signupAllowed: true`. Para repetir la redirección con el seed de `.env.example`, abrir
  la siguiente URL. El callback configurado debe coincidir con el del seed.

  ```text
  https://auth.localhost/oidc/auth?client_id=brujula-dev&response_type=code&scope=openid%20email&redirect_uri=http%3A%2F%2Flocalhost%3A5173%2Fapi%2Fv1%2Fauth%2Fnexo%2Fcallback&state=aut14-smoke&nonce=aut14-smoke&prompt=create&code_challenge_method=S256&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM
  ```

### Desvíos respecto del issue

- El Portal local ya lee `mode` y `signupAllowed` en `src/login/api.ts`. También tolera respuestas anteriores
  con los defaults `login` y `false`. Se verificó el consumidor sin tocar ese repositorio.
- La migración `signup` y su reversión se ejecutaron en bases efímeras de PostgreSQL de la suite DB. La prueba
  por Caddy también usó una base efímera.
