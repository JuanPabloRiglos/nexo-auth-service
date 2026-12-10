# AUT-31 · Backups y restauración: respaldo cifrado, restore aislado, revocación post-restore y drill

<!-- Issue de la tanda "Auth listo para producción" (código provisorio, decisión de Juan del 2026-12-10). No es una spec del
pipeline. Fecha: 2026-12-10. Rama: feat/AUT-31-backups, sacada de `dev` con AUT-29 y AUT-30 ya mergeados. Orquestado por
Opus; crítico Fable. -->

**Sprint:** a definir (tanda producción) · **Lo implementa:** back-bd + ops. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`nexo-architecture/docs/quality-and-operations.md` (sección "Backup y recuperación Auth" y "Runbooks mínimos"),
`nexo-architecture/docs/security-model.md` (SEC-11, SEC-T16), `docs/issues/AUT-18.md` (`revokeAccount`),
`docs/issues/AUT-29.md` (tokens de recuperación), `docs/issues/AUT-30.md` (roles, `db:migrate:deploy`, staging).
Estándares: `~/.claude/standards/operability-standards.md` (Backups y recovery) y `database-architecture-standards.md`
(Auditabilidad y recovery).
**Trazabilidad:** SEC-11 / SEC-T16 · quality-and-operations (RPO ≤ 24 h, RTO ≤ 60 min, retención 7 días, runbook de 7
pasos, "el drill debe verificar que ningún artefacto pre-backup otorga acceso tras reapertura").
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** después de AUT-29 (revoca sus tokens; la acción `ops.restore.revoked` la trae su migración) y de AUT-30
(roles, script de migración, imagen). **Sin migración.** Se puede hacer en paralelo con AUT-32 (worktree): AUT-32 toca
`email.ts`, rutas, config y el scheduler; este, `audit-events.ts`, CLIs y `ops/backup/`.

---

## 🎯 Objetivo

Tener backups de Postgres cifrados y con retención, poder restaurarlos **en aislamiento**, y que reabrir sobre una base
restaurada no resucite ninguna sesión, code, grant, refresh, código de registro ni link de recuperación que en producción
ya se había usado o revocado, y que lo que pasó después del snapshot (una contraseña cambiada, una suspensión, un dueño
asignado) se pueda reaplicar. Un drill automatizado lo demuestra. El runbook deja el procedimiento escrito.

**Qué hay hoy (verificado en `dev`):**

- No hay backup ni restore: ni scripts, ni runbook, ni prueba. `quality-and-operations.md` fija metas (RPO ≤ 24 h, RTO ≤ 60
  min, 7 días) y el procedimiento de 7 pasos, todo PROPUESTO.
- Lo que un snapshot puede resucitar vive en: `oidc_payloads` (Session, Interaction, Grant, AuthorizationCode, AccessToken,
  RefreshToken, ReplayDetection; `migrations/1795798773003_oidc-payloads.sql`), `sso_sessions`, `signup_challenges` vivos
  (código de entrada a una cuenta existente, AUTH-010 d4) y `password_recovery_tokens` vivos (AUT-29). Los access tokens
  son JWT firmados con `OIDC_JWKS` y los validan las apps sin consultar a Auth (300 s).
- La revocación por persona ya existe y es transaccional (`revokeAccount`, `src/oidc/revocation.ts:23-26`;
  `security_version` en `sso_sessions`, `src/sessions/sso-sessions.ts:69`). No hay una "revocación de todo".
- La auditoría vive en la misma base que se restaura (`audit_events`): no sirve para reconciliar lo que pasó después del
  snapshot (paso 4 del runbook). Los logs del proceso salen por stdout y el host los puede guardar aparte.

## 📜 Contrato operativo

