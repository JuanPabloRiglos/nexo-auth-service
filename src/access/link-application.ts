import type { ClientAccess, Queryable } from './authorize-client.ts';

export const linkApplication = async (
  db: Queryable, userId: string, app: Pick<ClientAccess, 'tenantId' | 'applicationId'>,
): Promise<boolean> => {
  await db.query(
    `INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2)
     ON CONFLICT (tenant_id, user_id) DO NOTHING`, [app.tenantId, userId],
  );
  const { rows: [membership] } = await db.query<{ id: string; status: string }>(
    'SELECT id, status FROM memberships WHERE tenant_id = $1 AND user_id = $2 FOR SHARE',
    [app.tenantId, userId],
  );
  if (membership?.status !== 'active') return false;
  const access = await db.query(
    `INSERT INTO application_accesses (tenant_id, membership_id, application_id) VALUES ($1, $2, $3)
     ON CONFLICT (membership_id, application_id) DO NOTHING`, [app.tenantId, membership.id, app.applicationId],
  );
  return access.rowCount === 1;
};
