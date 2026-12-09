import type { Queryable } from '../access/authorize-client.ts';
import { parseHomeUrl } from '../access/home-url.ts';

// AUT-23 D6: consultas de la consola. Todas parten del `userId` de la sesión: no hay parámetro para pedir lo de otra persona.

export type AccountProfile = { name: string | null; email: string; emailVerified: boolean };
export type OwnedApp = {
  // `null`: app propia sin client (cuenta para el tope de apps igual).
  clientId: string | null; name: string; status: 'active' | 'paused' | 'suspended'; acceptsNewPeople: boolean; homeUrl: string | null;
};
export type UsedApp = { clientId: string; name: string; homeUrl: string | null };

export const getProfile = async (db: Queryable, userId: string): Promise<AccountProfile | undefined> => {
  const { rows } = await db.query<{ display_name: string | null; email: string; verified: boolean }>(
    `SELECT u.display_name, e.email_normalized AS email, e.verified_at IS NOT NULL AS verified
       FROM users u JOIN user_emails e ON e.user_id = u.id AND e.is_primary
      WHERE u.id = $1`,
    [userId],
  );
  const row = rows[0];
  return row ? { name: row.display_name, email: row.email, emailVerified: row.verified } : undefined;
};

// Apps con `owner_user_id` = la persona, en cualquier estado. `homeUrl` siempre revalidada.
export const listOwnedApps = async (db: Queryable, userId: string): Promise<OwnedApp[]> => {
  const { rows } = await db.query<{
    client_id: string | null; name: string; status: OwnedApp['status']; self_signup: boolean; home_url: string | null;
  }>(
    `SELECT c.client_id, a.name, a.status, a.self_signup, a.home_url
       FROM applications a
       LEFT JOIN LATERAL (SELECT client_id FROM oauth_clients WHERE application_id = a.id ORDER BY created_at, id LIMIT 1) c ON true
      WHERE a.owner_user_id = $1
      ORDER BY a.created_at, a.id`,
    [userId],
  );
  return rows.map((r) => ({
    clientId: r.client_id, name: r.name, status: r.status, acceptsNewPeople: r.self_signup, homeUrl: parseHomeUrl(r.home_url),
  }));
};

// "Apps donde entrás": acceso, Membership, app, client y tenant `active`, sin la app reservada de la consola.
export const listUsedApps = async (db: Queryable, userId: string, accountClientId: string): Promise<UsedApp[]> => {
  const { rows } = await db.query<{ client_id: string; name: string; home_url: string | null }>(
    `SELECT c.client_id, a.name, a.home_url
       FROM memberships m
       JOIN tenants t ON t.id = m.tenant_id
       JOIN application_accesses aa ON aa.membership_id = m.id AND aa.tenant_id = t.id
       JOIN applications a ON a.id = aa.application_id AND a.tenant_id = t.id
       JOIN LATERAL (SELECT client_id FROM oauth_clients WHERE application_id = a.id AND status = 'active'
                      ORDER BY created_at, id LIMIT 1) c ON true
      WHERE m.user_id = $1
        AND t.status = 'active' AND m.status = 'active' AND aa.status = 'active' AND a.status = 'active'
        AND a.id NOT IN (SELECT application_id FROM oauth_clients WHERE client_id = $2)
      ORDER BY a.name, a.id`,
    [userId, accountClientId],
  );
  return rows.map((r) => ({ clientId: r.client_id, name: r.name, homeUrl: parseHomeUrl(r.home_url) }));
};
