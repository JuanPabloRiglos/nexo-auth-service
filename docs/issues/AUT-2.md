# AUT-2 · Elegir la librería de login (OIDC) con una prueba real

**Tarjeta:** Brújula AUT-2 (borrador: SPIKE-01 en `planificacion/auth-sprints-tarjetas.md`) · **Agente:** back-bd (tests primero)
**Trazabilidad:** AUTH-009 §3 y §6 · GATE AUTH-SPIKE-001 (AUTH-MVP-001:79) · FR-06, FR-07, FR-08, FR-11, FR-13 · AC3, AC4, AC5, AC6, AC8, AC10 · `docs/testing.md` "Gates del spike OIDC".

## 1. Objetivo

Probar con un prototipo descartable que `oidc-provider` cubre Code + PKCE S256, refresh con rotación y reuse detection, revocación y redirect exacto sobre Node 24 + Fastify + PostgreSQL, y registrar la elección con su motivo.
El resultado (AUTH-SPIKE-001) destraba AUTH-009 §3 ("la elección exacta queda condicionada a AUTH-SPIKE-001") y las tarjetas que dependen de SPIKE-01 (BASE-02, HU-02).

## 2. Alcance

**Adentro**
- Prototipo aislado en `spikes/oidc/` con su propio `package.json` (`private`, `type: module`, `"engines": { "node": ">=24" }`, versiones exactas sin `^`), lockfile propio e instalación con `pnpm install --ignore-workspace`.
- Candidata única a prototipar: `oidc-provider` (panva) `9.15.1` (npm, 2026-11-20). Solo la línea v9.x tiene soporte. Es OpenID Certified (Basic, Config, RP-Initiated y Back-Channel Logout, FAPI), implementa PKCE (RFC 7636), revocación (RFC 7009) y resource indicators (RFC 8707). Está hecha sobre Koa y se monta en Fastify con `@fastify/middie`.
- **Better Auth descartada de entrada:** `@better-auth/oauth-provider` 1.7.28 tiene como peerDependencies `better-auth` y `@better-auth/core`, o sea que es un plugin de un framework que se adueña de users, sessions y credentials. Eso choca con el modelo propio (`data-model-mvp.md`, AUTH-007/008) y con FR-04 (Argon2id). No se prototipa ni se evalúa en papel.
- Un cliente de prueba hace de BFF confidencial (AUTH-009 §4) con `openid-client` (panva), solo dentro del spike.
- Storage de la librería en PostgreSQL real (NFR-02; `testing.md`: "no SQLite como sustituto"), en un contenedor propio del spike en el puerto `55432`.

**Fuera de alcance**
- Tocar cualquier cosa fuera de `spikes/oidc/` y `docs/spikes/`. En paralelo, otro agente arma el esqueleto del servicio en la raíz (`src/`, `package.json`).
- Users, invitaciones, password, Membership y ApplicationAccess reales: el login usa una cuenta fija y el estado (suspendido / con acceso) sale de una tabla mínima del spike.
- Portal Astro, reverse proxy y cookies del origen público (eso es BASE-02). Las rutas del Portal se prueban solo como rutas Fastify (Q14).
- Schema final, migraciones productivas y código reutilizable: todo `spikes/oidc/` es descartable.
- Editar AUTH-009, la spec o los contratos: solo se proponen los cambios en el entregable.
- Commits: el implementador deja todo en el árbol de trabajo de `feat/S0-cimientos` y avisa. Commitea Juan (ver D6).

## 3. Preguntas y gate

Cada pregunta tiene uno o más tests Vitest con su ID en el nombre (`Q6 ...`), contra el provider montado en Fastify y PostgreSQL real. No se mockean ni el provider ni la DB. El reloj solo puede falsearse con `vi.useFakeTimers({ toFake: ['Date'] })`. Las demoras van en hooks públicos async, nunca con `sleep`.

**Regla del gate (derivada de AUTH-MVP-001:79): el gate pasa si Q1–Q9 y Q11–Q13 están en verde. Q10, Q14 y Q15 se documentan con su resultado. Un test en rojo de la primera lista es fallo de gate.** Si para poner un test en verde hace falta parchear o importar internals de la librería, cuenta como rojo.