```sh
pnpm ops:backup                       # -> <BACKUP_DIR>/nexo-auth-<YYYYMMDDTHHMMSSZ>.dump.enc + .json
pnpm ops:restore <archivo.dump.enc>   # -> base nueva nexo_auth_restore_<ts>, con permisos, migrada y revocada; imprime el informe
node src/cli/post-restore.ts          # (en la imagen) revocación post-restore contra DATABASE_URL; idempotente
pnpm user:lock-password <email|userId>   # reconciliación: inutiliza la contraseña y cierra todo (fuerza la recuperación)
pnpm test:drill                       # drill automatizado (fuera de `pnpm test`; dentro de `pnpm verify`)
```

Variables de los scripts de `ops/backup/` (no las lee `loadConfig`; documentadas en `.env.example` y en el runbook):
`BACKUP_DIR`, `BACKUP_TMP_DIR` (default: el temporal del sistema), `BACKUP_ENCRYPTION_KEY` (32 bytes base64url; secreto,
**guardado fuera de los backups**), `BACKUP_RETENTION_DAYS` (7), `BACKUP_PG_CONTAINER`, `BACKUP_PG_DATABASE` (`nexo_auth`),
`BACKUP_PG_USER` + `BACKUP_PGPASSWORD` (origen, `nexo_auth_owner`), `RESTORE_ADMIN_USER` + `RESTORE_ADMIN_PGPASSWORD` (rol
con permiso de `CREATE DATABASE` y miembro de `nexo_auth_owner`), `RESTORE_OWNER_PGPASSWORD` y `RESTORE_APP_PGPASSWORD`
(para migrar/revocar como owner y verificar como app). Las tablas de los dos roles son las de AUT-30 D5.

