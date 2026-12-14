# AUT-33 · Compose de producción detrás del Caddy compartido y arreglo del staging

<!-- Issue de la tanda "Auth listo para producción". No es una spec del pipeline. Fecha: 2026-12-14. Rama:
feat/AUT-33-produccion, sacada de `dev` (con AUT-30, AUT-31, AUT-32 y el hardening ya mergeados). Lo pidió Juan como bloqueante
B3 de GUIA-DE-DESPLIEGUE.md (sección 12.1) más el pendiente "Staging de Auth: PII_HASH_KEY y cleanup con el grants.sql nuevo". -->

**Lo implementa:** ops. **Trazabilidad:** AUT-30 (D5, D8, D10, mínimo privilegio), AUT-31 (`BACKUP_PG_CONTAINER`, 5439 en
loopback), AUT-32 (`PII_HASH_KEY`, limpieza), hardening B2/B3, AUTH-013 d6 (`TRUSTED_PROXIES` = la IP del edge).
Sin migraciones ni dependencias nuevas.

## 🎯 Objetivo

1. Un compose de producción (`ops/prod/compose.yaml`) que corra Auth + Portal en el VPS detrás del **Caddy de entrada
   compartido** (red externa `edge`, `172.30.0.2`), sin Caddy ni Mailpit propios, con un archivo de entorno por contenedor en
   `/etc/nexo/` y un chequeo que falle si se rompe el mínimo privilegio o se expone un puerto.
2. Que el staging local vuelva a levantar y que su smoke pruebe que la limpieza corre con el `grants.sql` endurecido.

**Qué había (verificado en `dev`, `bf89ece`):** `ops/staging/generate-env.ts` ya generaba `PII_HASH_KEY` (entró en el merge
`84e4d5a`), pero solo escribe archivos que no existen: un staging generado antes (el de este checkout, del 2026-12-10 13:35) no
la tenía y `auth` no pasaba `loadConfig`. El smoke no ejercitaba la limpieza.

## 🧭 Decisiones

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Proyecto `nexo-auth`**, servicios `db`, `migrate`, `setup`, `auth`, `portal`. Sin `caddy` ni `mail`. | El contenedor de la base queda `nexo-auth-db-1` (el `BACKUP_PG_CONTAINER` de la guía). |
| D2 | **Redes:** `edge` externa (auth y portal, aliases `nexo-auth` y `nexo-portal`); `interna` con `internal: true` (db, migrate, setup, auth); `db-host`, bridge normal solo para db. | La base nunca está en `edge`. Un contenedor que está solo en redes `internal` no publica puertos; `db-host` permite `127.0.0.1:5439` (lo necesita `ops:restore`). `edge` le da a auth la salida al SMTP. migrate y setup no tienen salida. |
| D3 | **Un archivo por contenedor:** `auth.env` (auth y setup), `auth-migrate.env` (**solo** migrate) y `auth-db.env` (solo db, como `env_file`, no por interpolación). Directorio `${NEXO_ENV_DIR:-/etc/nexo}`. Plantillas vacías en `ops/prod/env/*.example`. | Mínimo privilegio de AUT-30. `NEXO_ENV_DIR` permite ensayarlo en la PC y validarlo con plantillas. Que db lea su archivo como `env_file` evita tener que pasar `--env-file` en cada comando de compose. |
| D4 | **`migrate` recibe solo `MIGRATIONS_DATABASE_URL`** (desvío de AUT-30, que le daba el entorno del servicio más el del dueño). | node-pg-migrate no corre `loadConfig`: las llaves OIDC, la `PII_HASH_KEY` y el SMTP no le sirven. Menos superficie. |
| D5 | **`NODE_ENV`, `HOST`, `PORT`, `TRUSTED_PROXIES=172.30.0.2` y `MAIL_DELIVERY=live` fijos en el compose** (`environment` pisa el `env_file`), y sin los límites por IP del staging. | Lo que define la exposición se versiona y se chequea, no depende de un archivo del server. |
| D6 | **`AUTH_TAG` y `PORTAL_TAG` obligatorios** (`${VAR:?}`) y `pull_policy: never`. | Deploy por sha: nunca `latest`/`local` por omisión, y nunca bajar de un registro una imagen con ese nombre. |
| D7 | `restart: unless-stopped` en db, auth y portal; `"no"` en migrate y setup. Healthchecks explícitos (los mismos comandos que las imágenes) y el bloque de hardening de staging en auth, portal, migrate y setup. | |
| D8 | **`pnpm prod:check`** (`ops/prod/check.ts`, paso de `pnpm verify`): renderiza con `docker compose config` y las plantillas (así se revisa lo que compose ejecuta, con los `env_file` resueltos) y chequea por contenedor. Lógica pura (`checkCompose`, `checkTemplates`) con tests de mutación en `test/unit/prod-compose.test.ts`. Nunca imprime valores. | Lo pidió Juan, en el estilo del smoke de staging. Sin dependencias (no hay parser YAML directo). |
| D9 | **Staging:** `ensureEnvFiles` suma al final las claves nuevas independientes de la base (nombra cuáles, sin valores) y pide `reset` si falta una atada al volumen (contraseñas, URLs de base, contraseña del seed); no escribe nada si alguna pide reset. Devuelve `{ created, added }`. | Arreglo sin borrar el volumen de nadie. `PII_HASH_KEY` es independiente: generarla nueva solo reinicia frenos (AUT-32 D2). |
| D10 | **Smoke de staging:** corre `node src/cli/cleanup.ts` dentro del contenedor `auth` (misma imagen, entorno y rol) y exige `errors: []` y que haya pasado por `audit_events`; además, como `nexo_auth_app`, `DELETE FROM audit_events` y `INSERT INTO pgmigrations` dan `42501`. | Confirmar B2/B3 y la retención en el entorno real. |