| ID | Pregunta | Cómo se prueba | Fuente |
|---|---|---|---|
| Q1 | ¿Login completo Code + PKCE S256 desde un BFF confidencial, con access token por audience? | Config: `features.resourceIndicators` con un resource server de prueba y `accessTokenFormat: 'jwt'` (el default es opaco). Test: authorize S256 → interacción → login → code → token (`client_secret` + verifier). Se verifican `iss`/`aud`/`exp` del ID token, y en el access token que `aud` sea igual al resource pedido. Un `resource` no permitido se rechaza (`invalid_target`). | FR-06, FR-11, AC5 |
| Q2 | ¿El canje del code es estricto? | Tests: (a) authorize sin challenge falla, también para el cliente confidencial; con `plain` falla. (b) Downgrade: challenge en authorize y token sin `code_verifier` da `invalid_grant`. (c) Verifier incorrecto da `invalid_grant`. (d) Replay del code da `invalid_grant` y revoca los tokens del primer canje. (e) `client_secret` incorrecto da `invalid_client`. (f) Un code emitido para el client A y canjeado por B da `invalid_grant`. | FR-06, AC6 |
| Q3 | ¿Redirect exacto, sin redirigir ante error? | Config: `allowOmittingSingleRegisteredRedirectUri: false`. Se apaga porque viene en `true` y AUTH-MVP-001 exige "redirect exacta" en FR-06 y NFR-01. Tests: redirect no registrado, con query extra, con trailing slash o con otro puerto da error mostrado por el provider, sin `Location` hacia esa URL y sin code emitido. `redirect_uri` omitido en authorize falla. Omitido en token cuando se envió en authorize da `invalid_grant`. | FR-06, AC6, NFR-01 |
| Q4 | ¿Refresh con rotación? | Config: `rotateRefreshToken: true` explícito. Test: el refresh devuelve un refresh token nuevo y el anterior deja de servir. | FR-07 |
| Q5 | ¿El reuse de un refresh ya rotado revoca la familia? | Test: se usa el refresh viejo después de rotar; falla y el hijo también queda revocado. | FR-07, AC8 |
| Q6 | ¿Dos refresh concurrentes dejan un solo descendiente? | Barrera determinista en `adapter.find` del modelo RefreshToken: las dos requests leen `consumed=false` antes de que ninguna siga (`testing.md:39`). El provider ignora el retorno de `consume()`, así que el adapter tiene que hacer el consume atómico (`UPDATE ... WHERE consumed_at IS NULL RETURNING`) y tirar un error si no consumió, revocando el grant (`revokeByGrantId`). Se afirma que hay exactamente un 200 y que la otra request recibe un error OAuth: anotar cuál (se busca `invalid_grant`, no `server_error`). El estado final, según AC8, es que la familia queda revocada, incluido el hijo de la request ganadora: su refresh siguiente falla. | FR-07, AC8 |
| Q7 | ¿Revocación? | Tests: (a) `POST` al revocation endpoint con el refresh hace fallar el refresh siguiente. (b) Revocar el grant por código, que es lo que haría el logout central, bloquea el refresh y el code exchange pendiente. (c) El access token ya emitido sigue verificando hasta `exp`. | FR-08, AC10 |
| Q8 | ¿Se revalida el estado al emitir el code, al canjearlo y en cada refresh? | Tests: (a) un usuario sin ApplicationAccess no recibe code (AC3); (b) suspender entre la emisión del code y el exchange impide emitir tokens (AC4); (c) suspender entre dos refresh hace que el segundo falle (FR-07). Documentar qué hook público se usa en cada caso (p. ej. `loadExistingGrant`, `findAccount`, la policy de interacción). | FR-06, FR-07, AC3, AC4 |
| Q9 | ¿`exp` queda atado al instante de la decisión? | En `oidc-provider`, `exp` sale de `epochTime() + ttl` en `save()` y no hay reloj inyectable. Test: `useFakeTimers` solo sobre Date; se registra `t_decision`; un hook público async (`extraTokenClaims` o `adapter.upsert`, documentar cuál corre antes del cálculo) avanza Date 20 s. `ttl.AccessToken` devuelve `300 - (ahora - t_decision)`. Se afirma `exp <= t_decision + 300` y se mide `iat - t_decision`; esa diferencia tiene que quedar acotada por la demora inyectada y documentarse. Si no se puede acotar, es fallo de gate (D5). | FR-06, AC4 |
| Q10 | ¿TTL y sesión a los defaults? | Tests con Date falseado: (a) access token de 300 s. (b) Sesión vencida, absoluta (8 h) o idle (30 min): el refresh falla, también con `offline_access`, que por default sobrevive a la sesión. Documentar la config o el hook que lo logra. La librería tiene un único `ttl.Session`, así que puede concluir que idle y absoluto quedan en nuestro código (`sso_sessions`). (c) Skew de 30 s en el consumidor (`openid-client`/`jose`, `clockTolerance` del verificador; el `clockTolerance` del provider no es esto): se acepta en `exp+30` y se rechaza en `exp+31`. | AUTH-009 §6, `testing.md` |
| Q11 | ¿JWKS con `kid` y rotación de keys? | Test: discovery y JWKS exponen `kid`. Con dos keys, un token firmado con la vieja sigue verificando y los nuevos salen con la nueva. | Gate, `testing.md` |
| Q12 | ¿Storage en PostgreSQL? | Adapter propio mínimo con `pg`, tabla única JSONB (`kind`, `id`, `payload`, `grant_id`, `uid`, `user_code`, `expires_at`, `consumed_at`). Test: se reinicia el proceso y el code y el refresh siguen siendo válidos. Anotar si hay un adapter de terceros mantenido. | Gate, NFR-02 |
| Q13 | ¿Monta en Fastify sin bypass? | Tests con `/oidc` montado vía `@fastify/middie` en Fastify 5: (a) un `onRequest` (rate limit / límite de body) corre antes de `/oidc/*` y puede cortar con 429 (`architecture-mvp.md:40`); (b) un error OIDC conserva su formato estándar y una ruta propia `/v1/...` conserva el envelope (FR-13); (c) el request ID llega al log. Anotar `proxy = true`. | FR-13, gate |
| Q14 | ¿Cómo continúa la interacción el Portal? | Con las rutas exactas de `mvp-contracts.md:29-30`, `GET /v1/portal/interactions/{interactionId}` y `POST /v1/portal/sessions`. La cookie `_interaction` toma el path de la URL de interacción y en esas rutas no llega. Hay que probar una de dos salidas: override del path en `cookies.short`, o resolver por el `interactionId` del body (`provider.Interaction.find`) y terminar con `interactionFinished`. Si ninguna sirve tal cual, el entregable propone el cambio de contrato. | `architecture-mvp.md`, BASE-02 |
| Q15 | ¿Mantenimiento y advisories? | Script: `pnpm audit --prod` y revisión del GitHub Advisory Database del paquete. Anotar la cadencia de releases de los últimos 12 meses, la cantidad de maintainers, si la librería tiene una suite de tests propia que corre en CI y su estado de certificación y conformance. | Gate, `testing.md` |

