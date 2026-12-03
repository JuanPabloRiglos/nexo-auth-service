# AUT-5 · Datos de prueba: una empresa, Brújula y un usuario

<!-- Issue detallado de la tarjeta de Brújula AUT-5 (borrador previo: HU-01 en planificacion/auth-sprints-tarjetas.md; su rama
feat/HU-01-seed quedó vieja). No es una spec del pipeline (va después del MVP). Fecha: 2026-11-27. Rama: feat/S0-cimientos.
Revisión 2 tras CHANGES REQUIRED del crítico (I2-I6, R1-R5). -->

**Sprint:** S1 · **Lo implementa:** back-bd (tests primero; lee `database-architecture-standards.md` §5, "Seeds" y "Migraciones").
**Trazabilidad:** AUTH-009 §3 y §5 · FR-01, FR-04, FR-12, NFR-01, NFR-02, AC15 (AUTH-MVP-001) · `data-model-mvp.md` (tablas e invariantes 1-5, 8) ·
`mvp-contracts.md:71,82` (`clientSecret` se entrega exactamente una vez) · AUTH-SPIKE-001 §7 (mapeo de modelos) · AUT-1 (runner, `describeDbError`).
**Commits:** los agentes no commitean. Todo queda en el árbol de `feat/S0-cimientos` y se avisa; commitea Juan. **Lista para implementar:** D1 y DJ1
cerradas (ver al final). AUT-4 toca `package.json` en paralelo: implementar AUT-5 con AUT-4 cerrada.

## Objetivo

Un comando (`pnpm db:seed`) que deja en una base migrada lo mínimo para probar el login de S1 (AUT-6): un Tenant, la Application `brujula`
con su OAuth client confidencial y redirect exacto, y un User activo con email verificado, password Argon2id, Membership y ApplicationAccess.
Correrlo dos veces (o dos a la vez) no duplica nada. Es un fixture de desarrollo: **no es** el bootstrap one-shot del operador (AUTH-009 §5, S5).

## Alcance

**Adentro**
- Tres migraciones nuevas en `migrations/` (`pnpm db:migrate:create`, SQL con `-- Up`/`-- Down`), con PK/FK/UNIQUE/CHECK e índices desde el inicio:
  1. `identity`: `users` (`id`, `status`, `security_version`, timestamps, `disabled_at`); `user_emails` (`email_normalized text COLLATE "C"` UNIQUE,
     `verified_at`, `is_primary`, UNIQUE parcial `(user_id) WHERE is_primary`, índice `(user_id)`); `credentials` (`kind` CHECK `password`,
     `secret_hash`, UNIQUE parcial `(user_id) WHERE kind = 'password' AND disabled_at IS NULL`).
  2. `organization`: `tenants`; `memberships` (UNIQUE `tenant_id,user_id`, índice `(user_id)`); `applications` (UNIQUE `tenant_id,slug`);
     `application_accesses` con FK compuestas `(tenant_id, membership_id)` y `(tenant_id, application_id)` (invariante 3, FR-12), UNIQUE
     `membership_id,application_id` e índice `(tenant_id, application_id)`. `memberships` y `applications` llevan UNIQUE `(tenant_id, id)` para esas FK.
  3. `oauth-clients`: `oauth_clients` (`client_id` UNIQUE, `application_id` con índice, `client_type` CHECK, `status` (T4), `secret_hash`,
     CHECK confidential ⇒ hash NOT NULL) y `oauth_redirect_uris` (`oauth_client_id uuid REFERENCES oauth_clients(id)`, UNIQUE `oauth_client_id,redirect_uri`).
- Módulos reutilizables por AUT-6: `src/identity/password.ts`, `src/identity/email.ts`, `src/oauth/client-secret.ts`. El comando:
  `src/cli/seed-dev.ts`, que exporta `runSeed({ env, createPool, stdout, logger })` y un entrypoint que le pasa `process.env` solo desde `main`
  (R4: la función nunca lee el `process.env` global). Script `"db:seed": "node --env-file=.env src/cli/seed-dev.ts"`.
