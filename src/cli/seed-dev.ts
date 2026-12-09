import type pg from 'pg';

import { hashPassword } from '../identity/password.ts';
import { clientSecret } from '../oauth/client-secret.ts';
import { loadConfig, type AuthConfig, type Env } from '../shared/config.ts';
import { createPool, describeDbError, type Db } from '../shared/db.ts';
import { runAccountSetup } from './account-setup.ts';
import { loadSeedConfig, type SeedConfig } from './seed-config.ts';

// Fixture de desarrollo (AUT-5): deja en una base migrada un tenant, la application `brujula`
// con su OAuth client confidencial y un usuario activo. NO es el bootstrap one-shot del operador.

// Clave del advisory lock que serializa corridas concurrentes del seed.
export const SEED_LOCK_KEY = 5_100_005;

const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
// El seed espera el lock más que el statement_timeout de runtime (2 s).
const SEED_STATEMENT_TIMEOUT_MS = 30_000;

export type SeedLogger = { info(message: string): void; error(message: string): void };

export type RunSeedOptions = {
  env: Env;
  argv: readonly string[];
  createPool: (config: AuthConfig) => Db;
  stdout: { write(chunk: string): unknown };
  logger: SeedLogger;
};

// Conflicto con filas ajenas: el mensaje nombra tabla y columna, nunca valores.
class SeedConflictError extends Error {
  constructor(table: string, column: string, entity: string) {
    super(`seed conflict: ${table}.${column} belongs to another ${entity}`);
    this.name = 'SeedConflictError';
  }
}

type Summary = Record<string, string>;

type SeedResult = { summary: Summary; deliveredSecret?: string };

