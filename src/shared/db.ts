import pg from 'pg';

import type { AuthConfig } from './config.ts';

export type Db = pg.Pool;

// Un único Pool por proceso. `statement_timeout` corta en el servidor y `query_timeout` en el
// cliente (un poco más), así una query colgada nunca bloquea un request indefinidamente.
// `connectionTimeoutMillis` acota la espera por una conexión cuando la DB no responde.
export const createPool = (config: AuthConfig): Db =>
  new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    statement_timeout: config.dbStatementTimeoutMs,
    query_timeout: config.dbStatementTimeoutMs + 500,
    connectionTimeoutMillis: 1000,
  });

// Subconjunto seguro de un error de pg para loguear. El error del pool y el de una query
// pueden traer el `client` entero (connectionParameters, socket): nunca se loguea el objeto.
// `pgCode` y no `code`: la clave `code` se censura en el logger (es la de OIDC).
export const describeDbError = (err: unknown): { name: string; message: string; pgCode?: string } => {
  if (!(err instanceof Error)) return { name: 'UnknownError', message: 'non-error thrown' };
  const code = (err as { code?: unknown }).code;
  return { name: err.name, message: err.message, ...(typeof code === 'string' ? { pgCode: code } : {}) };
};

// Una transacción en una conexión dedicada: COMMIT si `run` resuelve, ROLLBACK si lanza. Si el ROLLBACK
// falla se descarta la conexión en vez de devolverla al pool.
export const transaction = async <T>(db: Db, run: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
  const client = await db.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
};
