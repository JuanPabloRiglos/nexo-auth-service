import { recordAuditEvent } from '../audit/audit-events.ts';
import { transaction, type Db } from '../shared/db.ts';

// AUT-31 D4: revocación post-restore. UNA transacción que deja inservible todo artefacto que el snapshot pudo
// resucitar: payloads de oidc-provider (todas las clases), sesiones centrales, códigos de registro y links de
// recuperación vivos. Borrar todo es más simple y más seguro que decidir qué "ya estaba usado" en producción.
export type RestoreCounts = { payloads: number; sessions: number; users: number; challenges: number; recoveryTokens: number };

export const runPostRestore = (db: Db, params: { now: Date; requestId: string }): Promise<RestoreCounts> => {
  const { now, requestId } = params;
  return transaction(db, async (client): Promise<RestoreCounts> => {
    const payloads = (await client.query('DELETE FROM oidc_payloads')).rowCount ?? 0;
    const sessions =
      (
        await client.query(
          `UPDATE sso_sessions SET revoked_at = $1, revoke_reason = 'security_version' WHERE revoked_at IS NULL`,
          [now],
        )
      ).rowCount ?? 0;
    const challenges =
      (
        await client.query(
          'UPDATE signup_challenges SET superseded_at = $1 WHERE consumed_at IS NULL AND superseded_at IS NULL',
          [now],
        )
      ).rowCount ?? 0;
    const recoveryTokens =
      (
        await client.query(
          'UPDATE password_recovery_tokens SET invalidated_at = $1 WHERE consumed_at IS NULL AND invalidated_at IS NULL',
          [now],
        )
      ).rowCount ?? 0;
    // `security_version + 1` de todos solo cuando había algo vivo que invalidar: así una segunda corrida no cambia nada
    // (idempotente, audita ceros). Sin artefactos vivos no hay cookie ni sesión que el +1 tenga que cortar.
    const users =
      payloads + sessions + challenges + recoveryTokens === 0
        ? 0
        : ((await client.query('UPDATE users SET security_version = security_version + 1, updated_at = $1', [now])).rowCount ?? 0);
    const restore: RestoreCounts = { payloads, sessions, users, challenges, recoveryTokens };
    await recordAuditEvent(
      client,
      {
        action: 'ops.restore.revoked',
        actorUserId: null,
        tenantId: null,
        requestId,
        ip: null,
        metadata: { restore, via: 'cli' },
      },
      now,
    );
    return restore;
  });
};
