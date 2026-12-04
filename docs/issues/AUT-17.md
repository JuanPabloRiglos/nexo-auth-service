# AUT-17 · URIs de vuelta después del logout (`post_logout_redirect_uris`) y flag `OIDC_LOGOUT_UI`

<!-- Issue detallado de la épica S2 "Sesión que dura y se cierra bien" (tarjeta AUT-9). No es una spec del pipeline.
Fecha: 2026-12-04 (partido tras la crítica de Fable: el cierre central pasó a AUT-20). Rama: feat/AUT-17-post-logout-uris,
sacada de `dev`. Decisión: ADR AUTH-011 d4. Orquestado por Opus; crítico Fable; implementa Codex; revisa Opus. -->

**Sprint:** S2 · **Lo implementa:** back-bd. Leé antes: `CLAUDE.md`, `AGENTS.md`, `docs/adr/AUTH-011-session-lifecycle.md`,
`docs/issues/AUT-5.md` (clients, seed) y `docs/issues/AUT-7.md` (D3 y D4: `home_url` y su seed, mismo estilo).
Estándares: `~/.claude/standards/database-architecture-standards.md` y `operability-standards.md` (config).
**Trazabilidad:** FR-08 · AUTH-011 d4 · decisión 2 de Juan (04/12): después del logout la persona vuelve a la app.
**Commits:** el implementador no commitea. Con la revisión aprobada, el orquestador commitea y mergea a `dev`.

**🔀 Orden de merge:** (AUT-16 ∥ **AUT-17**) → AUT-20 → (AUT-18 ∥ AUT-19). **No depende de nada.** Se trabaja **en
paralelo con AUT-16** (conflicto de una línea en el `ClientStore`). No cambia ningún comportamiento visible: el flag queda
en `library`, que es lo que hace el provider hoy.

---

## 🎯 Objetivo

Dejar listo lo que el logout central (AUT-20) necesita y que no tiene riesgo propio:

1. Que cada client tenga registradas sus **URIs de vuelta después del logout**, porque la persona vuelve a la app (decisión
   2 de Juan). Sin ellas, la librería rechaza cualquier `post_logout_redirect_uri`.
2. Un **flag de config** que elige quién muestra el logout. Así `dev` nunca queda con el logout roto entre el merge del
   Service (AUT-20) y el del Portal (AUP-14).

**Qué hay hoy (verificado):**

- No hay `post_logout_redirect_uris`: ni tabla (`migrations/1795798773002_oauth-clients.sql`) ni en el `ClientStore`
  (`src/oidc/adapter.ts:150-159`). La librería las valida con la misma regla que las redirect URIs
  (`lib/helpers/client_schema.js:630-633`) y las compara exacto (`lib/actions/end_session.js:70-73`).
- `rpInitiatedLogout` está prendido con las páginas por defecto de la librería (`src/oidc/index.ts:189`).
- El seed reconcilia las redirect URIs con `DELETE … <> ALL` e `INSERT` (`src/cli/seed-dev.ts:116-121`) y las valida con
  `checkRedirectUri` (`src/cli/seed-config.ts:51`).

## 📜 Contrato

- **Config:** `OIDC_LOGOUT_UI`, opcional, valores `library` (default). En este issue **solo** se acepta `library`:
  `portal` da error de config con el nombre del campo, nunca el valor, porque recién lo implementa AUT-20.
- **Seed:** `SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS`, opcional, separada por comas.
- **Discovery:** sin cambios (`end_session_endpoint` ya se publica).

## 🧭 Decisiones técnicas (tomadas)

| ID | Decisión | Por qué |
|----|----------|---------|
| D1 | **Migración nueva** `oauth-post-logout-redirect-uris`: tabla `oauth_post_logout_redirect_uris` (`id` uuidv7, `oauth_client_id` FK `ON DELETE CASCADE`, `post_logout_redirect_uri text NOT NULL`, `created_at`, UNIQUE (`oauth_client_id`, `post_logout_redirect_uri`)), espejo de `oauth_redirect_uris`. | Mismo modelo que las redirect URIs (AUT-5 D1): las URIs salen de la base, no de config. |
| D2 | El `ClientStore` las agrega como `post_logout_redirect_uris` (array, vacío si no hay) con una **subconsulta** `ARRAY(SELECT … ORDER BY …)`, no con un segundo `LEFT JOIN` (multiplicaría filas del `array_agg` de las redirect URIs). | Una sola query, sin duplicados. |
| D3 | **Seed:** default = el origen de la primera `SEED_CLIENT_REDIRECT_URIS` más `/` (hoy `http://localhost:5173/`). Vacía explícita → ninguna. Cada valor pasa `checkRedirectUri`. Se reconcilia como las redirect URIs. Error de config con el nombre del campo, nunca el valor. | Mismo criterio que `SEED_APP_HOME_URL` (AUT-7 D4): mismo origen que el callback ya registrado, sin abrir destinos nuevos. Brújula registra la URI real que use. |
| D4 | **Flag `OIDC_LOGOUT_UI`** en `src/shared/config.ts` (TypeBox, `Type.Optional(Type.Enum(['library']))` con default `library`) y en `config.oidc.logoutUi`. `createOidc` lo recibe pero en este issue no cambia nada: con `library`, `rpInitiatedLogout` sigue con las páginas por defecto. `.env.example` lo documenta. | Decisión del coordinador (I3): AUT-20 suma `portal`, se mergea con `library` y el paso a `portal` es un cambio de una línea en la tanda de AUP-14. |

