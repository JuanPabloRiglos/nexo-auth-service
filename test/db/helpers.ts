// URL base del project `db` y utilidades para bases efímeras. Sin la variable falla con un
// mensaje que dice cómo levantar la DB (no hay `skip` silencioso).
export const testDatabaseUrl = (): string => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      'Falta TEST_DATABASE_URL para el project db. Levantá Postgres con `pnpm db:up` y ' +
        'copiá `.env.example` a `.env` (o exportá TEST_DATABASE_URL).',
    );
  }
  return url;
};

export const withDatabase = (url: string, database: string): string => {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
};
