// Migraciones de una base restaurada contra las del código (AUT-31 D3.6).
import { readdirSync } from 'node:fs';

// Nombres de `migrations/*.sql` sin extensión, como los guarda node-pg-migrate.
export const listCodeMigrations = (dir: URL | string): string[] =>
  readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .map((file) => file.slice(0, -'.sql'.length))
    .sort();

// `unknown`: la base tiene migraciones que el código no conoce (backup de un código más nuevo: se aborta).
// `missing`: al código le sobran migraciones respecto de la base (se migra).
export const compareMigrations = (inDatabase: readonly string[], inCode: readonly string[]) => {
  const db = new Set(inDatabase);
  const code = new Set(inCode);
  return {
    unknown: inDatabase.filter((name) => !code.has(name)).sort(),
    missing: inCode.filter((name) => !db.has(name)).sort(),
  };
};
