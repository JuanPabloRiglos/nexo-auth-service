# AUT-1 · Levantar el servicio de Auth (vacío, pero andando)

Sprint S0 · Cimientos · Rama `feat/S0-cimientos` · Implementa: back-bd · Borrador previo: BASE-01 en `planificacion/auth-sprints-tarjetas.md` (su nombre de rama quedó viejo).
Trazabilidad: AUTH-009 §1 · NFR-03, NFR-04 (`docs/testing.md`) · `docs/architecture-mvp.md` "Configuración y operación".

## Objetivo

Que `nexo-auth-service` deje de ser un repo de documentos y pase a ser un servicio que arranca: Node 24 + TypeScript + Fastify + PostgreSQL,
con `/livez` y `/readyz`, config validada desde el entorno, tests contra PostgreSQL real, typecheck, migraciones listas
para la primera tabla, lint y el `CLAUDE.md` del repo. Sin una sola regla de negocio.

## Alcance

- `package.json` (ESM, `engines.node >=24 <25`, `packageManager: pnpm@12.11.2`), `.node-version` (24.22.2), `pnpm-lock.yaml`, `.gitattributes` (`pnpm-lock.yaml text eol=lf`).
- `src/server.ts`, `src/app.ts` (`buildApp(config, deps)`), `src/shared/config.ts`, `src/shared/db.ts`, `src/shared/request-id.ts`, `src/observability/{logger,health,shutdown}.ts`.
- Migraciones: runner, `migrations/` vacía (`.gitkeep`) y scripts `db:migrate*`. Sin tablas de dominio.
- `docker-compose.yml`, `.env.example`, tests (Vitest), `tsconfig.json`, `CLAUDE.md`, `docs/CHANGELOG.md`, sección "Cómo levantarlo" del README.
- Lint con oxlint + `oxlint-tsgolint` (D3 cerrada): `.oxlintrc.json` con `typescript/no-floating-promises` en `error`, `ignorePatterns: ["spikes/**"]`; script `lint` = `oxlint --type-aware`.

## Fuera de alcance

- OIDC, usuarios, tenants, endpoints `/v1` y tablas de `docs/data-model-mvp.md` (arrancan en HU-01).
- Rate limit, CORS, cookies, CSRF y envelope completo de FR-13 (solo lo mínimo de los health checks).
- CI remoto, Dockerfile del servicio, deploy.
- `spikes/`, que otro agente trabaja en paralelo con su propio `package.json`. No entra al workspace (`pnpm-workspace.yaml` sin `packages:`), ni a `tsconfig`, ni al lint, ni a Vitest. No se toca.
- **Pipeline del kit (`.claude/pipeline.json`, `.claude/settings.json`, `.git/hooks/pre-commit`): se arma después del MVP** (decisión de Juan). No se crean ni se dejan preparados en AUT-1. El `CLAUDE.md` del repo sí va.
- Commits: los agentes no commitean. Dejan el árbol en `feat/S0-cimientos` y avisan; commitea Juan.

## Decisiones técnicas (cerradas con Juan el 2026-11-27)

| Tema | Propuesta | Por qué (y descartadas) |
|---|---|---|
| Ejecución TS | Type stripping nativo de Node 24, imports con `.ts`, `typescript ^7.0.2`, `tsc --noEmit` | Igual que Realtime: sin build ni `tsx`. |
| HTTP | `fastify` exacta (5.12.8 o la que fije Realtime) | Pinning exacto del runtime, como Realtime. |
| Driver PG | `pg` 8.23.1 exacta + `@types/pg`, un `Pool` único | Es el estándar de hecho, con `statement_timeout`, `query_timeout` y `connectionTimeoutMillis`. Además es el peer del runner. `postgres` (porsager) queda descartado. Sin ORM: el modelo exige SQL explícito y locks ordenados. |
| Migraciones | `node-pg-migrate` 9.0.0 exacta, archivos `.sql` (`-- Up Migration` / `-- Down Migration`) | Reusa `pg`, deja SQL revisable en PR y down explícito. Trae como transitivas `glob`, `jiti` y `yargs`. Descartadas: dbmate (binario Go aparte), Prisma/Drizzle (el ORM pasa a ser la fuente del schema), runner casero. |
| Validación de env | `typebox` 1.4.7 + `ajv` 8.20.0 exactas | Misma solución que RT-ADR-005; zod sería una segunda forma de validar dentro de NEXO. |
| Tests | Vitest con projects `unit`, `integration` (sin DB) y `db`; `pnpm test` corre los tres (D2) | Mismo runner que Realtime (RT-ADR-003). El `globalSetup` de DB aplica solo al project `db`. |
| Lint | `oxlint` + `oxlint-tsgolint` 7.0.x, `--type-aware` (D3) | Corre sobre typescript-go: compatible con TS 7, a diferencia de typescript-eslint (`typescript <6.1.0`). Cubre `no-floating-promises`. |
| Postgres local | `docker compose`, `postgres:18-alpine`, puerto `127.0.0.1:5433:5432`, volumen nombrado en **`/var/lib/postgresql`** (verificado con `docker image inspect postgres:18-alpine`: `Volumes` = `/var/lib/postgresql`, `PGDATA=/var/lib/postgresql/18/docker`, PG 18.7; montar `/data` no persiste), healthcheck `pg_isready` | Docker 27.4 y Compose 2.31 instalados y con el daemon corriendo. `psql` no está en el host: se usa `docker compose exec db psql`. 5433 evita chocar con un Postgres local. |