**Credenciales solo por entorno** (crítica I11): ninguna contraseña va en argv, ni del script ni de `docker`. Cada proceso
hijo recibe **en su entorno** `PGPASSWORD` con la contraseña que corresponde y se lanza como `docker exec -e PGPASSWORD
<contenedor> pg_dump -U <usuario> -d <base> …` (`-e PGPASSWORD` **sin valor**: Docker toma el valor del entorno del
proceso que lo llama). Las conexiones desde Node (`pg`, migración) arman la configuración por objeto o por variable de
entorno, nunca con la URL en la línea de comandos. Un solo modo: `docker exec` (sin modo `local`; recorte de la crítica).

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Backup** (`ops/backup/backup.ts`): `pg_dump --format=custom --no-owner --no-privileges` en streaming → cifrado AES-256-GCM con `node:crypto` (IV aleatorio de 12 bytes, encabezado `NEXOBK1` + `keyId` (8 hex del SHA-256 de la clave) + IV; tag al final) → archivo `.partial` y `rename` al terminar → manifiesto `.json` (`format: "nexo-backup-v1"`, `createdAt`, `pgServerVersion`, `lastMigration`, `keyId`, `sha256` del archivo cifrado, tamaño). La retención borra solo archivos con el patrón `nexo-auth-*.dump.enc` (y su `.json`) más viejos que `BACKUP_RETENTION_DAYS`, **y solo después de un backup nuevo exitoso**. Nunca imprime la clave ni las credenciales de la base. | El dump tiene hashes de contraseñas, emails y secretos de clients: cifrado en reposo sin depender del proveedor. `node:crypto` evita una herramienta externa (gpg/age) y anda igual en Windows y Linux. |
| D2 | **Herramientas de Postgres por `docker exec`** en el contenedor de la base (mismo major que el servidor, sin instalar nada en el host), con las credenciales por entorno de arriba. Si algún día la base es gestionada, se agrega un modo nuevo en su propio issue. El drill usa el Postgres de `pnpm db:up`. | `pg_dump` tiene que ser ≥ la versión del servidor (18). Un solo camino probado vale más que dos a medias. |
| D3 | **Restore** (`ops/backup/restore.ts`): (1) lee el manifiesto, verifica `keyId` y `sha256`, y **descifra completo a un temporal** verificando el tag GCM **antes** de crear nada (sin tag válido, aborta sin base nueva). **El temporal** (crítica I12): en un directorio propio creado con `mkdtemp` dentro de `BACKUP_TMP_DIR` (se pide modo `0700` y el archivo `0600`; en Windows/NTFS eso no hace nada y ningún AC lo afirma); el script rechaza un `BACKUP_TMP_DIR` dentro de `BACKUP_DIR` (que suele sincronizarse fuera del host) y el runbook pide que no sea una carpeta sincronizada (OneDrive, Dropbox); se borra en un `finally`. El restore recibe un `AbortSignal` (la CLI lo conecta a `SIGINT`/`SIGTERM`): al abortar, mata el proceso hijo en curso y el `finally` borra el temporal. (2) La base destino es `nexo_auth_restore_<ts>` (rechaza cualquier nombre sin ese prefijo y una base que ya exista). (3) Como admin: `CREATE DATABASE <destino> OWNER nexo_auth_owner` y **`ops/db/grants.sql` sobre la base nueva, antes de `pg_restore`** (los default privileges son por base y el dump no trae GRANT; crítica B1). (4) `pg_restore --exit-on-error --single-transaction --no-owner --no-privileges --role=nexo_auth_owner` desde el temporal (copiado al contenedor por `docker exec -i` con stdin, sin pasar por disco del contenedor). (5) **Verificación como app:** `psql -U nexo_auth_app -d <destino> -c 'SELECT 1 FROM users LIMIT 1'`; si da `42501`, aborta con "la app no puede leer la base restaurada". (6) Compara `pgmigrations` con `migrations/`: si la base tiene migraciones que el código no conoce → aborta (backup de un código más nuevo); si le faltan → corre `db:migrate:deploy` como owner. (7) Corre la revocación de D4. (8) Imprime el informe: `snapshotAt` (RPO = ahora − `snapshotAt`), duración de cada paso (para el RTO) y conteos de D4. Si cualquier paso de 3 a 7 falla, la base destino queda (para diagnosticar), marcada en el informe como **no apta**, y el runbook dice borrarla. El corte del servicio y el cambio de `DATABASE_URL` a la base restaurada son pasos del runbook. | SEC-11: restaurar primero aislado y no dejar nunca una base restaurada sin revocar ni ilegible para la app. Verificar antes de crear evita una base a medias con datos corruptos. |
| D4 | **Revocación post-restore** (`src/ops/post-restore.ts` + CLI `src/cli/post-restore.ts`, en la imagen): UNA transacción que borra **todo** `oidc_payloads` (todas las clases), revoca toda `sso_sessions` viva (`revoked_at = now`, `revoke_reason = 'security_version'`), suma 1 a `users.security_version` de todos, marca `superseded_at` en los `signup_challenges` vivos, `invalidated_at` en los `password_recovery_tokens` vivos, y audita `ops.restore.revoked` (`actor_user_id` NULL, `metadata.restore = { payloads, sessions, users, challenges, recoveryTokens }`, `metadata.via = 'cli'`). Idempotente: una segunda corrida audita con ceros. `AuditEvent.metadata` suma `restore?` (conteos enteros). | Paso 3 del procedimiento. Borrar todo es más simple y más seguro que decidir qué artefacto "ya estaba usado" en producción. |
| D5 | **Rotación de claves al reabrir (obligatoria en el runbook):** JWKS nueva con `kid` nuevo **sin** la anterior, y `OIDC_COOKIE_KEYS` nuevas (`pnpm keys:dev` sirve para generarlas; se renombra a `keys:generate` con un alias). | Los access tokens no se pueden revocar en la base: con la JWKS nueva, uno emitido antes deja de verificar. Una regla fija ("siempre se rota") es más simple que calcular si pasaron 330 s desde el corte. |
| D6 | **Espejo de auditoría en el log** (`src/audit/audit-events.ts`): `recordAuditEvent` además emite UNA línea `info` `audit` con `action`, `actorUserId`, `tenantId`, `requestId`, `metadata.targetUserId` y `metadata.clientId` (nada de `ip`, `emailHash` ni el resto de la metadata). El logger se configura una vez con `configureAuditMirror(logger)` en `buildApp` y en cada CLI. La línea sale antes del COMMIT: puede incluir eventos de transacciones revertidas (el runbook lo dice). | Paso 4 del procedimiento: si el host guarda los logs fuera de la base, son el registro externo para reconciliar suspensiones, bloqueos, pausas, borrados y rotaciones de secretos posteriores al snapshot. |
| D7 | **Runbook `docs/runbooks/backup-restore.md`:** programación diaria (cron o timer del host, a definir al subir), copia fuera del host, custodia de `BACKUP_ENCRYPTION_KEY` y de los secretos de entorno en un flujo separado, dónde va `BACKUP_TMP_DIR`, y el procedimiento de 7 pasos de `quality-and-operations.md` mapeado a comandos: cortar tráfico (Caddy responde 503 / `docker compose stop auth`), restaurar con D3, reconciliar con D6 usando la **tabla de reconciliación** (abajo), rotar claves (D5), pruebas negativas (lista del drill, más una a mano: un access token emitido antes del corte no verifica contra la JWKS nueva), reabrir y registrar RPO/RTO con la plantilla. | El runbook es lo que se usa a las 3 de la mañana. |
| D7b | **Tabla de reconciliación** (acciones del espejo de D6 posteriores a `snapshotAt`; se procesan en orden cronológico): `auth.user.suspended` → `pnpm user:suspend <userId>`; `auth.user.reactivated` → `pnpm user:reactivate <userId>`; `app.person.blocked` / `app.person.reactivated` → reaplicar desde la consola del dueño o por SQL como owner; `app.suspended` / `app.unsuspended` → `pnpm app:suspend` / `app:reactivate`; `app.updated` / `app.paused` / `app.resumed` / `app.deleted` → reaplicar y avisar al dueño; `app.secret_rotated` → volver a rotar y avisar al dueño (el secreto restaurado es el viejo); `app.owner_assigned` → `pnpm app:owner <clientId> <email>` con el dueño nuevo (el log trae IDs: el runbook incluye la consulta `SELECT email_normalized FROM user_emails WHERE user_id = $1` para pasar de id a email); **`auth.recovery.completed`** → `pnpm user:lock-password <userId>`; **`auth.credential.locked`** (un lock hecho después del snapshot) → `pnpm user:lock-password <userId>` de nuevo (la contraseña vieja volvió con el restore: si la cambió porque se la robaron, el atacante entra de nuevo; SEC-11) y avisarle a la persona que pida un link nuevo. **Pérdida informativa** (no se puede reaplicar; se registra en el informe del incidente): `auth.signup.account_created` (la cuenta no existe en la base restaurada; la persona se vuelve a registrar) y `app.created` (la app no existe; el dueño la vuelve a conectar y obtiene `client_id` y secreto nuevos). Sin logs del período: pausar las apps de terceros y forzar `user:lock-password` a quien haya pedido recuperación según el proveedor de correo, hasta revisar. | Crítica B2: lo que cambió después del snapshot es justamente lo que un restore deshace en silencio. |
| D7c | **`pnpm user:lock-password <email\|userId>`** (`src/cli/user-status.ts` suma la acción `lock-password`; de paso `suspend` y `reactivate` (`src/cli/user-status.ts:17` y `:34`) pasan a aceptar también `email\|userId`: si el argumento es un UUID se busca por `users.id`, si no por `user_emails.email_normalized`, así la reconciliación sale directo de los IDs del log; lógica en `src/identity/password-lock.ts`, `lockPassword(db, userId, now)`): una transacción con `users … FOR UPDATE`, `UPDATE credentials SET secret_hash = <hash Argon2 de 32 bytes aleatorios que se descartan>, changed_at = now` de la `password` activa, `revokeEverythingForUser` (AUT-29 D8) y auditoría `auth.credential.locked` (`actor_user_id` NULL, `metadata.targetUserId`, `via: 'cli'`; la acción la suma la migración de AUT-29). La credencial **sigue activa con un secreto que nadie conoce**: no se usa `disabled_at`, porque la recuperación de AUT-29 solo atiende a personas con credencial `password` activa y este comando tiene que dejarla disponible. Persona inexistente → `user not found`, exit 1; sin credencial activa → `no password credential`, exit 1. Nunca imprime el email. | Forzar la recuperación sin inventar un estado nuevo de credencial ni una migración. |

