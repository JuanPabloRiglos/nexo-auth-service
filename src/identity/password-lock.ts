import { randomBytes } from 'node:crypto';

import { recordAuditEvent } from '../audit/audit-events.ts';
import { generateRequestId } from '../shared/request-id.ts';
import { transaction, type Db } from '../shared/db.ts';
import { hashPassword } from './password.ts';
import { revokeEverythingForUser } from './revoke-user.ts';

// AUT-31 D7c: inutiliza la contraseña de una persona y cierra todo lo suyo (reconciliación posterior a un restore: la
// contraseña vieja volvió con el snapshot). La credencial SIGUE ACTIVA con un secreto que nadie conoce: no se usa
// `disabled_at`, porque la recuperación (AUT-29) solo atiende a quien tiene una credencial `password` activa.
export type PasswordLockResult = { outcome: 'locked' } | { outcome: 'not_found' } | { outcome: 'no_credential' };

export const lockPassword = async (
  db: Db,
  userId: string,
  now: Date,
  requestId: string = generateRequestId(),
): Promise<PasswordLockResult> => {
  // Fuera de la transacción: Argon2 es lento y no debe tener locks tomados. El secreto se descarta.
  const unknownSecretHash = await hashPassword(randomBytes(32).toString('base64url'));
  return transaction(db, async (client): Promise<PasswordLockResult> => {
    // Primer lock del orden global (data-model-mvp): la fila del user.
    const found = await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (found.rowCount !== 1) return { outcome: 'not_found' };
    const changed = await client.query(
      `UPDATE credentials SET secret_hash = $2, changed_at = $3
        WHERE user_id = $1 AND kind = 'password' AND disabled_at IS NULL`,
      [userId, unknownSecretHash, now],
    );
    if (changed.rowCount !== 1) return { outcome: 'no_credential' };
    await revokeEverythingForUser(client, userId, now);
    await recordAuditEvent(
      client,
      {
        action: 'auth.credential.locked',
        actorUserId: null,
        tenantId: null,
        requestId,
        ip: null,
        metadata: { targetUserId: userId, via: 'cli' },
      },
      now,
    );
    return { outcome: 'locked' };
  });
};
