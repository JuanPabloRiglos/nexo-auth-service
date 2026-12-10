import { recordAuditEvent } from '../audit/audit-events.ts';
import { revokeEverythingForUser } from './revoke-user.ts';
import { transaction, type Db } from '../shared/db.ts';

// AUT-18: suspender / reactivar a una persona. El endpoint de S3 reusará estas dos funciones.
export type UserStatusParams = { userId: string; now: Date; requestId: string };

export type UserStatusResult =
  | { outcome: 'suspended' | 'reactivated' }
  | { outcome: 'unchanged'; status: 'active' | 'suspended' }
  | { outcome: 'not_found' };

type Target = 'suspended' | 'active';

const change = (db: Db, params: UserStatusParams, target: Target): Promise<UserStatusResult> => {
  const { userId, now, requestId } = params;
  return transaction(db, async (client): Promise<UserStatusResult> => {
    // Primer lock del orden global (data-model-mvp): la fila del user.
    const found = await client.query<{ status: Target }>('SELECT status FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const current = found.rows[0]?.status;
    if (current === undefined) return { outcome: 'not_found' };
    if (current === target) return { outcome: 'unchanged', status: current };
    if (target === 'suspended') {
      // security_version +1 invalida cualquier cookie/sesión vieja aunque se reactive después (D8 de AUT-29).
      await client.query(
        `UPDATE users SET status = 'suspended', disabled_at = $2, updated_at = $2 WHERE id = $1`,
        [userId, now],
      );
      await revokeEverythingForUser(client, userId, now);
    } else {
      // security_version NO baja: lo viejo no revive, la persona tiene que iniciar sesión de nuevo.
      await client.query(`UPDATE users SET status = 'active', disabled_at = NULL, updated_at = $2 WHERE id = $1`, [
        userId,
        now,
      ]);
    }
    await recordAuditEvent(
      client,
      {
        action: target === 'suspended' ? 'auth.user.suspended' : 'auth.user.reactivated',
        actorUserId: null,
        tenantId: null,
        requestId,
        ip: null,
        metadata: { targetUserId: userId, via: 'cli' },
      },
      now,
    );
    return { outcome: target === 'suspended' ? 'suspended' : 'reactivated' };
  });
};

export const suspendUser = (db: Db, params: UserStatusParams) => change(db, params, 'suspended');
export const reactivateUser = (db: Db, params: UserStatusParams) => change(db, params, 'active');