| D8 | **Drill** (`ops/backup/drill.test.ts`, proyecto Vitest `drill` fuera del `pnpm test` por defecto; script `test:drill`; `ops/verify.ts` lo suma como paso): sobre el Postgres de `pnpm db:up` (su usuario es superusuario y hace de admin), **con los dos roles**: aplica `ops/db/roles.sql` con contraseñas aleatorias de la corrida (con la guarda "solo Postgres local": aborta si el host no es loopback) y crea `nexo_auth_drill_<ts>` con `OWNER nexo_auth_owner` + `grants.sql`; migra como owner y la app del ensayo corre como `nexo_auth_app`. Pasos: sembrar con los helpers de `test/db/`; con la app en proceso, crear artefactos: cookie central, code sin canjear, refresh de un canje, sesión de la consola, desafío de registro vivo (código capturado por el `FakeMailer`) y token de recuperación vivo (capturado igual); backup real (D1); **después del backup**: suspender a una persona y completar la recuperación de otra (contraseña nueva) (para D6/D7b); restore real (D3); levantar la app sobre la base restaurada **como `nexo_auth_app`**, con JWKS y cookie keys nuevas (D5); probar cada artefacto y una entrada nueva; comprobar que la contraseña vieja de la segunda persona **vuelve a entrar** (el problema existe), aplicar la reconciliación de D7b **a partir de los IDs de los logs capturados** (`user:suspend <userId>` y `user:lock-password <userId>`) y comprobar que ahora la vieja da 401, la persona suspendida no entra y un pedido de recuperación de la segunda persona manda el mail. Borra sus bases al final. | quality-and-operations: "El restore drill debe verificar que ningún artefacto pre-backup otorga acceso tras reapertura". La reconciliación también se ensaya. |
| D9 | **Docs:** el runbook, `.env.example` (variables de backup comentadas), `docs/architecture-mvp.md` (sección de operación: backup y restore implementados), `CLAUDE.md` y `docs/CHANGELOG.md`. En `nexo-architecture/docs/quality-and-operations.md` **no** se toca nada (es de otro repo): se deja anotado para el próximo ajuste del mapa. | — |

