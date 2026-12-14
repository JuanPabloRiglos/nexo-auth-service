# Producción (AUT-33)

`compose.yaml` levanta Auth + Portal en el host de producción, detrás del **Caddy de entrada compartido** del host (no trae
Caddy ni Mailpit). Es el compose de staging (`ops/staging/compose.yaml`) con estos cambios:

| | Staging | Producción |
|---|---|---|
| Proyecto | `nexo-staging` | `nexo-auth` (contenedor de la base: `nexo-auth-db-1`, el `BACKUP_PG_CONTAINER`) |
| Edge | Caddy propio en `172.29.10.10` | Caddy compartido en `172.30.0.2`, red **externa** `edge` |
| `TRUSTED_PROXIES` | `172.29.10.10` | `172.30.0.2` (solo esa IP, nunca la subred) |
| Correo | Mailpit, `MAIL_DELIVERY=sandbox` | SMTP real (`MAIL_SMTP_URL` smtps), `MAIL_DELIVERY=live` |
| Límites por IP | 100000 (todo entra por un gateway) | los defaults del servicio |
| Redes | una (`edge` del proyecto) | `interna` (`internal: true`: db, migrate, setup, auth), `edge` (auth y portal, aliases `nexo-auth` y `nexo-portal`) y `db-host` (solo db, para publicar el 5439) |
| Secretos | `ops/staging/.env.*` generados | `/etc/nexo/*.env` (o `NEXO_ENV_DIR`), uno por contenedor, plantillas en `env/*.example` |
| `migrate` | entorno del servicio + dueño | **solo** `MIGRATIONS_DATABASE_URL` |
| Imágenes | `${AUTH_TAG:-local}` | `AUTH_TAG` y `PORTAL_TAG` obligatorios, `pull_policy: never` (se construyen en el host) |
| Restart | sin política | `unless-stopped` en db, auth y portal; `"no"` en migrate y setup |

Puertos: ninguno publicado salvo la base en `127.0.0.1:5439` (backup y restore desde el host, `docs/runbooks/backup-restore.md`).
Un contenedor que está solo en una red `internal` no publica puertos, por eso `db` suma la red `db-host`, que no usa nadie más.

## Archivos de entorno del host

| Archivo | Contenedor | Claves (plantilla sin valores) |
|---|---|---|
| `/etc/nexo/auth.env` | `auth`, `setup` | `env/auth.env.example` |
| `/etc/nexo/auth-migrate.env` | `migrate` | `env/auth-migrate.env.example` |
| `/etc/nexo/auth-db.env` | `db` | `env/auth-db.env.example` |

`root:deploy`, `chmod 640`. `NODE_ENV`, `HOST`, `PORT`, `TRUSTED_PROXIES` y `MAIL_DELIVERY` los fija `compose.yaml` y pisan lo que
diga el archivo. Las llaves (`OIDC_JWKS`, `OIDC_COOKIE_KEYS`, `SIGNUP_CODE_KEY`, `PII_HASH_KEY`) se generan en el server con la
imagen ya construida: `docker run --rm nexo-auth-service:<tag> node src/cli/dev-keys.ts` (imprime las cuatro; pegarlas en el
archivo con el editor, nunca con `echo`). Las contraseñas de `auth-db.env` se usan en el **primer** arranque del volumen
(`initdb.sh`: `roles.sql` + `grants.sql`); después rotar es re-correr `roles.sql` (`docs/runbooks/deploy.md` (d.1)).

**No correr `docker compose config` sin `--quiet` en el server:** imprime los valores de los `env_file`.

**Backup y restore** (`pnpm ops:backup` / `ops:restore` desde el checkout del host, `docs/runbooks/backup-restore.md`): sus
variables `BACKUP_*`/`RESTORE_*` no van en ningún archivo de los contenedores sino en `/etc/nexo/auth-backup.env` (mismos
permisos, enlazado como `.env.backup` del checkout). Contra este compose: `BACKUP_PG_CONTAINER=nexo-auth-db-1`,
`BACKUP_PG_HOST=127.0.0.1` y `BACKUP_PG_PORT=5439` (el default del script es 5432).

## Red `edge` (la crea el host, una vez)

```sh
docker network create --subnet 172.30.0.0/24 --ip-range 172.30.0.128/25 edge
```

`--ip-range` es obligatorio: las IP dinámicas salen de `.128-.255` y `172.30.0.2` queda solo para el Caddy, que la fija con
`ipv4_address`. Sin eso, si un contenedor de cualquier proyecto arranca antes que Caddy puede quedarse con la `.2` (lo vimos al
ensayarlo: Docker reparte desde `.2`): Caddy no arranca y ese contenedor pasa a ser el "proxy confiable" de Auth.

## Uso

```sh
cd /srv/nexo/nexo-auth-service
export AUTH_TAG=<sha de Auth> PORTAL_TAG=<sha del Portal>       # el deploy los lee de su archivo de tags
docker compose -f ops/prod/compose.yaml up -d --wait            # db -> migrate -> setup -> auth; portal
docker compose -f ops/prod/compose.yaml run --rm migrate         # migrar a mano (deploy: antes de cambiar el tag de auth)
docker compose -f ops/prod/compose.yaml up -d --wait auth        # nueva versión de Auth (re-corre migrate y setup: idempotentes)
docker compose -p nexo-auth ps                                   # sin -f no hace falta exportar los tags
```

Orden, rollback y primera puesta en marcha: `docs/runbooks/deploy.md`.

## Verificación

- `pnpm prod:check` (y un paso de `pnpm verify`): renderiza el compose con `docker compose config` y las plantillas, y falla si
  un contenedor recibe claves que no le tocan (auth/setup sin contraseñas de postgres ni del dueño, `BACKUP_*`, `RESTORE_*`,
  `SEED_*`; migrate solo la del dueño; portal solo `HOST`/`PORT`; db solo las suyas), si se publica un puerto fuera de
  `127.0.0.1` o desde otro servicio que no sea db, si vuelven Caddy o Mailpit, si `TRUSTED_PROXIES` no es `172.30.0.2`, si se
  pisan los límites por IP, si se pierden redes, aliases, tags obligatorios, `pull_policy`, healthchecks, restart o el hardening,
  o si una plantilla trae un valor. Los casos están en `test/unit/prod-compose.test.ts`.
- Ensayo en la PC (AUT-33, evidencia en `docs/issues/AUT-33.md`): con secretos descartables en un `NEXO_ENV_DIR` temporal y la red
  `edge` creada como arriba, `up --wait` deja todo healthy, Auth responde la discovery a un pedido desde `172.30.0.2` y da
  `403 UNTRUSTED_PEER` desde otra IP de `edge`, el 5439 responde en loopback y la limpieza corre como `nexo_auth_app`.
