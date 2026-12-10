# Runbook de backup y restauración de nexo-auth-service (AUT-31)

Metas (nexo-architecture, `quality-and-operations.md`): **RPO <= 24 h**, **RTO <= 60 min**, retención **7 días**. Lo que se
puede resucitar de un snapshot y cómo se corta está en el issue `docs/issues/AUT-31.md` (D4, D5, D7b). Todavía no hay servidor:
lo marcado "al subir" se completa cuando exista.

## a) Qué hay

| Comando | Qué hace |
|---|---|
| `pnpm ops:backup` | `pg_dump` (por `docker exec` en el contenedor de la base) cifrado con AES-256-GCM a `<BACKUP_DIR>/nexo-auth-<YYYYMMDDTHHMMSSZ>.dump.enc` + `.json` (manifiesto). Aplica la retención solo después de un backup nuevo exitoso. |
| `pnpm ops:restore <archivo.dump.enc>` | Verifica, descifra a un temporal, crea `nexo_auth_restore_<ts>`, aplica permisos, restaura, verifica como app, migra y **revoca todo**. Imprime el informe (RPO, duración de cada paso, conteos). |
| `node src/cli/post-restore.ts` | (en la imagen) la revocación sola contra `DATABASE_URL`. Idempotente. |
| `pnpm user:lock-password <email\|userId>` | Reconciliación: inutiliza la contraseña y cierra todo (fuerza la recuperación por email). |
| `pnpm test:drill` | Ensayo automatizado completo (también dentro de `pnpm verify`). |

## b) Variables (no las lee el servicio)

`.env.example` las lista comentadas. Van por el entorno del host o por un archivo `.env.backup` (ignorado por git, por docker y
por el escaneo de gitleaks, que filtra con `git check-ignore`). **Ninguna contraseña va en argv**: los procesos hijos las reciben por
entorno (`docker exec -e PGPASSWORD`, sin valor) y las conexiones de Node son por objeto.

`BACKUP_DIR`, `BACKUP_TMP_DIR`, `BACKUP_ENCRYPTION_KEY`, `BACKUP_RETENTION_DAYS` (7), `BACKUP_PG_CONTAINER`, `BACKUP_PG_DATABASE`
(`nexo_auth`), `BACKUP_PG_USER` + `BACKUP_PGPASSWORD` (origen: `nexo_auth_owner`), `BACKUP_PG_HOST`/`BACKUP_PG_PORT` (cómo llega
Node a la base en el restore), `RESTORE_ADMIN_USER` + `RESTORE_ADMIN_PGPASSWORD` (rol con `CREATE DATABASE` y miembro de
`nexo_auth_owner`), `RESTORE_OWNER_PGPASSWORD`, `RESTORE_APP_PGPASSWORD`, `RESTORE_DB_NAME` (opcional; siempre con prefijo
`nexo_auth_restore_`).