## 🚫 Fuera de alcance

- Programar el backup en el servidor (cron/timer), el destino fuera del host y el gestor de secretos: se configuran al subir.
- Backups continuos (WAL/PITR): el RPO de 24 h no los pide.
- Reconciliación automática desde los logs (D7 la deja manual con una tabla).
- Restaurar la base de otro entorno con datos reales en demo/staging (SEC-10 lo prohíbe).
- Bases gestionadas (`pg_dump` del PATH): sin caso hoy (recorte de la crítica).
- Chequear en el drill un access token contra la JWKS nueva (recorte de la crítica): queda como prueba a mano en el runbook.

## 🧱 Límites duros

- Sin dependencias nuevas. Sin migración nueva (la acción la trajo AUT-29).
- Ningún script imprime claves, URLs con credenciales ni datos de la base, ni los pasa por argv.
- El restore nunca escribe sobre una base existente ni sobre la de origen.

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Tests en rojo:** `test/unit/backup-crypto.test.ts` (cifrar/descifrar, tag, `keyId`, archivo truncado),
   `test/unit/backup-retention.test.ts`, `test/unit/restore-migrations.test.ts` (D3.4 con listas),
   `test/unit/backup-spawn.test.ts` (argv sin secretos, D2), `test/unit/user-status-args.test.ts` (email o UUID, D7c), `test/db/post-restore.test.ts` (D4),
   `test/db/password-lock.test.ts` (D7c), `test/integration/audit-mirror.test.ts` (D6) y `ops/backup/drill.test.ts` (D8).