## 🧪 Criterios de aceptación

| ID | Criterio | Evidencia |
|----|----------|-----------|
| AC1 | `pnpm prod:check` pasa con el compose y las plantillas. | `prod check: OK` |
| AC2 | El chequeo rompe con cada regresión: credencial del dueño o de postgres o `BACKUP_*` en auth/setup, config del servicio en migrate, `DATABASE_URL` en portal o db, puerto en `0.0.0.0` o sin `host_ip`, puerto en auth, `TRUSTED_PROXIES` con la subred, `MAIL_DELIVERY=sandbox`, límites por IP, falta `PII_HASH_KEY`, vuelven Caddy o Mailpit, db en edge, edge no externa, interna con salida, sin alias, imagen fija, sin `pull_policy`, sin `read_only`, sin healthcheck, sin restart, migrate con restart, un servicio con `profiles`, `privileged`, `cap_add`, montar `/etc/nexo`; una plantilla con valor (sin repetirlo en el mensaje), clave faltante o en el archivo equivocado; y compose sin `AUTH_TAG` o `PORTAL_TAG`. | `test/unit/prod-compose.test.ts` (33 casos) y `runProdCheck` |
| AC3 | Ensayo en la PC del compose de producción con secretos descartables (`NEXO_ENV_DIR` temporal), la red `edge` creada como en el README y las imágenes `local`: `up --wait` deja db, auth y portal healthy y migrate y setup terminados; discovery 200 con el issuer desde `172.30.0.2`; `403 UNTRUSTED_PEER` desde otra IP de `edge`; Portal por `nexo-portal`; `127.0.0.1:5439` responde; `nexo-auth-db-1` existe; el entorno de cada contenedor sin claves ajenas; la limpieza como `nexo_auth_app` sin errores; migrate no resuelve `nexo-auth` (no ve `edge`). Todo bajado y borrado después (`down -v`, red y temporales). | 12/12 `ok` (ver Progreso) |
| AC4 | Un staging sin `PII_HASH_KEY` recibe la clave en `staging:up` sin tocar el resto; si falta una clave atada a la base, error con `reset` y nada escrito. | `test/unit/staging-env.test.ts`; en el staging real el archivo de auth pasó de 784 a 841 bytes y `auth` quedó healthy |
| AC5 | Smoke del staging con la limpieza. | ver Progreso: 11 de 12 `ok` |
| AC6 | `pnpm typecheck`, `pnpm lint`, `pnpm test` en verde. | ver Progreso |