- Dependencia nueva: `@node-rs/argon2` **2.2.2** exacta (T1). Variables nuevas en `.env.example` (T5).

**Fuera de alcance (queda para después)**
- `sso_sessions` y la tabla JSONB `oidc_payloads` del adapter (AUT-6); `oauth_authorizations`, `authorization_codes`, `refresh_*` (el spike los resuelve
  en `oidc_payloads`; el schema relacional se decide en AUT-6/S2). Post-logout redirect URIs (S2, logout).
- `invitations`, `invitation_applications`, `request_idempotency` (S3); `password_recovery_tokens` (S4); `platform_role_grants`,
  `tenant_role_grants`, marca `bootstrap_consumed` y bootstrap del operador (S5); `audit_events` (llega con la primera mutación administrativa).
- El adapter de `oidc-provider`, el login y cualquier ruta HTTP. Tocar `ops/` (AUT-4), el spike o `data-model-mvp.md` (ver Pendiente).

## Decisiones técnicas (tomadas)

- **T1. Password: Argon2id `m=19456 KiB (19 MiB), t=2, p=1`, salida 32 B, salt aleatorio de la librería, formato PHC.** Son los parámetros de FR-04
  y el mínimo de OWASP. Librería `@node-rs/argon2` 2.2.2 (2026-10-06): binarios precompilados por `optionalDependencies`, **sin script de install**
  (pnpm 12 bloquea builds por default) y sin dependencias runtime. Se descarta `argon2` 0.45.2: corre `node-gyp-build` en install y trae 4 deps.
  `Algorithm` es un `const enum` ambiental (choca con `isolatedModules`/`erasableSyntaxOnly`): se pasan `memoryCost/timeCost/parallelism/outputLen`
  explícitos y el test fija el prefijo `$argon2id$v=19$m=19456,t=2,p=1$`, que falla si cambia el default de algoritmo.
- **T2. Email: `trim()` + `toLowerCase()` de la dirección completa, sin reglas por proveedor** (política global de `data-model-mvp.md`; FR-05 usa la
  misma función). Columna `COLLATE "C"` (comparación por bytes, sin depender del locale) y CHECK `email_normalized = lower(email_normalized)`:
  con `"C"`, `lower()` solo baja ASCII, así que el CHECK garantiza minúsculas ASCII; la baja Unicode la garantiza `normalizeEmail`.
- **T3. IDs `uuid DEFAULT uuidv7()`** (nativo en PostgreSQL 18). Claves para la idempotencia: `tenants.id` = `SEED_TENANT_ID` (uuid fijo del
  entorno, `ON CONFLICT (id)`; DJ1, sin columna nueva), `(tenant_id, applications.slug)`, `oauth_clients.client_id`, `user_emails.email_normalized`.
- **T4. Estados con CHECK `status IN ('active','suspended')`** en users, tenants, memberships, applications, accesses y `oauth_clients`
  (`data-model-mvp.md:15`, `mvp-contracts.md:71`), y `security_version int NOT NULL DEFAULT 0` en los cinco primeros (invariante 8, CAS).
- **T5. Valores del seed solo del env recibido**, validados con typebox+ajv como `loadConfig` (errores con path, nunca valor): `SEED_TENANT_ID` (uuid),
  `SEED_TENANT_NAME`, `SEED_APP_SLUG` (`brujula`), `SEED_APP_NAME`, `SEED_CLIENT_ID` (`^[A-Za-z0-9._~-]+$`), `SEED_CLIENT_REDIRECT_URIS` (coma;
  cada una absoluta, sin fragment ni `*`, `https` o `http` solo con host `localhost`/`127.0.0.1`), `SEED_USER_EMAIL`, `SEED_USER_PASSWORD`
  (15–128 code points, sin trim, FR-04). `.env.example` lleva nombres y ejemplos no secretos; `SEED_USER_PASSWORD` va vacía con un comentario.
  El callback de Brújula lo confirma BRU-25; mientras, el ejemplo apunta a `http://localhost:5173` (AUT-4 D3).