## 🚫 Fuera de alcance

- El cierre central, `/v1/portal/logout`, `logoutSource` y la confirmación (AUT-20). Pantallas (AUP-14).
- API de administración de clients (S3).

## 🧱 Límites duros

- Migración nueva; no editar migraciones aplicadas. Sin dependencias nuevas.
- El comportamiento del logout no cambia en este issue.

## 🪜 Pasos (tests primero; cada paso cierra con su comando en verde)

1. **Unit en rojo:** `test/unit/seed-config.test.ts` (D3: default, vacía, varias, inválida con error sin el valor) y
   `test/unit/config.test.ts` (D4: default `library`, `portal` rechazado nombrando el campo).
2. **Migración D1** y su test en `test/db/` (UNIQUE, cascade al borrar el client, down).
3. **`ClientStore` D2** y test db: con una URI registrada, `GET /oidc/session/end?client_id=…&post_logout_redirect_uri=<registrada>`
   no da `post_logout_redirect_uri not registered`; con otra, sí.
4. **Seed D3** y `.env.example` (`SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS`, `OIDC_LOGOUT_UI`).
5. **Docs:** `docs/data-model-mvp.md` (tabla nueva), `docs/CHANGELOG.md`, `CLAUDE.md` (estado y config nueva).
6. `pnpm typecheck`, `pnpm lint`, `pnpm test` en verde.

## 🧪 Criterios de aceptación

| ID | Dado / cuando / entonces | La mutación que lo tiene que romper |
|----|--------------------------|-------------------------------------|
| AC1 | La tabla existe con UNIQUE y cascade; el down la borra. | Sin `ON DELETE CASCADE`. |
| AC2 | Con `http://localhost:5173/` registrada, el GET de end_session con esa URI pasa la validación; con `https://evil.example.com/` da error de la librería. Un client con 2 redirect URIs y 2 URIs de vuelta expone exactamente 2 de cada una (sin duplicados). | Segundo `LEFT JOIN` en el `ClientStore` (duplica); no exponer la lista. |
| AC3 | El seed sin la variable registra el origen de la primera redirect URI con `/`; vacía, ninguna; con una inválida, error que nombra `SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS` sin el valor; correr el seed dos veces con valores distintos deja solo los últimos. | No reconciliar (quedan las viejas). |
| AC4 | **Un único unit** afirma el default: `OIDC_LOGOUT_UI` ausente → `library` (es el que se cambia al pasar a `portal`). Otro unit: `portal` u otro valor → error que nombra el campo. Los tests db que dependen del modo levantan el stack con `OIDC_LOGOUT_UI=library` **explícito**; ninguno se apoya en que la variable falte. Toda la suite previa sigue en verde (el logout de la librería y `AUT-6-AC4` no cambian). | Aceptar `portal` sin implementación. |

## 📎 Obligaciones para otras tarjetas

- **AUT-20:** suma `portal` al enum de D4 e implementa ese modo.
- **Brújula:** registra su URI de vuelta (en dev, por `SEED_CLIENT_POST_LOGOUT_REDIRECT_URIS`).

## ❓ Decisiones para Juan

- Ninguna pendiente. "Después del logout vuelve a la app" la decidió Juan el 04/12.

## 📈 Progreso

- 2026-12-04: issue armado por el orquestador (Opus).
- 2026-12-04: v2 aprobada por Fable con correcciones: N1 (AC4, flag explícito en los tests y un único unit del default).
- 2026-12-04: crítica de Fable (CHANGES REQUIRED). AUT-17 se partió (I4): acá quedan URIs, seed, `ClientStore` y el flag
  (I3); el cierre central pasó a AUT-20.

- 2026-12-04: implementado (migración, `ClientStore`, seed, flag, docs); typecheck, lint y test en verde. Pendiente: revisión.

## Desvíos respecto del issue
- Los tests de migración `down N` de AUT-5/7/14/15 (`application-home-url`, `oidc-schema`, `signup-schema`) suben su cuenta en 1 por la migración nueva.