const seedInTransaction = async (
  client: pg.PoolClient,
  seed: SeedConfig,
  passwordHash: string,
  rotate: boolean,
): Promise<SeedResult> => {
  const summary: Summary = {};
  let deliveredSecret: string | undefined;

  await client.query('SELECT pg_advisory_xact_lock($1)', [SEED_LOCK_KEY]);

  // Tenant (clave: id fijo del entorno).
  const tenant = await client.query(
    'INSERT INTO tenants (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id',
    [seed.tenantId, seed.tenantName],
  );
  summary.tenant = tenant.rowCount === 1 ? 'created' : 'existing';

  // Application (clave: tenant + slug).
  const app = await client.query<{ id: string }>(
    `INSERT INTO applications (tenant_id, slug, name, self_signup, home_url, first_party) VALUES ($1, $2, $3, $4, $5, true)
     ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id`,
    [seed.tenantId, seed.appSlug, seed.appName, seed.selfSignup, seed.homeUrl],
  );
  let applicationId = app.rows[0]?.id;
  summary.application = applicationId ? 'created' : 'existing';
  if (!applicationId) {
    const found = await client.query<{ id: string }>(
      'SELECT id FROM applications WHERE tenant_id = $1 AND slug = $2',
      [seed.tenantId, seed.appSlug],
    );
    applicationId = found.rows[0]?.id as string;
    await client.query('UPDATE applications SET self_signup = $1, home_url = $2, first_party = true WHERE id = $3', [
      seed.selfSignup,
      seed.homeUrl,
      applicationId,
    ]);
  }
  // T3: audiencia de los access tokens de este client (no es secreto) para BRU-25.
  summary.resource = `urn:nexo:app:${applicationId}`;

  // OAuth client (clave: client_id global). Debe ser de la application del seed.
  const secret = clientSecret.generate();
  const secretHash = clientSecret.hash(secret);
  const client_ = await client.query<{ id: string }>(
    `INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash)
     VALUES ($1, $2, 'confidential', $3) ON CONFLICT (client_id) DO NOTHING RETURNING id`,
    [applicationId, seed.clientId, secretHash],
  );
  let oauthClientId = client_.rows[0]?.id;
  if (oauthClientId) {
    summary.oauth_client = 'created';
    deliveredSecret = secret;
  } else {
    const found = await client.query<{ id: string; application_id: string }>(
      'SELECT id, application_id FROM oauth_clients WHERE client_id = $1',
      [seed.clientId],
    );
    const row = found.rows[0];
    if (!row || row.application_id !== applicationId) {
      throw new SeedConflictError('oauth_clients', 'client_id', 'application');
    }
    oauthClientId = row.id;
    summary.oauth_client = 'existing';
    if (rotate) {
      await client.query('UPDATE oauth_clients SET secret_hash = $1, updated_at = now() WHERE id = $2', [
        secretHash,
        oauthClientId,
      ]);
      deliveredSecret = secret;
      summary.oauth_client_secret = 'rotated';
    }
  }

  // Redirect URIs: se reconcilian con el entorno (sobran se borran, faltan se crean).
  await client.query('DELETE FROM oauth_redirect_uris WHERE oauth_client_id = $1 AND redirect_uri <> ALL($2::text[])', [
    oauthClientId,
    seed.redirectUris,
  ]);
  const inserted = await client.query(
    `INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri)
     SELECT $1, uri FROM unnest($2::text[]) AS uri ON CONFLICT (oauth_client_id, redirect_uri) DO NOTHING`,
    [oauthClientId, seed.redirectUris],
  );
  summary.redirect_uris = `${inserted.rowCount ?? 0} created, ${seed.redirectUris.length - (inserted.rowCount ?? 0)} existing`;

  // Post-logout redirect URIs (AUT-17): misma reconciliación que las redirect URIs.
  await client.query(
    'DELETE FROM oauth_post_logout_redirect_uris WHERE oauth_client_id = $1 AND post_logout_redirect_uri <> ALL($2::text[])',
    [oauthClientId, seed.postLogoutRedirectUris],
  );
  const insertedLogout = await client.query(
    `INSERT INTO oauth_post_logout_redirect_uris (oauth_client_id, post_logout_redirect_uri)
     SELECT $1, uri FROM unnest($2::text[]) AS uri
     ON CONFLICT (oauth_client_id, post_logout_redirect_uri) DO NOTHING`,
    [oauthClientId, seed.postLogoutRedirectUris],
  );
  summary.post_logout_redirect_uris = `${insertedLogout.rowCount ?? 0} created, ${seed.postLogoutRedirectUris.length - (insertedLogout.rowCount ?? 0)} existing`;

  // User (clave: email normalizado). Un email ya tomado solo es "del seed" si ese user tiene
  // membership en el tenant del seed; si no, es de otro y se aborta.
  const emailRow = await client.query<{ user_id: string }>(
    'SELECT user_id FROM user_emails WHERE email_normalized = $1',
    [seed.userEmail],
  );
  let userId = emailRow.rows[0]?.user_id;
  if (userId) {
    const owned = await client.query('SELECT 1 FROM memberships WHERE tenant_id = $1 AND user_id = $2', [
      seed.tenantId,
      userId,
    ]);
    if (owned.rowCount === 0) throw new SeedConflictError('user_emails', 'email_normalized', 'user');
    summary.user = 'existing';
    // No se toca la credential de un user existente; solo se informa su estado real.
    const credential = await client.query(
      "SELECT 1 FROM credentials WHERE user_id = $1 AND kind = 'password' AND disabled_at IS NULL",
      [userId],
    );
    summary.credential = credential.rowCount === 0 ? 'missing (not created)' : 'existing';
  } else {
    const user = await client.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id');
    userId = user.rows[0]?.id as string;
    await client.query(
      'INSERT INTO user_emails (user_id, email_normalized, verified_at, is_primary) VALUES ($1, $2, now(), true)',
      [userId, seed.userEmail],
    );
    await client.query("INSERT INTO credentials (user_id, kind, secret_hash) VALUES ($1, 'password', $2)", [
      userId,
      passwordHash,
    ]);
    summary.user = 'created';
    summary.credential = 'created';
  }

  // Membership y access: se crean si faltan.
  const membership = await client.query<{ id: string }>(
    `INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2)
     ON CONFLICT (tenant_id, user_id) DO NOTHING RETURNING id`,
    [seed.tenantId, userId],
  );
  let membershipId = membership.rows[0]?.id;
  summary.membership = membershipId ? 'created' : 'existing';
  if (!membershipId) {
    const found = await client.query<{ id: string }>(
      'SELECT id FROM memberships WHERE tenant_id = $1 AND user_id = $2',
      [seed.tenantId, userId],
    );
    membershipId = found.rows[0]?.id as string;
  }

  const access = await client.query(
    `INSERT INTO application_accesses (tenant_id, membership_id, application_id) VALUES ($1, $2, $3)
     ON CONFLICT (membership_id, application_id) DO NOTHING`,
    [seed.tenantId, membershipId, applicationId],
  );
  summary.application_access = access.rowCount === 1 ? 'created' : 'existing';

  return deliveredSecret === undefined ? { summary } : { summary, deliveredSecret };
};