**Custodia de `BACKUP_ENCRYPTION_KEY`:** secreta, 32 bytes en base64url, guardada en un flujo separado de los backups (gestor
de secretos o un sobre; nunca en la carpeta de backups, nunca en el repo). Generarla: `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
**Sin la clave el backup es irrecuperable**; con otra clave el restore aborta por `keyId` antes de descifrar. Al rotarla, los
backups viejos siguen necesitando la vieja: conservarla mientras dure su retención.

**`BACKUP_TMP_DIR`:** temporal del restore (un directorio propio `0700` con el archivo `0600`; en Windows no aplica). Debe estar
**fuera de `BACKUP_DIR`** (el script lo rechaza) y de carpetas sincronizadas (OneDrive, Dropbox). Se borra siempre al terminar o
al recibir `SIGINT`/`SIGTERM`.

## c) Programación diaria (al subir)

Cron o timer del host, una vez al día: `pnpm ops:backup` (o el equivalente con la imagen), con el entorno de (b). Después, copiar
`BACKUP_DIR` **fuera del host** (otro disco o proveedor) y verificar que el `.json` del último backup tenga menos de 24 h. Cada mes,
correr `pnpm test:drill` y un restore real de un backup reciente en un entorno aparte.

## d) Procedimiento de restauración (los 7 pasos de `quality-and-operations.md`)

Anotar la hora de inicio (RTO) y la de `snapshotAt` del informe (RPO = ahora - `snapshotAt`).

1. **Cortar el tráfico.** Caddy responde 503 o `docker compose stop auth`. No se vuelve a abrir hasta el paso 7.
2. **Restaurar aislado.** `pnpm ops:restore <backup>`. Crea una base **nueva** (`nexo_auth_restore_<ts>`), nunca escribe sobre la de producción.
   El informe dice `status: "ok"` o `"no-apta"`. **Si es `no-apta`, se borra SOLO la base que este restore creó (`created: true` en el informe, con su `database`)** (`DROP DATABASE`) y se investiga la causa; no se usa. Si el informe dice `created: false`, o el restore falló con "la base de restore ya existe", **no se borra nada**: esa base no es nuestra (puede ser una restauración anterior que ya está en uso).
   Un backup alterado o con otra clave aborta antes de crear nada.
3. **Revocar.** Ya lo hizo el paso 2 (borró `oidc_payloads`, revocó `sso_sessions`, sumó `security_version`, cerró desafíos de registro y
   links de recuperación vivos, auditó `ops.restore.revoked`). Si se apuntó `DATABASE_URL` a otra base, correr `node src/cli/post-restore.ts` (idempotente).
4. **Reconciliar** lo ocurrido después de `snapshotAt` con el espejo de auditoría (D6): cada `recordAuditEvent` emite una línea `audit` (`action`,
   IDs, sin IP ni hashes) en el log del proceso. Buscar en los logs del host las líneas `audit` con hora posterior a `snapshotAt` (pueden incluir
   eventos de transacciones revertidas) y procesarlas **en orden cronológico** con la tabla de abajo. Sin logs del período: pausar las apps de terceros y
   forzar `user:lock-password` a quien haya pedido recuperación según el proveedor de correo, hasta revisar.
5. **Rotar claves (obligatorio).** `OIDC_JWKS` nueva con `kid` nuevo **sin** la anterior y `OIDC_COOKIE_KEYS` nuevas (`pnpm keys:generate`; alias de
   `keys:dev`). Un access token emitido antes del corte no se puede revocar en la base: con la JWKS nueva deja de verificar.
6. **Pruebas negativas** (las del drill, más una a mano): la cookie central vieja no entra sola; un code y un refresh viejos dan `invalid_grant`;
   la sesión de la consola da 401; un código de registro y un link de recuperación viejos no sirven; **a mano:** un access token emitido antes del corte
   no verifica contra la JWKS nueva. Una persona entra con su contraseña y completa un flujo nuevo.
7. **Reabrir.** Cambiar `DATABASE_URL` (con `nexo_auth_app`) a la base restaurada, levantar Auth con las claves nuevas, quitar el 503. Registrar RPO y RTO
   con la plantilla de (f). La base de producción vieja se conserva (renombrada) hasta cerrar el incidente.

### Tabla de reconciliación (paso 4)

Los logs traen IDs, no emails. Para pasar de id a email (p. ej. para `app:owner`): `SELECT email_normalized FROM user_emails WHERE user_id = '<id>';`.

| Acción en el log posterior a `snapshotAt` | Qué hacer |
|---|---|
| `auth.user.suspended` | `pnpm user:suspend <userId>` |
| `auth.user.reactivated` | `pnpm user:reactivate <userId>` |
| `app.person.blocked` / `app.person.reactivated` | Reaplicar desde la consola del dueño o por SQL como owner |
| `app.suspended` / `app.unsuspended` | `pnpm app:suspend <clientId>` / `pnpm app:reactivate <clientId>` |
| `app.updated` / `app.paused` / `app.resumed` / `app.deleted` | Reaplicar y avisar al dueño |
| `app.secret_rotated` | Volver a rotar y avisar al dueño (el secreto restaurado es el viejo) |
| `app.owner_assigned` | `pnpm app:owner <clientId> <email>` con el dueño nuevo |
| **`auth.recovery.completed`** | `pnpm user:lock-password <userId>` (la contraseña vieja volvió con el restore) |
| **`auth.credential.locked`** | `pnpm user:lock-password <userId>` de nuevo y avisar que pida un link nuevo (si la cambió porque se la robaron, el atacante entra de nuevo; SEC-11) |
| `auth.signup.account_created` | **Pérdida informativa**: la cuenta no existe; la persona se vuelve a registrar. Anotar en el informe del incidente |
| `app.created` | **Pérdida informativa**: la app no existe; el dueño la vuelve a conectar y obtiene `client_id` y secreto nuevos |

Los CLIs de usuario aceptan `email` o `userId` (un UUID se busca por `users.id`).

## e) Si algo sale mal

- `backup alterado o incompleto`: el archivo cambió o se truncó; probar con el backup anterior y la copia fuera del host.
- `la clave no corresponde a este backup (keyId distinto)`: se usó otra `BACKUP_ENCRYPTION_KEY`.
- `la base tiene N migración(es) que este código no conoce`: el backup es de un código más nuevo; restaurar con la imagen de ese código.
- `la app no puede leer la base restaurada`: faltaron los permisos (`ops/db/grants.sql`) o `RESTORE_APP_PGPASSWORD` no corresponde al rol.
- Una restauración interrumpida (`Ctrl+C`, `SIGTERM`) deja el temporal borrado y, si ya había creado la base, lo dice (`restore abortado ... created: true`, con el informe en stdout): borrar esa base y solo esa.

## f) Plantilla de registro del incidente

```
Fecha / responsable:
Backup usado (archivo, snapshotAt):
Hora del corte / hora de reapertura:
RPO = (corte - snapshotAt):            RTO = (reapertura - corte):
Informe del restore (pasos, conteos de revocación):
Reconciliación aplicada (acciones y IDs; pérdidas informativas):
Claves rotadas (JWKS, cookie keys): sí / no
Pruebas negativas (incl. access token viejo): resultado
Pendientes:
```