## 4. Pasos (tests primero)

1. Crear `spikes/oidc/`: `package.json`, `tsconfig.json`, `vitest.config.ts`, `docker-compose.yml` (PostgreSQL en `55432`) y un `README.md` que explique cómo correrlo. No se commitea nada.
2. Escribir **primero** los tests de Q1–Q3 (en rojo). Un `test/helpers` arranca Fastify en un puerto libre, crea las tablas del spike y simula el BFF con `openid-client`.
3. Lo mínimo para ponerlos en verde: provider en `/oidc`, un client confidencial con un redirect exacto, PKCE obligatorio, `resourceIndicators` con JWT, una cuenta fija y la ruta de interacción.
4. Test de Q12 y después el adapter PostgreSQL, que reemplaza el storage en memoria.
5. Tests de Q4–Q8 y después la config y los hooks. Q6 va con la barrera en `find`.
6. Tests de Q9–Q11 con Date falseado.
7. Q13–Q15.
8. Entregable (sección 5), con la tabla por Q y el nombre de cada test como evidencia.

Si un test de la lista del gate (sección 3) queda en rojo sin salida razonable, se frena y se reporta antes de seguir. No se maquilla.

## 5. Entregable

`docs/spikes/AUTH-SPIKE-001.md` (D6) con:
- **Elección**: librería, versión exacta, adapter y motivo; Better Auth descartada y por qué.
- **Resultado del gate** según la regla de la sección 3, y una matriz Q1–Q15 que diga para cada una si es soportado, soportado con config/hook o no soportado, con el test que la prueba.
- **Evidencia**: salida resumida de `pnpm test`, versiones de Node y de PostgreSQL, fecha.
- **Limitaciones y riesgos**: maintainer único, Koa dentro de Fastify, el adapter propio, qué parte de FR-07 y de la sesión (Q10) queda en nuestro código.
- **Impacto en otros docs**: el mapeo de los modelos de la librería (Session, Grant, AuthorizationCode, RefreshToken) contra `sso_sessions`, `oauth_authorizations`, `refresh_token_families` y `refresh_tokens` de `data-model-mvp.md`, y el cambio de contrato de Q14 si hace falta.
- **Propuesta para AUTH-009**, sin editarlo: completar §3 con la librería y la versión, sacar "biblioteca/versión OIDC" de "Fuera de esta decisión" y pasarlo a ACORDADO si el gate pasó. Incluir el desvío menor de FR-06 sobre `iat` medido en Q9 (D5). Si falló, decir qué se replantea (D1).

