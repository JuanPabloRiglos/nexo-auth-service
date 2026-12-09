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

export type ApplicationSignupInfo = Pick<ClientAccess, 'applicationId' | 'tenantId'> &
  Readonly<{ name: string; selfSignup: boolean; homeUrl: string | null; appPaused: boolean; firstParty: boolean }>;

// Contexto de la Application de un client para la interacción (`clientName`, `signupAllowed`, `homeUrl` y `appPaused`).
// `firstParty` (AUT-28 D3): app de NEXO; solo ahí el SSO da de alta en silencio.
// `appPaused` (AUT-22 D6): la app está `paused` con client y tenant `active`; no cambia `selfSignup`.
// `homeUrl` sale CRUDO de la columna: quien lo expone lo pasa por `parseHomeUrl` (AUT-7 D3/D5).
export const findApplicationSignupInfo = async (
  db: Queryable,
  clientId: string,
  lock = false,
): Promise<ApplicationSignupInfo | undefined> => {
  const { rows } = await db.query<{
    name: string;
    self_signup: boolean;
    application_id: string;
    tenant_id: string;
    home_url: string | null;
    paused: boolean;
    first_party: boolean;
  }>(
    `SELECT a.name, a.id AS application_id, t.id AS tenant_id, a.home_url, a.first_party,
            (a.status = 'paused' AND t.status = 'active' AND c.status = 'active') AS paused,
            (a.self_signup AND a.status = 'active' AND t.status = 'active' AND c.status = 'active') AS self_signup
       FROM oauth_clients c
       JOIN applications a ON a.id = c.application_id
       JOIN tenants t ON t.id = a.tenant_id
      WHERE c.client_id = $1
      ${lock ? 'FOR SHARE OF c, a, t' : ''}`,
    [clientId],
  );
  const row = rows[0];
  if (!row) return undefined;
  return { name: row.name, selfSignup: row.self_signup, homeUrl: row.home_url, appPaused: row.paused, firstParty: row.first_party,
    applicationId: row.application_id, tenantId: row.tenant_id };
};
