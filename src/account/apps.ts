import type pg from 'pg';

import type { Queryable } from '../access/authorize-client.ts';
import { parseHomeUrl } from '../access/home-url.ts';
import { linkApplication } from '../access/link-application.ts';
import { recordAuditEvent } from '../audit/audit-events.ts';
import { clientSecret } from '../oauth/client-secret.ts';
import { transaction, type Db } from '../shared/db.ts';
import { generateClientId } from './client-id.ts';
import { MAX_OWNED_APPS } from './limits.ts';
import type { AppInput } from './validation.ts';

// AUT-24: alta y detalle de las apps propias de la consola.

// `AppDetail` del contrato menos `issuer`, que sale de la config y lo suma la ruta.
export type OwnedAppDetail = {
  clientId: string;
  name: string;
  status: 'active' | 'paused' | 'suspended';
  acceptsNewPeople: boolean;
  homeUrl: string | null;
  redirectUri: string;
  postLogoutRedirectUri: string | null;
  people: { total: number; blocked: number };
};

// D5: busca por `client_id` Y por dueño; si no es de la persona, `undefined` (el 404 no distingue).
export const getOwnedApp = async (db: Queryable, userId: string, clientId: string): Promise<OwnedAppDetail | undefined> => {
  const { rows } = await db.query<{
    client_id: string; name: string; status: OwnedAppDetail['status']; self_signup: boolean; home_url: string | null;
    redirect_uri: string | null; post_logout: string | null; total: string; blocked: string;
  }>(
    `SELECT c.client_id, a.name, a.status, a.self_signup, a.home_url,
            (SELECT redirect_uri FROM oauth_redirect_uris WHERE oauth_client_id = c.id ORDER BY created_at, id LIMIT 1) AS redirect_uri,
            (SELECT post_logout_redirect_uri FROM oauth_post_logout_redirect_uris WHERE oauth_client_id = c.id
              ORDER BY created_at, id LIMIT 1) AS post_logout,
            (SELECT count(*) FROM application_accesses aa WHERE aa.application_id = a.id) AS total,
            (SELECT count(*) FROM application_accesses aa JOIN memberships m ON m.id = aa.membership_id
              WHERE aa.application_id = a.id AND (aa.status <> 'active' OR m.status <> 'active')) AS blocked
       FROM oauth_clients c JOIN applications a ON a.id = c.application_id
      WHERE c.client_id = $1 AND a.owner_user_id = $2`,
    [clientId, userId],
  );
  const row = rows[0];
  if (!row) return undefined;
  // Las apps de la consola nacen con una `redirect_uri`: sin ella la fila está corrupta (no se oculta con un '').
  if (row.redirect_uri === null) throw new Error('owned app without redirect_uri');
  return {
    clientId: row.client_id,
    name: row.name,
    status: row.status,
    acceptsNewPeople: row.self_signup,
    homeUrl: parseHomeUrl(row.home_url),
    redirectUri: row.redirect_uri,
    postLogoutRedirectUri: row.post_logout,
    people: { total: Number(row.total), blocked: Number(row.blocked) },
  };
};

export type CreateOwnedAppResult =
  | { ok: true; app: OwnedAppDetail; secret: string }
  | { ok: false; reason: 'EMAIL_NOT_VERIFIED' | 'APP_LIMIT_REACHED' };

const CLIENT_ID_ATTEMPTS = 3;

// 23505 sobre `oauth_clients_client_id_key`: el `client_id` ya existe (otro sufijo lo resuelve).
const isClientIdCollision = (error: unknown): boolean => {
  const e = error as { code?: string; constraint?: string };
  return e.code === '23505' && e.constraint === 'oauth_clients_client_id_key';
};

// D3: todo el alta es UNA transacción. El `FOR NO KEY UPDATE` del user serializa el tope (dos altas simultáneas de la misma
// persona no pasan las dos). El secreto sale solo en el resultado: nunca va a la auditoría ni a un log.
export const createOwnedApp = async (
  db: Db,
  params: { userId: string; input: AppInput; now: Date; requestId: string; ip: string | null },
): Promise<CreateOwnedAppResult> => {
  const { userId, input, now, requestId, ip } = params;
  return transaction(db, async (client: pg.PoolClient): Promise<CreateOwnedAppResult> => {
    await client.query('SELECT status FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
    const verified = await client.query(
      'SELECT 1 FROM user_emails WHERE user_id = $1 AND is_primary AND verified_at IS NOT NULL',
      [userId],
    );
    if (verified.rowCount === 0) return { ok: false, reason: 'EMAIL_NOT_VERIFIED' };
    const owned = await client.query<{ n: string }>('SELECT count(*) AS n FROM applications WHERE owner_user_id = $1', [userId]);
    if (Number(owned.rows[0]?.n) >= MAX_OWNED_APPS) return { ok: false, reason: 'APP_LIMIT_REACHED' };

    const tenant = await client.query<{ id: string }>('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [input.name]);
    const tenantId = tenant.rows[0]?.id as string;

    const secret = clientSecret.generate();
    let clientId = '';
    let oauthClientId = '';
    let applicationId = '';
    for (let attempt = 1; ; attempt++) {
      clientId = generateClientId(input.name);
      await client.query('SAVEPOINT alta_app');
      try {
        const app = await client.query<{ id: string }>(
          `INSERT INTO applications (tenant_id, slug, name, home_url, self_signup, owner_user_id)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [tenantId, clientId, input.name, input.homeUrl, input.acceptsNewPeople, userId],
        );
        applicationId = app.rows[0]?.id as string;
        const oauth = await client.query<{ id: string }>(
          `INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash)
           VALUES ($1, $2, 'confidential', $3) RETURNING id`,
          [applicationId, clientId, clientSecret.hash(secret)],
        );
        oauthClientId = oauth.rows[0]?.id as string;
        await client.query('RELEASE SAVEPOINT alta_app');
        break;
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT alta_app');
        if (!isClientIdCollision(error) || attempt >= CLIENT_ID_ATTEMPTS) throw error;
      }
    }

    await client.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [oauthClientId, input.redirectUri]);
    await client.query(
      'INSERT INTO oauth_post_logout_redirect_uris (oauth_client_id, post_logout_redirect_uri) VALUES ($1, $2)',
      [oauthClientId, input.postLogoutRedirectUri],
    );
    // El dueño entra a su propia app: Membership y acceso activos en el Tenant nuevo.
    await linkApplication(client, userId, { tenantId, applicationId });
    await recordAuditEvent(
      client,
      { action: 'app.created', actorUserId: userId, tenantId, requestId, ip, metadata: { clientId, via: 'console' } },
      now,
    );
    const app = await getOwnedApp(client, userId, clientId);
    return { ok: true, app: app as OwnedAppDetail, secret };
  });
};