2. D4, D6 y D7c. `pnpm test`.
3. D1, D2, D3. `pnpm test:drill`.
4. D5, D7, D9. `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:drill`, `pnpm verify`.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Backup cifrado.** Produce `.dump.enc` y `.json` con los campos de D1; el archivo cifrado no contiene el email ni el `display_name` sembrados (búsqueda de bytes); con una clave distinta, el restore aborta por `keyId` antes de descifrar. Retención: con archivos de 3, 8 y 10 días y `BACKUP_RETENTION_DAYS=7`, quedan el nuevo y el de 3 días; un archivo ajeno al patrón no se toca; si el backup nuevo falla, no se borra ninguno. | Aplicar la retención antes de terminar el backup nuevo. |
| AC2 | **Integridad antes que nada.** Con un byte del archivo cifrado alterado (o truncado) el restore aborta con "backup alterado o incompleto", **no existe** ninguna base `nexo_auth_restore_*` nueva y el directorio temporal ya no existe. Al abortar en medio de `pg_restore` (el test dispara el `AbortController` del restore, o `process.emit('SIGINT')` en proceso), el temporal desaparece. Un `BACKUP_TMP_DIR` dentro de `BACKUP_DIR` → rechazo antes de descifrar. | Descifrar en streaming directo a `pg_restore` (el tag se verifica al final, con la base ya creada), o borrar el temporal solo en el camino feliz. |
| AC3 | **Aislamiento y permisos.** El restore rechaza `RESTORE_DB_NAME=nexo_auth` y un nombre de restore que ya existe; la base de origen no cambia (mismos conteos de filas por tabla antes y después). Un backup con una migración que el código no tiene → aborta; con una de menos → migra y sigue. La base restaurada es de `nexo_auth_owner` y `nexo_auth_app` lee `users`. | Restaurar con `--clean` sobre la base indicada, o **saltear `grants.sql`** (la verificación como app da 42501 y el restore aborta como no apta). |
| AC4 | **Revocación post-restore.** Sobre una base con artefactos de todas las clases de D4: queda en cero `oidc_payloads`, ninguna `sso_sessions` viva, `security_version` +1 en todos, ningún desafío de registro ni token de recuperación vivo, y una fila `ops.restore.revoked` con los conteos. Segunda corrida: no cambia nada más y audita ceros. Todo o nada: con una falla forzada en el último paso, no se borra nada. | Omitir los `signup_challenges` (el código de entrada sigue sirviendo) o correr cada paso en su propia transacción. |
| AC5 | **Drill: nada pre-backup da acceso y la reconciliación funciona.** Con los dos roles y la app reabierta como `nexo_auth_app` con claves nuevas: la cookie central vieja lleva `/oidc/auth` a `/login/<uid>` (no hay SSO); el code viejo y el refresh viejo dan `400 invalid_grant`; la cookie de la consola da 401 en `GET /v1/portal/account`; el código de registro da `CODE_EXPIRED` o 404; el token de recuperación da `RECOVERY_TOKEN_INVALID`; una persona entra con su contraseña y completa un flujo nuevo. Tras la reconciliación de D7b: la persona suspendida después del backup no entra y la contraseña vieja de quien se recuperó después del backup da 401. El drill imprime RPO y RTO del ensayo. | Sacar el `DELETE` de `Session` en D4 (el SSO vuelve); saltear `grants.sql` (la app no arranca contra la base); o `user:lock-password` sin `revokeEverythingForUser` (la sesión abierta con la contraseña vieja sigue). |
| AC6 | **Espejo de auditoría.** Cada `recordAuditEvent` emite una línea `audit` con `action` e IDs y sin `ip`, `emailHash`, ni otras claves de metadata; en el drill, la suspensión y la recuperación posteriores al backup aparecen en los logs capturados y no en la base restaurada. | Loguear la metadata entera (aparece `emailHash`). |
| AC7 | **`user:lock-password`.** Con una persona logueada: exit 0; su contraseña vieja da 401; `security_version` +1, sesiones revocadas, refresh `invalid_grant`; la credencial sigue con `disabled_at` NULL; un pedido de recuperación posterior manda el mail (reason `sent`) y completarlo deja entrar con la nueva; auditoría `auth.credential.locked`. Email inexistente → exit 1 y stdout/stderr sin el email. | Usar `disabled_at` (la recuperación responde `no_credential` y no manda nada). |
| AC8 | **Credenciales fuera de argv.** Unit: los argumentos de cada spawn (`docker exec …`, `psql`, `pg_dump`, `pg_restore`, migración) no contienen ninguna de las contraseñas del entorno de prueba ni una URL con credenciales, y el entorno del hijo trae `PGPASSWORD`. | Pasar `-e PGPASSWORD=<valor>` o la URL en argv. |
| AC9 | Toda la suite previa sigue en verde; `pnpm test` no corre el drill. | — |

