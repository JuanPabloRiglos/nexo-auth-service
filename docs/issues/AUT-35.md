# AUT-35 · CI/CD en GitHub Actions

<!-- Issue de la tanda "Auth listo para producción". No es una spec del pipeline. Fecha: 2026-12-14. Rama:
feat/AUT-35-ci, sacada de `dev`. Lo pidió Juan: sección 9 de GUIA-DE-DESPLIEGUE.md ("CI/CD automático desde `main`"). -->

**Lo implementa:** ops. **Trazabilidad:** AUT-30 D11 (el gate local `pnpm verify` "en lugar de CI"), AUT-31 (drill),
AUT-33 (`prod:check`), GUIA-DE-DESPLIEGUE.md 9.3. Sin migraciones ni dependencias nuevas.

## 🎯 Objetivo

Que cada PR y cada push a `main`/`dev` corra el mismo gate que hoy corre Juan a mano (`pnpm verify`) en un runner de GitHub, y que
un push a `main` con el gate en verde pueda desplegar al VPS por SSH, con el deploy **apagado por defecto** hasta que exista el VPS.

**Qué había:** el repo ya tiene remoto (`origin`, GitHub). No había `.github/`. El deploy.md listaba "CI en GitHub" como deuda.

## 🧭 Decisiones

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Un solo workflow** `.github/workflows/ci-cd.yml` (`test` y `deploy`), `on: pull_request` y `push` a `main` y `dev`. `permissions: contents: read`. `concurrency` del workflow por ref (`ci-cd-${{ github.ref }}`), cancelando solo en `pull_request`; el job `deploy` tiene su propio grupo `deploy-${{ github.repository }}` con `cancel-in-progress: false`. | GitHub admite 1 corrida en curso + 1 pendiente por grupo y cancela la pendiente cuando entra otra: con un grupo por repo se perdería el test/deploy de un push a `main`. Por ref, en `main` y `dev` nunca se corta la corrida en curso (si se acumulan varias queda solo la más nueva pendiente); un deploy en curso nunca se corta ni se pisa con otro. **Corrección (seguimiento, ver abajo): el grupo por ref era incorrecto; hoy es `ci-cd-${{ github.event_name }}-${{ github.event.pull_request.number || github.ref }}`, porque el run de un PR ya mergeado recibe `refs/heads/main` y cancelaba el push a main.** |
| D2 | **`test` corre `pnpm verify` entero**, sin separar pasos. | El supuesto de la guía ("¿corre `verify` en un runner?") se verificó pieza por pieza, ver tabla abajo: todo corre en `ubuntu-24.04`. Una sola fuente del gate (el mismo comando local y en CI) evita que se desfasen. |
| D3 | **Postgres como `services:`** `postgres:18.4-alpine` (la misma versión que prod), con `--health-cmd pg_isready` y publicado en **5437**. Usuario `nexo_auth` (superusuario: los tests crean y borran bases y roles). Valores descartables, no secretos, escritos en el workflow. | `verify` chequea el puerto 5437 fijo y el drill ubica el contenedor con `docker ps --filter publish=<puerto de TEST_DATABASE_URL>`: publicando 5437:5432 coincide sin tocar código. |
| D4 | **Actions fijadas a la versión mayor** (`checkout@v4`, `pnpm/action-setup@v4`, `setup-node@v4`). pnpm sale de `packageManager`; Node de `.node-version`; caché de pnpm. | Mínimo pedido. Fijar por SHA queda como endurecimiento posterior (ver Fuera de alcance). |
| D5 | **`deploy`**: `needs: test` y `if: push && refs/heads/main && vars.VPS_DEPLOY == 'true'`. `timeout-minutes` 30 en `test` y 10 en `deploy`. `ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes` (nunca pregunta ni cuelga, exige la huella cargada). Escribe `VPS_SSH_KEY` y `VPS_KNOWN_HOSTS` en `~/.ssh` y ejecuta `ssh deploy@$VPS_HOST "<repo> <sha>"`. **Todos los secrets entran por `env:`, ninguno se interpola en `run:`.** | Con `VPS_DEPLOY` sin definir el job se omite (queda "skipped", no rojo). Un secret interpolado en `run:` se pega en el script antes de ejecutarlo (inyección y logs); por `env` llega como variable. El servidor limita lo que la llave puede hacer con el comando forzado (guía 9.4). |
| D6 | **`test/unit/ci-workflow.test.ts`**: chequeo por texto (el repo no tiene parser YAML y no se agrega uno) de disparadores, permisos, `cancel-in-progress`, Postgres/puerto/`pnpm verify`, condición del deploy, secrets solo por `env` y actions con versión mayor. | Mismo espíritu que `prod-compose.test.ts`: que una edición descuidada rompa un test. |
| D7 | **Arreglo en `ops/backup/pg.ts`** (`createDockerPgTools.run`): la promesa de `pipeline(child.stdout, run.stdout)` se observa al crearla (`piped.catch(() => undefined)`), conservando el `Promise.all` que propaga el error. | Era la falla intermitente de `pnpm test` (exit 1 con todos los tests en verde): si la escritura del stdout falla (EISDIR, ENOSPC) antes del `close` del hijo, el pipeline rechazaba sin observador y quedaba una unhandled rejection (la veía `backup-spawn.test.ts`, AUT-31 AC1). Sin este arreglo el gate de CI es intermitente. |

