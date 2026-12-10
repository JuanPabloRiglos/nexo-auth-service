import type pg from 'pg';

import { linkApplication } from '../access/link-application.ts';
import { recordAuditEvent } from '../audit/audit-events.ts';
import { revokeClientArtifacts } from '../oidc/revocation.ts';
import { transaction, type Db } from '../shared/db.ts';

// AUT-27 D1 (AUTH-012 d14, d17): lo que hace Root con las apps de otros, por CLI y sin pantalla. Cada función es UNA
// transacción que lockea la fila de la app (`FOR UPDATE OF a`); `assignOwner` antes lockea al user (orden global).
export type AppAdminParams = { clientId: string; now: Date; requestId: string };

export type AppAdminResult =
  | { outcome: 'suspended' | 'reactivated' }
  | { outcome: 'unchanged'; status: 'active' | 'paused' | 'suspended' }
  | { outcome: 'not_found' }
  // `reactivate` sobre una app que pausó su dueño: root no la reactiva por él.
  | { outcome: 'paused_by_owner' };

type LockedApp = { id: string; tenantId: string; status: 'active' | 'paused' | 'suspended' };

const lockApp = async (client: pg.PoolClient, clientId: string): Promise<LockedApp | undefined> => {
  const { rows } = await client.query<{ id: string; tenant_id: string; status: LockedApp['status'] }>(
    `SELECT a.id, a.tenant_id, a.status
       FROM applications a JOIN oauth_clients c ON c.application_id = a.id
      WHERE c.client_id = $1
        FOR UPDATE OF a`,
    [clientId],
  );
  const row = rows[0];
  return row && { id: row.id, tenantId: row.tenant_id, status: row.status };
};

const audit = (
  client: pg.PoolClient,
  action: 'app.suspended' | 'app.unsuspended' | 'app.owner_assigned',
  app: LockedApp,
  params: AppAdminParams,
  extra: { targetUserId?: string; previousOwnerUserId?: string | null } = {},
) =>
  recordAuditEvent(
    client,
    {
      action,
      actorUserId: null,
      tenantId: app.tenantId,
      requestId: params.requestId,
      ip: null,
      metadata: { clientId: params.clientId, ...extra, via: 'cli' },
    },
    params.now,
  );

// D2: suspender desde `active` o `paused`. `status` + borrado de artefactos del client cortan todo; `security_version`
// es hoy solo un contador.
export const suspendApp = (db: Db, params: AppAdminParams): Promise<AppAdminResult> =>
  transaction(db, async (client): Promise<AppAdminResult> => {
    const app = await lockApp(client, params.clientId);
    if (!app) return { outcome: 'not_found' };
    if (app.status === 'suspended') return { outcome: 'unchanged', status: 'suspended' };
    await client.query(
      "UPDATE applications SET status = 'suspended', security_version = security_version + 1, updated_at = $2 WHERE id = $1",
      [app.id, params.now],
    );
    await revokeClientArtifacts(client, { clientId: params.clientId });
    await audit(client, 'app.suspended', app, params);
    return { outcome: 'suspended' };
  });

// D2: reactivar solo desde `suspended`, siempre a `active` (no se guarda el estado previo). No revive nada.
export const reactivateApp = (db: Db, params: AppAdminParams): Promise<AppAdminResult> =>
  transaction(db, async (client): Promise<AppAdminResult> => {
    const app = await lockApp(client, params.clientId);
    if (!app) return { outcome: 'not_found' };
    if (app.status === 'paused') return { outcome: 'paused_by_owner' };
    if (app.status === 'active') return { outcome: 'unchanged', status: 'active' };
    await client.query("UPDATE applications SET status = 'active', updated_at = $2 WHERE id = $1", [app.id, params.now]);
    await audit(client, 'app.unsuspended', app, params);
    return { outcome: 'reactivated' };
  });

export type AssignOwnerParams = AppAdminParams & { userId: string; accountClientId: string };

export type AssignOwnerResult =
  | { outcome: 'assigned'; previousOwnerUserId: string | null }
  // El user está suspendido o su membership/acceso a esa app no está activo: no se asigna nada.
  | { outcome: 'user_not_active' }
  | { outcome: 'not_found' }
  | { outcome: 'user_not_found' }
  | { outcome: 'redirect_uris'; count: number }
  | { outcome: 'post_logout_uris'; count: number };

// D3: asigna (o reemplaza) el dueño. No mira el tope de 3 (acción de operador). Precondición de forma: la consola solo
// sabe editar UNA redirect y a lo sumo UNA post-logout; con más, el primer PATCH (AUT-25) borraría las demás.
export const assignOwner = (db: Db, params: AssignOwnerParams): Promise<AssignOwnerResult> =>
  transaction(db, async (client): Promise<AssignOwnerResult> => {
    if (params.clientId === params.accountClientId) return { outcome: 'not_found' };
    // Orden global: user antes que Application.
    const user = await client.query<{ status: string }>('SELECT status FROM users WHERE id = $1 FOR UPDATE', [params.userId]);
    if (user.rowCount !== 1) return { outcome: 'user_not_found' };
    if (user.rows[0]?.status !== 'active') return { outcome: 'user_not_active' };
    const app = await lockApp(client, params.clientId);
    if (!app) return { outcome: 'not_found' };
    const counts = await client.query<{ redirects: number; post_logouts: number }>(
      `SELECT (SELECT count(*)::int FROM oauth_redirect_uris r WHERE r.oauth_client_id = c.id) AS redirects,
              (SELECT count(*)::int FROM oauth_post_logout_redirect_uris p WHERE p.oauth_client_id = c.id) AS post_logouts
         FROM oauth_clients c WHERE c.client_id = $1`,
      [params.clientId],
    );
    const { redirects = 0, post_logouts: postLogouts = 0 } = counts.rows[0] ?? {};
    if (redirects !== 1) return { outcome: 'redirect_uris', count: redirects };
    if (postLogouts > 1) return { outcome: 'post_logout_uris', count: postLogouts };
    // Nunca queda un dueño sin acceso: una membership o un acceso existentes y no activos frenan antes de escribir.
    const blocked = await client.query(
      `SELECT 1 FROM memberships m LEFT JOIN application_accesses aa ON aa.membership_id = m.id AND aa.application_id = $3
        WHERE m.tenant_id = $1 AND m.user_id = $2 AND (m.status <> 'active' OR aa.status <> 'active')`,
      [app.tenantId, params.userId, app.id],
    );
    if (blocked.rowCount !== 0) return { outcome: 'user_not_active' };
    const previous = await client.query<{ owner_user_id: string | null }>('SELECT owner_user_id FROM applications WHERE id = $1', [app.id]);
    const previousOwnerUserId = previous.rows[0]?.owner_user_id ?? null;
    await client.query('UPDATE applications SET owner_user_id = $2, updated_at = $3 WHERE id = $1', [
      app.id,
      params.userId,
      params.now,
    ]);
    await linkApplication(client, params.userId, { tenantId: app.tenantId, applicationId: app.id });
    await audit(client, 'app.owner_assigned', app, params, { targetUserId: params.userId, previousOwnerUserId });
    return { outcome: 'assigned', previousOwnerUserId };
  });