## 🔀 Desvíos y hallazgos

- **D4** (migrate sin la config del servicio) contradice el "mismo entorno" de AUT-30; se nombra acá a propósito.
- **IP del Caddy robable.** En el primer ensayo, con `edge` creada como dice la guía (`--subnet` solo), Docker les dio a auth y
  portal `172.30.0.2` y `.3`: si un contenedor de cualquier proyecto arranca antes que Caddy, se queda con la `.2`, Caddy no
  arranca y ese contenedor pasa a ser el proxy confiable de Auth. La red se tiene que crear con
  `--ip-range 172.30.0.128/25` (`ops/prod/README.md`). Con eso el ensayo pasó. Cambio para GUIA-DE-DESPLIEGUE.md 2.4.
- **Volumen de staging compartido entre worktrees.** El volumen `nexo-staging_nexo_staging_pgdata` lo había creado el worktree
  `nexo-auth-service-docs` (2026-12-10 18:57, con sus propias contraseñas): `migrate` fallaba con `28P01` desde este checkout. Sin
  borrar nada, se rotaron las contraseñas de `nexo_auth_owner` y `nexo_auth_app` a las de este checkout con `roles.sql` dentro del
  contenedor (`ops/staging/README.md`, "Un staging viejo"). Consecuencia: el staging de ese worktree ya no conecta, y el usuario
  sembrado conserva la contraseña de aquel worktree, así que el chequeo de login real del smoke da 401. El volumen ya tenía la
  migración del hardening aplicada. No se borró ningún volumen: para el smoke 12/12 hace falta `reset`, decisión de Juan.
- **Revisión, ciclo 1:** `docker compose config` omite los servicios con perfil inactivo; un servicio con `profiles` y un puerto en `0.0.0.0` pasaba el chequeo. Ahora se renderiza con `--profile '*'` y `checkCompose` rechaza `profiles`, `privileged`, `cap_add`, `network_mode` y montar `/etc/nexo`. Además: `--ip-range` en el comentario del compose, (c).1 de `deploy.md` alineado con D4 y `BACKUP_PG_CONTAINER`/`BACKUP_PG_PORT=5439` documentados en `ops/prod/README.md`. Queda fuera (RECOMENDADO): validar los archivos reales de `/etc/nexo` en el server (hoy se validan las plantillas).
- `docs/runbooks/deploy.md` (b.2) decía subir "el mismo `ops/staging/Caddyfile`, sin editarlo": en el VPS el edge es el Caddy
  compartido y el bloque de Auth se porta, con las cabeceras de B1.

## 📈 Progreso

- `pnpm prod:check` → `prod check: OK`. Tests nuevos: `prod-compose` 33/33, `staging-env` 4/4.
- Ensayo del compose de producción (AC3): 12/12 `ok`, `prod boot: OK`; no quedó nada (contenedores, volumen `nexo-auth_*`, red `edge`).
- Staging (AC5), imagen `nexo-auth-service:local` reconstruida desde esta rama y `nexo-auth-portal:local` existente: `staging:up`
  agregó `PII_HASH_KEY` y quedó todo healthy; `staging:seed` sin cambios (`existing`); `staging:smoke`: 11 `ok` (discovery,
  Portal con CSP y HSTS, 404 JSON de Auth, anti-framing, salud oculta, sin puertos, mínimo privilegio, **limpieza como
  `nexo_auth_app` sin errores y `42501` en `DELETE audit_events` / `INSERT pgmigrations`**, cookies Secure, IP auditada) y 1
  `FAIL` (login real: 401 por la contraseña del seed del otro worktree, ver Desvíos). Staging bajado al terminar (`staging:down`,
  volúmenes conservados).
- `pnpm typecheck` y `pnpm lint` sin errores; `pnpm test`: 93 archivos, 696 tests en verde.

## 🚫 Fuera de alcance

- El Caddy de entrada, los scripts de deploy (`deploy-dispatch`, `deploy-<repo>.sh`), CI y el timer de backup (guía 6, 8, 9).
- Editar GUIA-DE-DESPLIEGUE.md (lo actualiza Juan con las diferencias reportadas).
