import type { ClientAccess, Queryable } from '../access/authorize-client.ts';

export const findSignupUser = async (db: Queryable, email: string) => {
  const { rows } = await db.query<{ id: string; status: 'active' | 'suspended' }>(
    `SELECT u.id, u.status FROM user_emails e JOIN users u ON u.id = e.user_id
      WHERE e.email_normalized = $1 FOR SHARE OF u`, [email],
  );
  return rows[0];
};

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

export const listOtherApps = async (db: Queryable, userId: string, excludedAppId: string): Promise<string[]> => {
  const { rows } = await db.query<{ name: string }>(
    `SELECT a.name
       FROM memberships m
       JOIN tenants t ON t.id = m.tenant_id
       JOIN application_accesses aa ON aa.membership_id = m.id AND aa.tenant_id = t.id
       JOIN applications a ON a.id = aa.application_id AND a.tenant_id = t.id
      WHERE m.user_id = $1 AND a.id <> $2
        AND t.status = 'active' AND m.status = 'active' AND aa.status = 'active' AND a.status = 'active'
      ORDER BY a.name, a.id
      LIMIT 10`, [userId, excludedAppId],
  );
  return rows.map((row) => row.name);
};

export const createSignupUser = async (
  db: Queryable, profile: { name: string; email: string; passwordHash: string }, now: Date,
): Promise<string> => {
  const { rows } = await db.query<{ id: string }>(
    'INSERT INTO users (display_name) VALUES ($1) RETURNING id', [profile.name],
  );
  const userId = rows[0]!.id;
  await db.query(
    'INSERT INTO user_emails (user_id, email_normalized, verified_at, is_primary) VALUES ($1, $2, $3, true)',
    [userId, profile.email, now],
  );
  await db.query(
    "INSERT INTO credentials (user_id, kind, secret_hash) VALUES ($1, 'password', $2)",
    [userId, profile.passwordHash],
  );
  return userId;
};
