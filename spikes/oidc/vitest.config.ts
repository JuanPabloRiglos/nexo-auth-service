import { defineConfig } from 'vitest/config';

// Los tests comparten una unica PostgreSQL y relojes falseados: se corren en serie.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    globalSetup: ['test/helpers/global-setup.ts'],
  },
});
