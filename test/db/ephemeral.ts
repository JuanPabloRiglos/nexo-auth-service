import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { runner } from 'node-pg-migrate';

import { testDatabaseUrl, withDatabase } from './helpers.ts';

// Directorio real de migraciones (no la fixture de AUT-1).
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));

export type EphemeralDb = {
  url: string;
  name: string;
  migrate: (direction: 'up' | 'down', count?: number) => Promise<void>;
  drop: () => Promise<void>;
};

// Crea una base efímera (nombre aleatorio) SIN migrar (AUT-30: readyz sobre un esquema atrasado, grants).
export const createEmptyDb = async (): Promise<EphemeralDb> => {
  const name = `auth_test_${randomBytes(6).toString('hex')}`;
  const url = withDatabase(testDatabaseUrl(), name);
  const admin = new pg.Client({ connectionString: withDatabase(testDatabaseUrl(), 'postgres') });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const migrate: EphemeralDb['migrate'] = async (direction, count) => {
    await runner({
      databaseUrl: url,
      dir: MIGRATIONS_DIR,
      direction,
      migrationsTable: 'pgmigrations',
      count: count ?? (direction === 'down' ? 1 : Infinity),
      // Como el default de la CLI: un solo NOW() para todo el `up`. Sin esto, un salto atrás del reloj de la VM de Docker
      // deja `run_on` desordenado y node-pg-migrate falla en `checkOrder`.
      singleTransaction: true,
      log: () => undefined,
    });
    // `run_on` sale de NOW() y el reloj de la VM de Docker retrocede: un salto ENTRE dos llamadas (up y down siguiente)
    // deja una fila antes que `identity` y checkOrder falla. Con todo en 'epoch' el orden lo define `id` (serial) y la
    // próxima migración registrada (NOW() > epoch) queda última. checkOrder sigue activo.
    const history = new pg.Client({ connectionString: url });
    await history.connect();
    try {
      await history.query("UPDATE pgmigrations SET run_on = 'epoch'");
    } finally {
      await history.end();
    }
  };
  const drop = async (): Promise<void> => {
    const cleanup = new pg.Client({ connectionString: withDatabase(testDatabaseUrl(), 'postgres') });
    await cleanup.connect();
    try {
      await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } finally {
      await cleanup.end();
    }
  };

  return { url, name, migrate, drop };
};

// Crea una base efímera y la migra hacia arriba con las migraciones reales.
export const createMigratedDb = async (): Promise<EphemeralDb> => {
  const db = await createEmptyDb();
  // Si la migración falla ya existe la base: se borra acá, porque quien llama no recibe el handle.
  try {
    await db.migrate('up');
  } catch (err) {
    await db.drop().catch(() => undefined);
    throw err;
  }
  return db;
};
