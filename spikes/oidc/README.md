# spikes/oidc — AUTH-SPIKE-001 (descartable)

Prototipo para elegir la libreria OIDC (AUT-2). Todo lo de esta carpeta es descartable: no es codigo del servicio.
Resultado y decision: `../../docs/spikes/AUTH-SPIKE-001.md`.

Corre solo (no entra al workspace, ni al tsconfig, ni al lint del servicio). PostgreSQL propio en `127.0.0.1:55432`.

```bash
node --version                                   # v24.x
pnpm install --ignore-workspace --frozen-lockfile
docker compose up -d --wait                      # PostgreSQL del spike en 55432
pnpm test                                        # un archivo por grupo: q1-q3, q4-q8, q9-q11, q12-q14
pnpm test -t "Q6"                                # barrera determinista
node scripts/q15-maintenance.mjs                 # Q15: releases, maintainers, audit, advisories
docker compose down -v
```

- `src/app.ts`: provider `oidc-provider` montado en Fastify con `@fastify/middie` + stand-in del Portal.
- `src/adapter.ts`: adapter PostgreSQL JSONB con consume atomico.
- `src/main.ts`: entrada como proceso real (Q12).
- `test/helpers/harness.ts`: Fastify en puerto libre, browser con cookie jar con path, BFF de prueba.
- El reloj solo se falsea con `vi.useFakeTimers({ toFake: ['Date'] })`; las demoras van en hooks async publicos.