## ❓ Decisiones para Juan

- Ninguna. Tomadas por el orquestador (reversibles): cifrado propio con `node:crypto` en vez de gpg/age; rotar siempre las
  claves al restaurar; espejo de auditoría en el log como registro externo; `user:lock-password` con secreto inutilizado
  en vez de una credencial deshabilitada.

## 📎 Obligaciones para otras tarjetas

- **AUT-29:** su migración suma la acción `auth.credential.locked` (además de `ops.restore.revoked`).
- **AUT-30:** `roles.sql` fija siempre la contraseña de los dos roles (`ALTER ROLE … PASSWORD` después del `CREATE` condicional), así el drill y una rotación lo re-corren.

## 🔎 Control del crítico

- **Vuelta 1 (Fable, 2026-12-10): CHANGES REQUIRED.** Aplicado: B1 (D3 con `CREATE DATABASE … OWNER nexo_auth_owner`, `grants.sql` antes de `pg_restore` y verificación como `nexo_auth_app`; drill y AC5 con los dos roles; mutación "saltear `grants.sql`"), B2 (tabla de reconciliación D7b con `auth.recovery.completed`, `app.owner_assigned` y las pérdidas informativas `auth.signup.account_created` y `app.created`; comando nuevo `user:lock-password` en D7c con AC7; reconciliación ensayada en el drill), I11 (credenciales solo por entorno, AC8), I12 (temporal en directorio propio `0700`/`0600`, fuera de `BACKUP_DIR`, borrado en `finally` y en señales; AC2) y los recortes 4 (sin `BACKUP_PG_MODE=local`) y 5 (sin el chequeo del access token en el drill; queda en el runbook).

- **Vuelta 2 (Fable, 2026-12-10): APPROVED con mecánicos.** Aplicado: N1 (fila `auth.credential.locked` en D7b), N2
  (limpieza del temporal detrás de un `AbortSignal`; AC2 "al abortar en medio de `pg_restore`, el temporal desaparece";
  sin afirmar modos en Windows), N4 (`user:suspend`/`user:reactivate` aceptan `email|userId`, consulta id→email para
  `app:owner` en el runbook, el drill reconcilia desde los IDs del log) y la guarda "solo Postgres local" en el drill.

## 📈 Progreso