Sin dotenv (`node --env-file`), sin pino-pretty, sin testcontainers.

### Config (env)

| Variable | Oblig. | Default | Regla |
|---|---|---|---|
| `NODE_ENV` | sí | — | `development` \| `test` \| `production` |
| `DATABASE_URL` | sí | — | URL con esquema `postgres:` o `postgresql:`. Nunca se loguea. Si es inválida, el error dice `/DATABASE_URL: must be a postgres URL` y **no** propaga el error de `new URL()`, que trae `err.input` con el valor. |
| `HOST` / `PORT` | no | `127.0.0.1` / `3100` | 3100 para no chocar con Realtime (3000). |
| `LOG_LEVEL` | no | `info` | enum de pino |
| `DB_POOL_MAX` | no | `10` | entero 1..50 |
| `DB_STATEMENT_TIMEOUT_MS` | no | `2000` | architecture-mvp §Configuración |
| `TEST_DATABASE_URL` | solo tests | — | la lee el `globalSetup` del project `db` |

`loadConfig(env)` es pura: devuelve `{ ok, config } | { ok: false, errors: {path, reason}[] }` sin valores, y la config sale `Object.freeze`.
`server.ts` imprime los errores a stderr y termina con `exitCode = 1` sin escuchar.
`.env.example` lleva `DATABASE_URL=postgres://nexo_auth:nexo_auth_local@127.0.0.1:5433/nexo_auth` y `TEST_DATABASE_URL` (misma credencial, base `nexo_auth_test`), con un comentario explícito:
"credencial local de compose, no secreta". El loader **rechaza esa credencial si `NODE_ENV=production`**, igual que la denylist de Realtime (`config.ts:237`).

### App, logs y health

- `Fastify({ genReqId: generateRequestId, requestIdHeader: false, bodyLimit: 32768, logController: new RedactingLogController(), logger })`.
  El request ID es `req_` + 32 hex (`randomUUID` sin guiones), nunca el que manda el cliente, y vuelve en `X-Request-Id`. Copiado de Realtime `src/shared/request-id.ts` y `src/app.ts:84-86`.
- Logger: se copia el patrón de Realtime `src/observability/logger.ts:40-82`. El serializer `req` no lleva headers y usa la URL sin query (`stripQuery`):
  en Auth la query trae `code`, `state` y tokens de invitación o recovery. `RedactingLogController` reescribe la línea del 404 sin query. `base: { service: 'nexo-auth-service' }`.
  `redact` con las rutas exactas `req.headers.authorization`, `req.headers.cookie`, `headers.authorization`, `headers.cookie`, `*.headers.authorization`, `*.headers.cookie`,
  `password`, `*.password`, `token`, `*.token`, `code`, `*.code`, `secret`, `*.secret`, `connectionString`, `*.connectionString`.
