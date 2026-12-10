import { defineConfig } from 'vitest/config';

// Tres projects (D2): `pnpm test` corre los tres. Solo `db` necesita PostgreSQL y es el
// único con globalSetup. El project `drill` (AUT-31 D8) NO entra en `pnpm test` (el script nombra los projects):
// corre con `pnpm test:drill` y lo suma `pnpm verify`.
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/unit/**/*.test.ts'] } },
      { test: { name: 'integration', include: ['test/integration/**/*.test.ts'] } },
      {
        test: {
          name: 'drill',
          include: ['ops/backup/drill.test.ts'],
          globalSetup: ['test/db/global-setup.ts'],
          fileParallelism: false,
          // Backup, restore y arranque de la app sobre Postgres en Docker (Windows): minutos, no segundos.
          testTimeout: 300_000,
          hookTimeout: 300_000,
        },
      },
      {
        test: {
          name: 'db',
          include: ['test/db/**/*.test.ts'],
          globalSetup: ['test/db/global-setup.ts'],
          fileParallelism: false,
          // CREATE/DROP DATABASE sobre Postgres en Docker (Windows) puede tardar varios segundos.
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