- **T6. Guardia: solo desarrollo y test, contra una base local.** Sale con código 1, sin crear el pool, si `NODE_ENV=production` o si el host de
  `DATABASE_URL` no es `localhost`, `127.0.0.1` o `::1`. Sin flag de override: así no se vuelve una puerta trasera del bootstrap one-shot (FR-01).
- **T7. Idempotencia:** una sola transacción con `pg_advisory_xact_lock(SEED_LOCK_KEY)` (constante exportada) y por entidad
  `INSERT … ON CONFLICT (<clave>) DO NOTHING` + `SELECT`. **Después de cada `SELECT` se valida que la fila existente sea la del seed**: la application
  es del tenant del seed, el client pertenece a esa application y el email pertenece al user del seed (o el user se crea con él). Si no coincide,
  `ROLLBACK` y error `seed conflict: <tabla>.<columna> belongs to another <entidad>`, sin valores. Si el User ya existe **no** se toca su Credential;
  Membership y ApplicationAccess se crean si faltan; las redirect URIs se **reconcilian** con el env. El hash Argon2id se calcula antes de abrir la
  transacción. Salida: resumen `created`/`existing` por entidad, sin valores.
- **T8. Secreto del client (`client-secret.ts`):** `generate()` = 32 bytes de `crypto.randomBytes` en base64url (43 caracteres); `hash(s)` = SHA-256
  sobre los **bytes UTF-8 del string base64url tal como viaja** (no se decodifica), guardado en `bytea` con CHECK `octet_length = 32`;
  `compare(s, hash)` acepta cualquier string (vacío, largo, no base64url) sin tirar: hashea y compara con `timingSafeEqual` entre dos digests de 32 B.
  Argon2 no aporta con 256 bits de entropía y costaría CPU en cada `/token`. Lo genera el seed, como hará `POST …/clients`.
- **T9. Entrega única:** solo al **crear** el client o con `--rotate-client-secret` se escribe `SEED_CLIENT_SECRET=<valor>` en `stdout`, **después del
  COMMIT** (si la transacción falla no se muestra un secreto que no quedó guardado), nunca por el logger. Password y secreto no van a logs ni a
  mensajes de error; los errores de `pg` se reportan con `describeDbError` (AC15, `CLAUDE.md`).
- **T10. Conexión con el adapter (AUT-6), según D1 = (a):** el client vive en `oauth_clients` + `oauth_redirect_uris`, no en la config estática
  `clients`. El `find(id)` del modelo `Client` lee esas tablas y devuelve `undefined` si el client, su Application o su Tenant no están `active`;
  arma `client_id`, `redirect_uris`, `grant_types: ['authorization_code']`, `response_types: ['code']`, `token_endpoint_auth_method:
  'client_secret_basic'` y en `client_secret` un placeholder aleatorio por proceso (nunca el hash). El resto de los modelos va a `oidc_payloads` (D2 del spike).

## Obligaciones para AUT-6 (derivadas de D1)

- El override de `provider.Client.prototype.compareClientSecret` consulta `secret_hash` **en la base en cada llamada** (la librería cachea instancias
  de `Client`: una rotación o suspensión no puede depender de esa caché) y usa `client-secret.compare`.
- `features.registration` y `features.registrationManagement` apagados (nadie crea clients con secreto en claro por HTTP).
- Prohibidos `client_secret_jwt` y los algoritmos `HS*`/cifrado simétrico (usan el secreto como clave), con test que lo demuestre.
- El camino adapter `Client` + override **no tiene evidencia ejecutada** (el spike usó `clients` estáticos): es lo primero que prueba AUT-6, con
  secreto correcto 200 y secreto incorrecto, placeholder y hash 401.

## Pasos (tests primero)