- `GET /livez` → `200 {"data":{"status":"ok"}}` y no toca la DB.
- `GET /readyz` → `SELECT 1` con `query_timeout` del cliente de 1000 ms y `connectionTimeoutMillis` de 1000. Devuelve 200 igual que livez, o 503
  `{"error":{"type":"internal_error","code":"SERVICE_UNAVAILABLE","message":"El servicio no está listo para recibir tráfico.","requestId":"req_…"}}` (engineering-baseline:29).
  También da 503 cuando el lifecycle no está en `ready`, incluido `shutting_down` (Realtime `health.ts:38`). El body nunca trae host, usuario ni el error de `pg`, que va al log en `warn` ya redactado.
- `onClose` → `pool.end()`. SIGTERM/SIGINT usan un apagado idempotente, como Realtime.

## Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Tooling:** `package.json`, `tsconfig.json` (el de Realtime con `include: ["src","test","vitest.config.ts"]`, sin `spikes`), `vitest.config.ts` con los 3 projects, `.oxlintrc.json`, `.gitattributes`.
2. **Config:** `test/unit/config.test.ts`. Casos: falta `DATABASE_URL` → path `/DATABASE_URL`; `PORT=abc` → error; `DATABASE_URL=mysql://…` → error; URL malformada con el marcador `S3CRET-MARK`
   → el texto de `JSON.stringify(errors)` no contiene `S3CRET-MARK`; credencial de `.env.example` con `NODE_ENV=production` → error; env completo → config congelada con defaults.
3. **Arranque fallido** (`integration`): `spawn` de `node src/server.ts` con la URL malformada `S3CRET-MARK` → exit 1, stderr nombra `DATABASE_URL` y no contiene el marcador.
4. **Health sin DB** (`integration`, no depende de ningún globalSetup): `app.inject` con `DATABASE_URL=postgres://u:S3CRET-MARK@127.0.0.1:1/x` → livez 200 y readyz 503 con el body exacto de arriba
   y `X-Request-Id` que matchea `/^req_[0-9a-f]{32}$/`. Los logs capturados no contienen `S3CRET-MARK`. Después de `app.close()` empezado, readyz da 503.
5. **readyz con DB** (`db`): el `globalSetup` hace `process.loadEnvFile('.env')` si el archivo existe y exige `TEST_DATABASE_URL`. Si falta, falla con un mensaje que dice cómo levantarla (no `skip`). Con DB → 200.
6. **Migraciones** (`db`): crea una base efímera `auth_test_<random>`, corre el runner con una fixture de `test/fixtures/migrations/`, verifica la tabla, corre down, verifica que no está y borra la base.
7. **Logs** (`integration`, como Realtime `test/integration/http/logger.test.ts`): `captureLogs()` como stream. Un handler de prueba loguea `{ req: { headers: { authorization: 'Bearer S3CRET-A' } }, password: 'S3CRET-B', token: 'TCK-C', nested: { code: 'COD-D' } }`.
   `expectNoSentinel` busca en el texto crudo de todas las líneas, y la línea existe con `[Redacted]`. Un `GET /x?code=COD-E&state=ST-F` (404) loguea `reqId`, y ni `COD-E` ni `ST-F` aparecen.
8. **Scripts:** `db:up` (`docker compose up -d --wait`), `db:down`, `dev` (`node --env-file=.env --watch src/server.ts`), `start`, `test`, `test:unit`, `typecheck`, `lint` y los de migración, con la ruta exacta:
   `db:migrate` = `node --env-file=.env node_modules/node-pg-migrate/bin/node-pg-migrate.js up --migrations-dir migrations --migration-file-language sql` (`down` y `create` iguales, cambiando el comando).
   El runner no lee `.env` por sí solo (necesitaría dotenv): por eso va `--env-file`.
9. **Docs:** `CLAUDE.md` (adaptado del de Realtime: stack, comandos, `pnpm --dir` / `git -C`, ADRs `AUTH-NNN`, `spikes/` fuera del esqueleto, Docker prendido para `pnpm test`; sin la sección de pipeline, con la nota "el pipeline se arma después del MVP"), `docs/CHANGELOG.md` y el README.

### Pipeline: se arma después del MVP

Decisión de Juan: hasta tener un MVP armado no se instalan `.claude/pipeline.json`, `.claude/settings.json` ni el pre-commit que rechaza `main`.
Referencia para cuando toque: los de `nexo-realtime-service` (mismo esquema; el gate lee `typecheck` y `test`). Mientras tanto, la protección de `main` es manual: los agentes no commitean.

## Verificación (desde `nexo-auth-service`)