// Devuelve el código de salida; nunca lee `process.env` ni `process.argv` (los recibe).
export const runSeed = async (options: RunSeedOptions): Promise<number> => {
  const { env, argv, logger } = options;

  // Guardia (T6): solo desarrollo/test contra una base local. Sin override, para que no sea
  // una puerta trasera del bootstrap one-shot. Ocurre antes de crear el pool.
  if (env.NODE_ENV === 'production') {
    logger.error('seed refused: NODE_ENV=production is not allowed');
    return 1;
  }
  const appConfig = loadConfig(env);
  if (!appConfig.ok) {
    logger.error(`seed refused: invalid config: ${appConfig.errors.map((e) => `${e.path} ${e.reason}`).join('; ')}`);
    return 1;
  }
  // `pg` da prioridad a los parámetros `host`/`hostaddr` del query sobre el host de la URL:
  // se rechazan (también cubren sockets) y un host vacío no está en la lista.
  const dbUrl = new URL(appConfig.config.databaseUrl);
  const hasHostOverride = dbUrl.searchParams.has('host') || dbUrl.searchParams.has('hostaddr');
  if (hasHostOverride || !LOCAL_DB_HOSTS.has(dbUrl.hostname)) {
    logger.error('seed refused: DATABASE_URL must point to a local database (localhost, 127.0.0.1 or ::1)');
    return 1;
  }

  const seedConfig = loadSeedConfig(env);
  if (!seedConfig.ok) {
    logger.error(`seed refused: invalid config: ${seedConfig.errors.map((e) => `${e.path} ${e.reason}`).join('; ')}`);
    return 1;
  }
  const seed = seedConfig.config;
  const rotate = argv.includes('--rotate-client-secret');

  // El hash Argon2id es CPU: se calcula antes de abrir la transacción.
  const passwordHash = await hashPassword(seed.userPassword);

  const pool = options.createPool({ ...appConfig.config, dbStatementTimeoutMs: SEED_STATEMENT_TIMEOUT_MS });
  let client: pg.PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    let result: SeedResult;
    try {
      result = await seedInTransaction(client, seed, passwordHash, rotate);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
    for (const [entity, outcome] of Object.entries(result.summary)) logger.info(`${entity}: ${outcome}`);
    // Entrega única (T9): después del COMMIT y solo por stdout, nunca por el logger.
    if (result.deliveredSecret !== undefined) {
      options.stdout.write(`SEED_CLIENT_SECRET=${result.deliveredSecret}\n`);
    }
    return 0;
  } catch (err) {
    if (err instanceof SeedConflictError) {
      logger.error(err.message);
    } else {
      logger.error(`seed failed: ${JSON.stringify(describeDbError(err))}`);
    }
    return 1;
  } finally {
    client?.release();
    await pool.end();
  }
};

if (import.meta.main) {
  const logger = {
    info: (message: string) => void process.stderr.write(`${message}\n`),
    error: (message: string) => void process.stderr.write(`${message}\n`),
  };
  let code = await runSeed({ env: process.env, argv: process.argv.slice(2), createPool, stdout: process.stdout, logger });
  // AUT-23 D2: `pnpm db:seed` deja también creado el client de la consola. Va acá (no en `runSeed`) para que los
  // tests que arman un stack con `runSeed` no hereden una segunda Application.
  if (code === 0) {
    code = await runAccountSetup({
      env: process.env,
      createPool,
      stdout: { write: (chunk) => void process.stderr.write(chunk.replace(/^account client /, 'account client: ')) },
      stderr: process.stderr,
    });
  }
  process.exitCode = code;
}