1. Tests unitarios en rojo (`test/unit/`): `password.test.ts`, `email.test.ts`, `client-secret.test.ts`, `seed-config.test.ts`.
2. `pnpm add @node-rs/argon2@2.2.2 --save-exact` y los tres módulos hasta poner los unitarios en verde.
3. Tests de DB en rojo (`test/db/schema.test.ts`, `test/db/seed.test.ts`): base efímera como `migrations.test.ts`, pero con el `runner` sobre el
   directorio real `migrations/`; `runSeed` recibe un env explícito y una prueba lo corre como proceso (`node src/cli/seed-dev.ts`).
4. Las tres migraciones (`identity`, `organization`, `oauth-clients`) hasta poner `schema.test.ts` en verde.
5. `seed-dev.ts` (config, guardia, transacción, validación de filas, salida) hasta poner `seed.test.ts` en verde. Script `db:seed`, `.env.example`.
6. Medir el tiempo de un hash en la máquina de desarrollo (FR-04 pide benchmark previo) y anotarlo en Progreso; el límite de concurrencia es de AUT-6.
7. `CHANGELOG.md` y `CLAUDE.md` ("Estado del repo": hay tablas y seed).

## Criterios de verificación

Cada test lleva el ID en el nombre (`AUT-5-AC3: …`). Todo rechazo de la base afirma **SQLSTATE y nombre de la constraint**.
- **AC1** `hashPassword` devuelve PHC con prefijo `$argon2id$v=19$m=19456,t=2,p=1$`; dos hashes del mismo valor difieren; `verifyPassword` da true
  con el correcto y false con otro. `client-secret`: `hash('abc')` = `ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad`
  (vector fijo); `compare` con `''`, 10 000 caracteres y `'%%'` devuelve false sin tirar. Config: cada `SEED_*` faltante o vacío falla nombrando el
  path sin el valor; password de 14 code points, redirect con `#`, `http://` a host no local, `SEED_CLIENT_ID` con espacio y `SEED_TENANT_ID` no uuid
  fallan. Guardia: con `NODE_ENV=production`, y aparte con `DATABASE_URL=postgres://u:p@db.example.com:5432/x` (que `loadConfig` acepta), sale con
  código 1, el motivo específico de cada caso y el `createPool` inyectado **no** se llamó.
- **AC2** Base vacía migrada: la primera corrida crea exactamente 1 tenant (con id = `SEED_TENANT_ID`), 1 application, 1 client, N redirect URIs,
  1 user con email verificado, 1 credential, 1 membership y 1 access. La segunda deja los conteos iguales y conserva ambos `secret_hash`. Lock,
  determinista: otra conexión toma `pg_advisory_lock(SEED_LOCK_KEY)`, se lanza `runSeed`, se espera en `pg_locks` una fila advisory con
  `granted = false` del pid del seed y se afirma que la promesa no terminó; al liberar el lock, el seed termina y los conteos son los de la primera corrida.
- **AC3** Ninguna columna de texto/bytea de las tablas nuevas contiene el password ni el secreto en claro; el stdout de la primera corrida contiene el
  secreto una vez, el de la segunda no; si la transacción falla (conflicto de AC5) no se imprime secreto. Los logs capturados no contienen password
  ni secreto. `--rotate-client-secret` cambia el hash y el secreto nuevo verifica contra él (el viejo no).
- **AC4** Constraints: email duplicado exacto en minúsculas → `23505` sobre el UNIQUE de `email_normalized`; email con mayúsculas → `23514` sobre el
  CHECK de minúsculas; access que combina membership y application **reales de dos tenants distintos** → `23503` sobre la FK compuesta; segunda
  credential password activa → `23505`; segundo email primario del mismo user → `23505`; client confidencial sin hash → `23514`; `status` fuera
  del CHECK (en users y en `oauth_clients`) → `23514`. `db:migrate:down` x3 deja la base sin las tablas.