## 6. Verificación

Desde `nexo-auth-service/spikes/oidc/`:

```bash
node --version                                     # v24.x
pnpm install --ignore-workspace --frozen-lockfile
docker compose up -d --wait                        # PostgreSQL del spike en 55432
pnpm test                                          # gate: Q1-Q9 y Q11-Q13 en verde
pnpm test -t "Q6"                                  # barrera determinista: un 200 y un error OAuth
pnpm audit --prod                                  # Q15
docker compose down -v
```

Desde la raíz del repo:

```bash
git status --short -- spikes docs/spikes           # solo spikes/oidc/ y docs/spikes/AUTH-SPIKE-001.md
```

Hecho cuando el gate tiene un resultado claro (pasa o falla, según la regla de la sección 3), el entregable existe, el árbol quedó sin commitear en `feat/S0-cimientos` y Juan lo aprueba.

## 7. Decisiones de Juan (cerradas, 2026-11-27)

Las transmitió la sesión principal. Para cada una queda lo decidido y su porqué.

- **D1, cerrada. Si `oidc-provider` falla el gate:** se decide con el resultado en la mano. Si el rojo está en una garantía de seguridad (Q5, Q6, Q8, Q9), se reabre AUTH-009 hacia un servidor OIDC externo que delega login y consent a una UI propia (p. ej. Ory Hydra). Si está en algo de integración (Q13), se ajusta el contrato. Nunca protocolo propio (AUTH-MVP-001:79).
- **D2, cerrada. Storage:** adapter JSONB genérico con consume atómico, más un documento con el mapeo a las tablas de `data-model-mvp.md`. El spike prueba la garantía; el schema relacional es de la implementación.
- **D3, cerrada. Maintainer único:** se acepta, con versión fija y lockfile (AUTH-009, Consecuencias) y la librería detrás de un adaptador reemplazable (`architecture-mvp.md:24` y `:40`).
- **D4, cerrada. Timebox de 2 días:** si no alcanza, se recorta en este orden: Q14 y Q10 pasan a ser documentales, y Q12 se limita a AuthorizationCode, RefreshToken, Grant y Session. Q5, Q6, Q8 y Q9 no se recortan nunca.
- **D5, cerrada. `iat`/`exp`:** alcanza con `exp <= t_decision + 300` vía `ttl`, con `iat` igual al instante de firma. El test mide la diferencia `iat - t_decision` y la propuesta a AUTH-009 la documenta como desvío menor de FR-06. Si la diferencia no se puede acotar, es fallo de gate. El porqué: AC4 exige no extender `exp`, y los consumidores validan con `exp`, no con `iat + max-age`.
- **D6, cerrada. Entregable y rama:** el entregable es `docs/spikes/AUTH-SPIKE-001.md` más una propuesta de cambio a AUTH-009, sin ADR nuevo. Todo queda en `feat/S0-cimientos` y sin commits: commitea Juan. Además, no se arma el pipeline de specs en el repo hasta tener el MVP.

Prerrequisito confirmado: Docker está corriendo en la máquina de Juan.