- 2026-12-10: issue armado por el orquestador (Opus); vueltas 1 y 2 del crítico aplicadas.
- 2026-12-10 (implementación, rama `feat/AUT-31-backups`, sin commits): tests primero (rojo verificado: módulos inexistentes) y después `ops/backup/{crypto,retention,migrations,pg,config,backup,restore}.ts`, `src/ops/post-restore.ts` + CLI, `src/identity/password-lock.ts`, `user-status` con `lock-password` y `email|userId`, espejo de auditoría (D6), project `drill`, paso del drill en `ops/verify.ts`, runbook, `.env.example`, CLAUDE.md, CHANGELOG y `architecture-mvp.md`. Mutaciones que hicieron fallar un test: AC4 (omitir `signup_challenges`: falla `post-restore.test.ts`), AC3 (saltear `grants.sql`: el restore queda "no apta" y el drill falla), AC7 (`lock-password` sin `revokeEverythingForUser`: falla `password-lock.test.ts`), AC5 (sacar a la vez el DELETE de `Session`, la revocación de `sso_sessions` y el +1 de `security_version`: el drill ve 200 en la consola; ver desvío 2), AC8 (el test de argv exige `-e PGPASSWORD` sin valor), AC1 (retención antes del backup nuevo: el test de fallo de `pg_dump` deja los archivos viejos). AC6: la mutación "loguear toda la metadata" la rompe el `not.toContain('emailHash')`.

## Desvíos respecto del issue

1. **Variables extra** `BACKUP_PG_HOST` / `BACKUP_PG_PORT` (default `127.0.0.1:5432`) y `RESTORE_DB_NAME` (esta última la nombra AC3): Node necesita llegar a la base restaurada para verificar como app, migrar y revocar; el issue no las listaba.
2. **Verificación como app por `pg` desde Node**, no por `psql` en el contenedor: dentro del contenedor el socket es `trust` y no probaría la contraseña de `nexo_auth_app`; por Node sí (el `42501` se detecta igual). Migración y revocación también van por Node con configuración por objeto. `backup` y los pasos de `CREATE DATABASE`/`grants.sql`/`pg_restore` sí van por `docker exec`.
3. **Redundancia en D4 (la mutación del DELETE de `Session` la cubre el AC4):** el `post-restore.test.ts` (AC4) cuenta `oidc_payloads` en cero, así que sacar ese DELETE rompe el AC4 aunque el drill no lo vea. Detalle: el SSO tiene tres capas independientes (`DELETE` de `Session`, revocación de `sso_sessions`, `security_version + 1`). El drill solo falla si se sacan las tres; quitar una sola no lo rompe (AC5 dice que sacar el DELETE de `Session` "devuelve el SSO": con las otras dos capas no ocurre). Se dejan las tres a propósito (defensa en profundidad).
4. **`security_version + 1` solo si había algo vivo** (payloads, sesiones, desafíos o tokens): es la única forma de cumplir a la vez "+1 a todos" en un restore real y "la segunda corrida no cambia nada y audita ceros" (AC4).
5. **El drill reabre sobre el mismo puerto** con cookie keys VIEJAS en la primera fase (para que la revocación de la base sea lo que corta el SSO) y con las nuevas en la segunda; `SIGNUP_CODE_KEY` y `PII_HASH_KEY` no se rotan. El drill llama a `ensureAccountClient` (el seed solo no deja el client de la consola).
6. **Espejo en los CLIs** (`user-status`, `app-admin`, `post-restore`): se configura solo en el `import.meta.main` y escribe a stderr, así las funciones `run*` (y sus contratos de salida) no cambian.
7. La retención usa la fecha del NOMBRE del archivo (UTC), no el mtime: una copia o sincronización no rejuvenece un backup.
8. Se agregó `mkdir -p` de `BACKUP_TMP_DIR` en el restore y `*.dump.enc` a `.gitignore`/`.dockerignore`. `.env.backup` ya queda cubierto por `.env.*` (git, docker y el filtro de gitleaks de `ops/verify.ts`); no hubo que tocar esas listas.
9. Correcciones de la revisión: el drill exige aterrizar en `/login/<uid>` sin callback (`expectLoginPage`); una base de restore que ya existe es un error común (no `no-apta`) y el informe lleva `created` (solo `created: true` se borra); el abort informa `database` y `created`; el `sink` del backup se observa de inmediato; el hijo docker recibe un entorno mínimo (`childEnv`).
10. `pnpm test` ahora nombra sus tres projects (`--project unit --project integration --project db`) para dejar el drill afuera.