- **AC5** Si el `SEED_CLIENT_ID` ya existe en otra application, o el `SEED_USER_EMAIL` pertenece a otro user, el seed sale con código 1, el mensaje
  nombra la tabla y no el valor, y ningún conteo cambia (rollback).

```sh
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" db:up
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" test        # unit + integration + db
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" typecheck
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" lint
# Manual: migrar, sembrar dos veces y contar
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" db:migrate
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" db:seed
pnpm --dir "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service" db:seed
docker compose -f "C:/Users/Juan Pablo/Desktop/dev/personal/NEXO/nexo-auth-service/docker-compose.yml" exec db psql -U nexo_auth -d nexo_auth \
  -c "select (select count(*) from tenants) t, (select count(*) from users) u, (select count(*) from oauth_clients) c, (select count(*) from application_accesses) a"
```

## Decisiones cerradas

- **D1 (Juan, 2026-11-27): (a).** SHA-256 en la base y override de `compareClientSecret` en el módulo `oidc` de AUT-6 (ver Obligaciones).
  Motivo: cumple "nunca guardar secret en claro" de `data-model-mvp.md` y pasar después a secreto cifrado es una migración aditiva. Descartadas:
  secreto cifrado en la base (suma una clave a operar) y `private_key_jwt` (más trabajo en BRU-25, fuera de `mvp-contracts.md`).
- **DJ1 (coordinación, 2026-11-27): (b).** Tenant identificado por `SEED_TENANT_ID` fijo en el entorno, sin `tenants.slug`: modelo y contrato intactos.

**Decisiones para Juan:** ninguna abierta.
**Pendiente (fuera de este archivo):** sumar `applications.slug` a los campos de `applications` en `data-model-mvp.md` (hoy solo aparece en su UNIQUE).

## Progreso

Implementada el 2026-11-27 en `feat/S0-cimientos` (sin commits: los hace la sesión principal). Pasos 1-7 hechos. Benchmark (paso 6): un hash
Argon2id m=19456, t=2, p=1 tarda ~30 ms en la máquina de desarrollo (promedio de 10, tras calentar). El límite de concurrencia es de AUT-6.

## Desvíos al implementar

- Las tres migraciones se escribieron antes que `schema.test.ts` y `seed.test.ts` (el orden del paso 3-4 se invirtió); los tests de DB no se vieron en rojo.
  Los unitarios sí arrancaron en rojo (módulos inexistentes).
- "Usuario del seed" (T7): el único identificador es el email, así que un email ya existente se considera del seed solo si ese user tiene membership
  en el tenant del seed; si no, conflicto `user_emails.email_normalized`.
- `runSeed` recibe además `argv` (para `--rotate-client-secret`) y devuelve el código de salida; el resumen sale por el logger (stderr) y el secreto por stdout.
- El seed sube `statement_timeout` a 30 s en su pool (el de 2 s de runtime cortaría la espera del advisory lock).
- Project `db` de Vitest: `testTimeout`/`hookTimeout` de 60 s (CREATE/DROP DATABASE en Docker/Windows es lento en frío).
- `CHANGELOG.md` es `docs/CHANGELOG.md`. Sin archivo de entorno local, `pnpm db:seed`/`db:migrate` no corren (usan `--env-file`): se verificó exportando variables.
- Vuelta de QA (2026-11-27): la guardia T6 también rechaza `DATABASE_URL` con `host` o `hostaddr` en el query (`pg` les da prioridad sobre el host de la URL; cubre sockets) y el host vacío; tests AUT-5-AC1 nuevos. Test de la FK compuesta de membership (`23503` sobre `application_accesses_membership_fkey`), comprobado con la mutación a FK simple (falla) y restaurada. El test del lock filtra por `objid = SEED_LOCK_KEY` y la base actual. Con el user existente el seed consulta la credential password activa: si falta informa `credential: missing (not created)` y no la crea (T7). Limpieza robusta: `createMigratedDb` borra la base si falla la migración y los `afterAll` toleran un `beforeAll` fallido.
