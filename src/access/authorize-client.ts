import type pg from 'pg';

// Cliente de consultas: el Pool o un cliente de transacción.
export type Queryable = Pick<pg.Pool, 'query'>;

export type ClientAccess = Readonly<{ applicationId: string; applicationName: string; tenantId: string }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// FR-06: un User puede usar un client solo si User, Tenant, Application, Membership y
// ApplicationAccess están `active` (y el client mismo). Falla cerrado: cualquier dato ausente,
// un id malformado o un estado distinto de `active` dan `undefined`; un error de la base se
// propaga (nunca se interpreta como "permitido"). La comparten el POST del Portal, el `Check`
// de la policy y `findAccount` con token: no se duplica.
export const authorizeClient = async (
  db: Queryable,
  userId: string,
  clientId: string,
): Promise<ClientAccess | undefined> => {
  if (typeof userId !== 'string' || !UUID.test(userId) || typeof clientId !== 'string' || clientId === '') {
    return undefined;
  }
  const { rows } = await db.query<{ application_id: string; name: string; tenant_id: string }>(
    `SELECT a.id AS application_id, a.name, t.id AS tenant_id
       FROM oauth_clients c
       JOIN applications a ON a.id = c.application_id
       JOIN tenants t ON t.id = a.tenant_id
       JOIN users u ON u.id = $1
       JOIN memberships m ON m.tenant_id = t.id AND m.user_id = u.id
       JOIN application_accesses aa
         ON aa.membership_id = m.id AND aa.application_id = a.id AND aa.tenant_id = t.id
      WHERE c.client_id = $2
        AND c.status = 'active' AND a.status = 'active' AND t.status = 'active'
        AND u.status = 'active' AND m.status = 'active' AND aa.status = 'active'`,
    [userId, clientId],
  );
  const row = rows[0];
  if (!row) return undefined;
  return { applicationId: row.application_id, applicationName: row.name, tenantId: row.tenant_id };
};

// Nombre de la Application de un client, para el contexto de la interacción (`clientName`).
export const findApplicationName = async (db: Queryable, clientId: string): Promise<string | undefined> => {
  const { rows } = await db.query<{ name: string }>(
    `SELECT a.name FROM oauth_clients c JOIN applications a ON a.id = c.application_id WHERE c.client_id = $1`,
    [clientId],
  );
  return rows[0]?.name;
};