```sh
pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint   # 0 errores; spikes/ no aparece
pnpm test:unit                                     # sin Docker
pnpm db:up && { [ -f .env ] || cp .env.example .env; } && pnpm db:migrate   # migrations/ vacía: corre sin error
pnpm test                                          # unit + integration + db, todo verde
env -u TEST_DATABASE_URL pnpm test                 # shell sin la variable exportada: verde igual (la toma de .env)
mv .env .env.bak; pnpm test; mv .env.bak .env      # sin .env: falla el project db con mensaje claro; el resto pasa
pnpm dev                                           # en otra terminal:
curl -i http://127.0.0.1:3100/livez                # 200 + X-Request-Id req_…
curl -i http://127.0.0.1:3100/readyz               # 200
pnpm db:down; curl -i http://127.0.0.1:3100/readyz # 503 internal_error; livez sigue 200
NODE_ENV=development DATABASE_URL= node src/server.ts; echo $?   # nombra DATABASE_URL, exit 1
```

Al terminar: `git -C . status` muestra los cambios sin commitear en `feat/S0-cimientos`; el implementador avisa y commitea Juan.
Cada test tiene que poder fallar: si readyz devuelve 200 fijo, el paso 4 rompe; si la config acepta un env vacío, rompe el paso 2.

## Decisiones (todas cerradas por Juan, 2026-11-27)

- **D1 · Arranca sin DB → A (cerrada).** El proceso arranca y `readyz` da 503 hasta que la DB responda; la config inválida igual frena el arranque.
  Liveness y readiness son contratos distintos. En este PR se corrige la frase de `architecture-mvp.md` ("si un recurso requerido no está disponible, el proceso falla al arrancar") para que diga que eso aplica a la config, y que la DB se refleja en readiness.
- **D2 · `pnpm test` exige Postgres → A (cerrada).** `pnpm test` corre `unit`, `integration` y `db`. Hay que tener Docker prendido para terminar la tarea, porque `testing.md` exige PostgreSQL real.
  El `globalSetup` carga `.env` si existe, para no depender de que la shell tenga `TEST_DATABASE_URL` exportada.
- **D3 · Lint → C, oxlint + `oxlint-tsgolint` (cerrada).** Mantiene TS 7 como Realtime y cubre promesas sin `await`. Descartadas: TS 6 + typescript-eslint (diverge de Realtime), Biome 2 (`noFloatingPromises` todavía en nursery y parcial) y no tener lint.
- **D4 · Postgres local → 18 (cerrada).** `postgres:18-alpine` con el volumen en `/var/lib/postgresql` (verificado en la imagen).
- **D5 · AUTH-009 sigue PROPUESTO mientras corre el spike OIDC → se acepta el riesgo (cerrada).** El esqueleto solo asume Node + TS + Fastify + PostgreSQL. Si la biblioteca OIDC no se integra con Fastify, cambia `app.ts`; rehacer un esqueleto vacío cuesta poco.

## Desvíos al implementar

- **Puerto 5437 en vez de 5433.** En la máquina de Juan el 5433 lo ocupa `wslrelay.exe` (un Postgres de WSL) y el compose no levantaba. Compose, `.env.example`, tests, README y `CLAUDE.md` usan `127.0.0.1:5437`.
- **La exigencia de `TEST_DATABASE_URL` vive en `test/db/helpers.ts` (`testDatabaseUrl()`), no en el `globalSetup`.** Un `throw` en el `globalSetup` aborta toda la corrida de Vitest y el issue pide que sin DB solo falle el project `db`. El `globalSetup` solo carga el archivo de entorno local si existe.
- **`pnpm-workspace.yaml` con `minimumReleaseAgeExclude`.** Lo generó pnpm 12 porque `oxlint-tsgolint@7.0.2009` y sus binarios son más recientes que el `minimumReleaseAge`. Se mantiene (comentado en el archivo) hasta que esas versiones lo cumplan.
- **Logs de errores:** los errores de `pg` y de `listen` se loguean con un subconjunto (`describeDbError`, `describeError`, clave `errorCode`), porque loguear el error crudo arrastra el cliente de `pg` y la redacción de `code` ocultaba el código.
- **Config:** `PORT` exige 1..65535 y `DB_STATEMENT_TIMEOUT_MS` >= 1; `NODE_ENV` y `LOG_LEVEL` usan enum (un error por path).
