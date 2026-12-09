import { randomBytes } from 'node:crypto';

import type pg from 'pg';

import { clientSecret } from '../oauth/client-secret.ts';
import { transaction, type Db } from '../shared/db.ts';

// AUT-23 D2 (AUTH-012 d6): el client reservado por el que la persona entra a "Tu cuenta NEXO".
export type AccountClientResult = 'created' | 'updated' | 'unchanged';

export type AccountClientParams = { clientId: string; issuerOrigin: string };

// Serializa corridas simultáneas de `account:setup` (el seed y la CLI pueden coincidir).
const ACCOUNT_SETUP_LOCK_KEY = 5_100_023;

export const accountCallbackUri = (issuerOrigin: string): string => `${issuerOrigin}/v1/portal/account/callback`;
export const accountPostLogoutUri = (issuerOrigin: string): string => `${issuerOrigin}/sesion-cerrada`;

// Deja la tabla de URIs con exactamente `desired` (una sola). Devuelve si cambió algo.
const reconcileUris = async (
  client: pg.PoolClient, table: 'oauth_redirect_uris' | 'oauth_post_logout_redirect_uris',
  column: 'redirect_uri' | 'post_logout_redirect_uri', oauthClientId: string, desired: string,
): Promise<boolean> => {
  const removed = await client.query(
    `DELETE FROM ${table} WHERE oauth_client_id = $1 AND ${column} <> $2`, [oauthClientId, desired],
  );
  const added = await client.query(
    `INSERT INTO ${table} (oauth_client_id, ${column}) VALUES ($1, $2)
     ON CONFLICT (oauth_client_id, ${column}) DO NOTHING`, [oauthClientId, desired],
  );
  return (removed.rowCount ?? 0) > 0 || (added.rowCount ?? 0) > 0;
};

// El `client_id` configurado ya existe pero es de otra app: no se toca nada (no se pisan las URIs de una app ajena).
export class AccountClientConflictError extends Error {
  constructor() {
    super('account client conflict: the configured client id belongs to another application');
    this.name = 'AccountClientConflictError';
  }
}

// Idempotente y en una transacción. Si el client no existe crea Tenant "NEXO", Application `cuenta` (abierta, sin
// dueño, `first_party`) y un client confidencial cuyo secreto son 32 bytes aleatorios que se descartan: nadie lo conoce, así que el
// `code` de su callback no se puede canjear. Si existe, solo reconcilia las dos URIs con el origen del issuer.
export const ensureAccountClient = async (db: Db, params: AccountClientParams): Promise<AccountClientResult> => {
  const { clientId, issuerOrigin } = params;
  return transaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [ACCOUNT_SETUP_LOCK_KEY]);
    const found = await client.query<{ id: string; slug: string; owner_user_id: string | null; first_party: boolean }>(
      `SELECT c.id, a.slug, a.owner_user_id, a.first_party FROM oauth_clients c JOIN applications a ON a.id = c.application_id
        WHERE c.client_id = $1 FOR UPDATE OF c`, [clientId],
    );
    const existing = found.rows[0];
    if (existing) {
      if (existing.slug !== 'cuenta' || existing.owner_user_id !== null) throw new AccountClientConflictError();
      const redirect = await reconcileUris(client, 'oauth_redirect_uris', 'redirect_uri', existing.id, accountCallbackUri(issuerOrigin));
      const logout = await reconcileUris(
        client, 'oauth_post_logout_redirect_uris', 'post_logout_redirect_uri', existing.id, accountPostLogoutUri(issuerOrigin),
      );
      // AUT-28 D2: la marca se repara también en una base donde `account:setup` corrió antes de la migración.
      const marked = !existing.first_party
        && ((await client.query('UPDATE applications SET first_party = true WHERE id = (SELECT application_id FROM oauth_clients WHERE id = $1)', [existing.id])).rowCount ?? 0) > 0;
      return redirect || logout || marked ? 'updated' : 'unchanged';
    }
    const tenant = await client.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('NEXO') RETURNING id");
    const tenantId = tenant.rows[0]!.id;
    const app = await client.query<{ id: string }>(
      `INSERT INTO applications (tenant_id, slug, name, self_signup, home_url, owner_user_id, first_party)
       VALUES ($1, 'cuenta', 'Tu cuenta NEXO', true, $2, NULL, true) RETURNING id`,
      [tenantId, `${issuerOrigin}/cuenta`],
    );
    const oauth = await client.query<{ id: string }>(
      `INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash)
       VALUES ($1, $2, 'confidential', $3) RETURNING id`,
      [app.rows[0]!.id, clientId, clientSecret.hash(randomBytes(32).toString('base64url'))],
    );
    await reconcileUris(client, 'oauth_redirect_uris', 'redirect_uri', oauth.rows[0]!.id, accountCallbackUri(issuerOrigin));
    await reconcileUris(
      client, 'oauth_post_logout_redirect_uris', 'post_logout_redirect_uri', oauth.rows[0]!.id, accountPostLogoutUri(issuerOrigin),
    );
    return 'created';
  });
};