## 🔎 ¿Corre `pnpm verify` en un runner de GitHub?

| Paso de `verify` | Necesita | En `ubuntu-24.04` |
|---|---|---|
| typecheck, lint | Node + pnpm | sí |
| test (unit, integration, db) | Postgres en 127.0.0.1:5437 con superusuario, `TEST_DATABASE_URL` | sí, con el `services: postgres` (D3); la variable va en `env` del job |
| drill de backup y restore | el mismo Postgres **y** `docker exec` sobre su contenedor | sí: el runner trae Docker y el contenedor del service es visible para `docker ps` |
| prod:check | `docker compose config` | sí (Docker Compose v2 viene en el runner) |
| docker build, chequeos de la imagen | Docker | sí |
| gitleaks | `docker run` de una imagen fijada por digest | sí (baja de Docker Hub) |
| pnpm audit --prod | red | sí; **puede ponerse rojo por un advisory nuevo sin que cambie el código**: se arregla actualizando o con una decisión explícita, no desactivándolo en silencio |

Nada se separó. Lo único que no se pudo confirmar sin correrlo en GitHub: que el drill funcione con el contenedor de `services`
(ver Progreso).

## 🧪 Criterios de aceptación

| ID | Criterio | Evidencia |
|----|----------|-----------|
| AC1 | Dispara en `pull_request` y `push` a `main`/`dev`; `contents: read`; concurrency por ref (cancela solo en PR) y grupo propio del deploy sin cancelar. | `test/unit/ci-workflow.test.ts` |
| AC2 | `test` levanta Postgres 18.4-alpine en 5437 con healthcheck y corre `pnpm install --frozen-lockfile` y `pnpm verify`. | ídem; `pnpm verify` local |
| AC3 | `deploy` solo en push a `main`, con `VPS_DEPLOY == 'true'` y después de `test`. | ídem |
| AC4 | Los secrets (`VPS_HOST`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS`) solo entran por `env`; ningún valor en archivos. | ídem (mutación comprobada: interpolar un secret en `run:` rompe el test) |
| AC5 | Toda action con versión mayor. | ídem |
| AC6 | El workflow pasa `actionlint` (incluye shellcheck de los `run:`). | `rhysd/actionlint` por Docker: sin hallazgos |
| AC7 | Un fallo de escritura del stdout de `pg_dump` hace rechazar el backup sin dejar una unhandled rejection. | `test/unit/backup-pg-race.test.ts` (en rojo en 8766df7, verde con el fix en ae072ea) |

## 📈 Progreso

- Workflow, test y docs escritos. `actionlint` sin hallazgos (un SC2029 informativo del `ssh` se silencia con un comentario: la
  expansión del lado cliente es lo buscado). `ci-workflow.test.ts` 5/5; con un secret interpolado en `run:` el AC4 falla.
- Causa raíz de la falla única de `pnpm test` (exit 1 con 707/707 verdes): unhandled rejection por la promesa del pipeline de `pg.ts` observada tarde (D7). Test de regresión `test/unit/backup-pg-race.test.ts` (AUT-35-AC7), commiteado en rojo antes del fix. Los demás `pipeline()` de `ops/backup` ya se esperan o se observan al crearse.
- ~~`pnpm verify` local (Postgres de `pnpm db:up`): typecheck, lint, drill, prod:check, docker build, tres chequeos de imagen, gitleaks y audit en OK; el paso `test` salió FALLA en esa corrida, que coincidió con ediciones de archivos y otros tests míos en paralelo. Repetido solo: `pnpm test` 94 archivos, 707 tests en verde. Causa de la falla única no determinada (no se guardó la salida).~~ (reemplazada: la causa está en D7)
- Tras el ajuste de concurrency/timeouts/ssh: `ci-workflow.test.ts` 7/7 y `actionlint` sin hallazgos.

## 🔧 Seguimiento: CI estable (rama `fix/AUT-35-ci-estable`)

Dos problemas de la primera corrida del workflow en GitHub.

**Corrección a D1 (concurrency).** El grupo `ci-cd-${{ github.ref }}` era incorrecto: un run `pull_request` de un PR ya mergeado recibe `github.ref = refs/heads/main`, cae en el mismo grupo que el push a main y, como en PR `cancel-in-progress` es true, cancelaba el run de main (ya pasó en otro repo). El grupo pasa a `ci-cd-${{ github.event_name }}-${{ github.event.pull_request.number || github.ref }}` con el mismo `cancel-in-progress`: los PR se agrupan por evento y número (un push nuevo al PR cancela el viejo), los push por rama (main y dev nunca se cortan) y un PR nunca comparte grupo con un push. Test: `ci-workflow.test.ts` (AUT-35-AC1). D1 original queda arriba como historia.

**Test intermitente `AUT-16-AC3`** (`test/db/oidc-refresh.test.ts`; falló en los runs 49504309064 y 49503411352 con `expected [ {…} ] to have a length of +0 but got 1`, en la línea `expect(rest).toHaveLength(0)`).
- Causa raíz: aislamiento entre tests, no un bug de producción. El audit del reuse (`auth.refresh.reuse_detected`) se escribe en el handler `grant.error` (`src/oidc/index.ts`) de forma deliberadamente asíncrona y sin esperar (`void (async () => …)`: consulta de tenant + insert), o sea que puede insertarse DESPUÉS de que el request ya respondió. AC2 termina con un reuse (`refresh(r1)` por segunda vez) y no espera su audit; el `afterEach` hace `TRUNCATE audit_events`; si el insert de AC2 cae después del TRUNCATE, la fila (ip `127.0.0.1`, sin el `x-forwarded-for` de AC3) aparece en AC3, que ve dos filas de reuse. Depende del timing (en un runner de 2 CPU el insert tarda más que el resto del `afterEach`).
- Evidencia: inyectando temporalmente 400 ms de retraso en ese audit (cambio no commiteado), el test original de AC3 falla siempre, y con otra cara (`expected '127.0.0.1' to be '203.0.113.7'`: `audit` es la fila de AC2, que llegó primero); sin el retraso falla solo cuando ambas filas llegan antes del poll, que es lo que vio CI. Con el mismo retraso y el arreglo, 13/13 verdes.
- Arreglo (solo test, sin debilitar nada): el `afterEach` espera a que terminen todos los intentos de audit del test antes de limpiar. Cada reuse deja un log sincrónico `oidc.refresh_reuse` y termina en una fila o en un log `refresh reuse audit failed`; se espera a que filas + fallos igualen los intentos (hasta 10 s, y si no, falla el `afterEach` con un mensaje). No hay retry, skip ni timeout más largo para el test: las aserciones de AC3 no cambiaron.

## 🚫 Fuera de alcance

- Fijar las actions por SHA y Dependabot para actualizarlas (RECOMENDADO).
- Escaneo de la imagen con Trivy (sigue en la deuda de `deploy.md`).
- El script de deploy del lado del servidor y el `authorized_keys` con comando forzado (guía 9.4, "A CONSTRUIR").
- Crear el VPS, los secrets y la variable `VPS_DEPLOY` en GitHub: lo hace Juan, ver `docs/runbooks/deploy.md`.
- Que `main` exija el check en verde (branch protection): ajuste de GitHub de Juan.
