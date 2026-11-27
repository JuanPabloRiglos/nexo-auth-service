import { defineConfig } from 'vitest/config';

// Tres projects (D2): `pnpm test` corre los tres. Solo `db` necesita PostgreSQL y es el
// único con globalSetup.
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/unit/**/*.test.ts'] } },
      { test: { name: 'integration', include: ['test/integration/**/*.test.ts'] } },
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
