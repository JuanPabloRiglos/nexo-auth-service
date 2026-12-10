# AUT-32 · Datos personales y crecimiento: digests con clave, retención de auditoría y limpieza de filas vencidas

<!-- Issue de la tanda "Auth listo para producción" (código provisorio, 2026-12-10). Surgió del triage de AUTH-013 d7: son
obligaciones que AUT-8, AUT-15 y AUT-16 dejaron "para AUT-13" y marcaron como necesarias antes de exponer. No es una spec
del pipeline. Rama: feat/AUT-32-higiene-datos, sacada de `dev` con AUT-29 ya mergeado. Orquestado por Opus. -->

**Sprint:** a definir (tanda producción) · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`,
`docs/adr/AUTH-013-trusted-proxy-exposure.md` (d7), `docs/issues/AUT-8.md` (D2, D8 y obligaciones), `docs/issues/AUT-15.md`
(obligaciones), `docs/issues/AUT-16.md` (tombstones y fila huérfana) y `docs/issues/AUT-29.md`. Estándares:
`~/.claude/standards/database-architecture-standards.md` (Seguridad y datos sensibles, Backfills) y
`operability-standards.md`.
**Trazabilidad:** AUTH-013 d7 · quality-and-operations ("nunca purgar un token usado antes de que deje de ser aceptable para
detectar replay") · roadmap "Decisiones aún abiertas" 3 (retención) · FR-13.
**Commits:** el implementador no commitea; con la revisión aprobada, la sesión principal le propone el commit a Juan.

**🔀 Orden:** **sin migración** (recorte de la crítica). En paralelo con AUT-29, AUT-30 y AUT-31 (worktree); se mergea
**después de AUT-29** (limpia `password_recovery_tokens` y cambia el digest de sus frenos `recovery_*`: si se trabaja antes,
esa parte se agrega al mergear `dev` en la rama, nunca con rebase). Si AUT-30 ya está en `dev`, suma `PII_HASH_KEY` a
`ops/staging/generate-env.ts`.

---

## 🎯 Objetivo

Que lo que Auth guarda para frenar y auditar no sea reversible a un email o una IP con una tabla precomputada, que la
auditoría no guarde datos personales para siempre, y que las tablas efímeras no crezcan sin techo.

**Qué hay hoy (verificado en `dev`):**

- `emailDigest` es SHA-256 **sin clave** del email normalizado (`src/identity/email.ts:9`) y `auditEmailHash` es el mismo
  digest en hex (`:13-14`): con la lista de emails de cualquier filtración se recupera qué email es cada fila de
  `login_throttle` o de `audit_events`. Las claves de IP son `sha256(ipKey(ip))` sin clave (`src/portal/routes.ts:161`,
  `src/signup/routes.ts:54`, y las de AUT-29): el espacio IPv4 entero se recorre en minutos.
- `audit_events` guarda `ip` (`inet`) y `emailHash` sin límite de tiempo; el `DELETE` quedó abierto "para la retención"
  (`docs/data-model-mvp.md:32`). El trigger solo bloquea `UPDATE`.
- Nada borra filas vencidas: `oidc_payloads` (tiene índice por `expires_at`, `migrations/1795798773003_oidc-payloads.sql:23`),
  `signup_challenges`, `password_recovery_tokens` (índice de AUT-29), `login_throttle` (sin índice por `tat`) y
  `sso_sessions` terminadas. AUT-16 dejó además filas huérfanas inservibles de la carrera de refresh (`AUT-16.md:188`).
- Los refresh consumidos se guardan como "tombstone" para detectar reuse hasta que vence su familia (8 h absolutas,
  `ttl.RefreshToken`, `src/oidc/index.ts:353`): su `expires_at` ya lo refleja.

## 📜 Contrato

Config nueva (`loadConfig`, `.env.example`, `ops/staging/generate-env.ts`):

| Variable | Regla | Default |
|---|---|---|
| `PII_HASH_KEY` | Obligatoria, ≥ 43 caracteres base64url (como `SIGNUP_CODE_KEY`); secreta | — |
| `AUDIT_RETENTION_DAYS` | Entero 7-730 | **90** |
| `CLEANUP_INTERVAL_S` | Entero 0-86400; `0` apaga la limpieza en proceso | `3600` |

CLI: `pnpm ops:cleanup` (`src/cli/cleanup.ts`, una corrida, imprime conteos por tabla) — también en la imagen.

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **`createPiiHasher(key)`** en `src/identity/pii-hash.ts`: `email(raw): Buffer` = HMAC-SHA256(key, `'email\0' + normalizeEmail(raw)`), `auditEmail(raw): string \| null` = el mismo en hex con la regla de forma de hoy, `ip(raw): Buffer` = HMAC-SHA256(key, `'ip\0' + ipKey(raw)`). Se crea una vez en `buildApp` y se inyecta a las rutas de login, registro, recuperación y a los servicios que auditan; `emailDigest` y `auditEmailHash` se borran (el compilador encuentra todos los llamadores). Prefijos de dominio para que un digest de email nunca coincida con uno de IP. | Un HMAC con clave fuera de la base no se puede revertir con una lista precomputada; inyectado (no global) se testea con claves distintas. |
| D2 | **Transición:** las filas viejas de `login_throttle` quedan con claves que nadie vuelve a consultar (los frenos arrancan de cero tras el deploy; la limpieza las borra por `tat`). Los `emailHash` viejos de `audit_events` dejan de correlacionar con los nuevos: se acepta y se documenta en el CHANGELOG; la retención los borra. Sin backfill (no se puede: no tenemos los emails de los intentos fallidos). | Expand sin contract: nada que migrar. |
| D3 | **Retención:** borrar `audit_events WHERE occurred_at < now - AUDIT_RETENTION_DAYS` (default **90 días**, decidido). Sin auditar el borrado en la misma tabla (se loguea el conteo). | IP y `emailHash` son datos personales (AUT-8:154); 90 días cubren la investigación de un incidente reciente sin acumular datos personales sin plazo. |
| D4 | **Limpieza** (`src/ops/cleanup.ts`, `runCleanup(db, now, limits)`), por tabla y en lotes de 1000 (`DELETE … WHERE ctid IN (SELECT ctid … LIMIT 1000)`) hasta terminar o hasta 30 s: `oidc_payloads WHERE expires_at < now - 1 day`; `signup_challenges WHERE expires_at < now - 1 day`; `password_recovery_tokens WHERE expires_at < now - 1 day`; `login_throttle WHERE tat < now`; `sso_sessions WHERE coalesce(revoked_at, absolute_expires_at) < now - 30 days`; y la retención de D3. Log `cleanup.done` con conteos por tabla y duración. | Un día de gracia (más que el skew y que cualquier TTL vigente) asegura que un tombstone de refresh nunca se borra mientras su familia podría ser presentada. |
| D5 | **Scheduler en proceso:** con `CLEANUP_INTERVAL_S > 0`, `buildApp` agenda `runCleanup` (primera corrida a los 60 s del `listen`, después cada intervalo) sobre una conexión dedicada con `pg_try_advisory_lock(<constante>)`: si otra réplica lo tiene, se saltea. El timer usa `unref()` y se cancela en `onClose`; una corrida en curso termina su lote y suelta el lock. Errores → `warn` con `describeDbError`, nunca tumban el proceso. | Nada que acordarse de configurar en el host (un cron olvidado = tablas que crecen); el lock lo hace seguro con varias réplicas. |
| D6 | **Sin índices nuevos** (recorte de la crítica): `oidc_payloads (expires_at)` ya existe y `password_recovery_tokens (expires_at)` lo trae AUT-29; `login_throttle`, `signup_challenges`, `sso_sessions` y `audit_events` se recorren sin índice dedicado, lo que con los volúmenes del MVP y una corrida por intervalo es aceptable. Deuda **RECOMENDADO**: si `cleanup.done` muestra corridas largas, agregar los índices en un issue con migración. **`PII_HASH_KEY` en `src/cli/dev-keys.ts`** (`pnpm keys:dev` la imprime junto con las demás) y la nota de transición de D2 en `docs/CHANGELOG.md`. | Un issue sin migración se paraleliza sin pelear conteos de `migrate('down', N)`. |
| D7 | **Docs:** `docs/data-model-mvp.md` (digests con clave, retención, limpieza), `docs/architecture-mvp.md` (operación), `.env.example`, `CLAUDE.md`, `docs/CHANGELOG.md` (con la nota de D2), `docs/runbooks/deploy.md` si existe (`PII_HASH_KEY` es un secreto nuevo; rotarla reinicia los frenos y corta la correlación de auditoría). | — |

## 🚫 Fuera de alcance

- Device cookie y devolver el token de IP en un login correcto (deuda de AUTH-013 d7).
- Anonimizar `user_emails` o borrar cuentas (fuera del MVP por AUTH-MVP-001).
- Archivar la auditoría fuera de la base antes de borrarla (el espejo en el log de AUT-31 cumple ese rol si el host guarda logs).

## 🧱 Límites duros

- Sin dependencias nuevas. Sin migración.
- Ningún tombstone de refresh se borra antes de su `expires_at + 1 día`.
- La clave nunca se loguea; los errores de config nombran el campo.

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Tests en rojo:** `test/unit/pii-hash.test.ts` (D1), casos en `test/unit/config.test.ts`, `test/db/cleanup.test.ts` (D3,
   D4), `test/db/cleanup-scheduler.test.ts` (D5) y un caso unit de `generateDevKeys` que incluye `PII_HASH_KEY` con 43+ caracteres (D6). Los tests que comparan con
   `emailDigest` pasan a usar el hasher de test (`PII_HASH_KEY` en `test/helpers/config.ts`).
2. D1 y D2 (todos los llamadores), D3, D4, D5, D6.
3. D7. `pnpm typecheck`, `pnpm lint`, `pnpm test`.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | **Digests con clave.** Unit: el mismo email con la misma clave da el mismo digest; con otra clave, otro; `email('a@b.c')` ≠ `ip(…)` para cualquier entrada; `auditEmail('no es email')` → null. DB: tras un login fallido, la `key_hash` de `login_throttle` (`login_email` y `login_ip`) **no** es `sha256` del email ni de la IP y sí es el HMAC; el `emailHash` de `audit_events` es el HMAC en hex. Lo mismo en `signup_*` y `recovery_*`. | Dejar algún llamador con `createHash('sha256')` (por ejemplo, el freno de IP del registro). |
| AC2 | **Config.** Sin `PII_HASH_KEY` o con 42 caracteres → error en `/PII_HASH_KEY` sin el valor; `AUDIT_RETENTION_DAYS=6` o `731` → error; `CLEANUP_INTERVAL_S=0` → ok y sin timer. | — |
| AC3 | **Limpieza precisa.** Con filas a ambos lados de cada borde (por ejemplo, `oidc_payloads` vencido hace 25 h y hace 23 h, un `RefreshToken` consumido con `expires_at` en el futuro, `login_throttle` con `tat` pasado y futuro, una `sso_sessions` revocada hace 31 y hace 29 días, auditoría de 91 y 89 días con retención 90): `runCleanup` borra exactamente las del lado vencido y deja el resto; el refresh consumido sigue y un reuse posterior todavía se detecta (`auth.refresh.reuse_detected`). Con más de 1000 filas vencidas, las borra todas en varios lotes. | Borrar por `expires_at < now` sin gracia (se va el tombstone y el reuse deja de detectarse) o usar `<=` en la retención. |
| AC4 | **Scheduler prolijo.** Con `CLEANUP_INTERVAL_S=1` y reloj falso, la app corre la limpieza después del primer `listen`; `app.close()` resuelve, cancela el timer y no quedan queries después (sin handles abiertos en Vitest); un error de la base en la limpieza deja un `warn` y la app sigue respondiendo `/readyz`. | No cancelar el timer en `onClose`. |
| AC5 | Toda la suite previa sigue en verde (salvo los tests que usaban `emailDigest`, nombrados en Progreso). | — |

## ❓ Decisiones para Juan

- Ninguna. Tomadas por el orquestador (reversibles por entorno): retención de 90 días, scheduler en proceso con
  `pg_try_advisory_lock` (se queda aunque sin AC propio: con una sola réplica no hay carrera que probar).

## 🔎 Control del crítico

- **Vuelta 1 (Fable, 2026-12-10): APPROVED con mecánicos.** Aplicado: recorte 2 (sin migración `cleanup-indexes`; queda
  paralelizable), recorte 3 (el advisory lock se queda, sin su AC), `PII_HASH_KEY` en `dev-keys.ts` y nota en el CHANGELOG,
  y los 90 días quedan decididos (no pendientes de Juan).

## 📈 Progreso

- 2026-12-10: issue armado por el orquestador (Opus) a partir del triage de AUTH-013; vuelta 1 del crítico aplicada.
- 2026-12-10: implementado (sin commitear, a revisión): tests en rojo primero (`pii-hash`, `config`, `cleanup`, `cleanup-scheduler`, `pii-hash-db`), D1/D2 en todos los llamadores (login y registro), D3/D4 (`src/ops/cleanup.ts`), D5 (`src/ops/cleanup-scheduler.ts`), CLI `pnpm ops:cleanup`, D6 (`PII_HASH_KEY` en `dev-keys.ts`) y D7 (docs, CHANGELOG, CLAUDE.md, `.env.example`). Tests previos adaptados por AC5: `login-audit`, `login-throttle` y `signup-audit` (usaban SHA-256 del email), `oidc-harness` y `test/helpers/config.ts` (suman `PII_HASH_KEY`) y el `toEqual` de `config.test.ts`.

## Desvíos respecto del issue

- `password_recovery_tokens` (AUT-29) no existe todavía en esta rama: `runCleanup` no la limpia ni se tocaron los frenos `recovery_*`. Al mergear `dev` con AUT-29 hay que sumar esa tabla a `CLEANUP_TABLES`/`WHERE` y pasar sus digests a `pii`.
- `ops/staging/generate-env.ts` y `docs/runbooks/deploy.md` no existen en la rama: no se tocaron (el secreto nuevo queda documentado en `.env.example`, CHANGELOG y arquitectura). No hay Dockerfile: "también en la imagen" no aplica todavía.
- AC4: en vez de un reloj falso, la primera corrida tiene un retardo inyectable (`AppDeps.cleanup.firstRunDelayMs`, default 60 s) y los tests usan retardos cortos con timers reales.
- `runCleanup` no aborta ante el error de una tabla: lo acumula en `errors` y sigue con las demás; el scheduler loguea `cleanup.failed` (warn) si hay errores.
- Revisión de Opus: CHANGELOG sin NUL ni CRLF (`email + NUL` en texto); `runCleanup` acepta `signal` (se mira antes de cada tabla y lote) y `stop()` lo aborta antes de esperar la corrida; `cleanup.failed` lleva `durationMs`; test de cierre con retardo corto y otro con corrida en curso (lote de 1 fila).
- El harness de tests apaga la limpieza en proceso (`CLEANUP_INTERVAL_S=0`) salvo que el test la pida.
