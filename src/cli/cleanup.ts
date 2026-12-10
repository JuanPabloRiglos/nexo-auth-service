import { runCleanup } from '../ops/cleanup.ts';
import { createPool } from '../shared/db.ts';
import { loadConfig } from '../shared/config.ts';

// `pnpm ops:cleanup` (AUT-32 D4): una corrida de la limpieza; imprime los conteos por tabla. Sin lock: es manual.
const main = async (): Promise<number> => {
  const loaded = loadConfig(process.env);
  if (!loaded.ok) {
    process.stderr.write(`invalid config:\n${loaded.errors.map((e) => `  ${e.path}: ${e.reason}\n`).join('')}`);
    return 1;
  }
  const db = createPool(loaded.config);
  try {
    const result = await runCleanup(db, new Date(), { auditRetentionDays: loaded.config.auditRetentionDays });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.errors.length > 0 ? 1 : 0;
  } finally {
    await db.end();
  }
};

if (import.meta.main) process.exitCode = await main();
