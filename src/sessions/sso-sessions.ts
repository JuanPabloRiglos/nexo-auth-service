import type { Db } from '../shared/db.ts';

// T5/T6: sesión central. Las 8 h absolutas y los 30 min de inactividad son constantes de la app;
// todos los tiempos los pone la aplicación con `Date` (nunca `now()` de SQL), así un reloj
// falseable en los tests es determinista.
export const SSO_ABSOLUTE_MS = 8 * 60 * 60 * 1000;
export const SSO_IDLE_MS = 30 * 60 * 1000;

export type SsoRevokeReason = 'expired' | 'reauthenticated' | 'logout' | 'security_version';

// Recién logueado: revoca CUALQUIER fila no revocada de ese uid (`reauthenticated` si seguía
// vigente, `expired` si no) y recién después inserta la nueva, en una transacción: nunca choca
// con el UNIQUE parcial. `security_version` se copia del user al crearla.
export const createSsoSession = async (
  db: Db,
  params: { userId: string; uid: string; now: Date },
): Promise<void> => {
  const { userId, uid, now } = params;
  const idleCutoff = new Date(now.getTime() - SSO_IDLE_MS);
  const absoluteExpiresAt = new Date(now.getTime() + SSO_ABSOLUTE_MS);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE sso_sessions
          SET revoked_at = $2,
              revoke_reason = CASE WHEN absolute_expires_at > $2 AND last_seen_at >= $3
                                   THEN 'reauthenticated' ELSE 'expired' END
        WHERE oidc_session_uid = $1 AND revoked_at IS NULL`,
      [uid, now, idleCutoff],
    );
    const inserted = await client.query(
      `INSERT INTO sso_sessions
         (user_id, oidc_session_uid, auth_time, security_version, created_at, last_seen_at, absolute_expires_at)
       SELECT id, $2, $3, security_version, $3, $3, $4 FROM users WHERE id = $1`,
      [userId, uid, now, absoluteExpiresAt],
    );
    if (inserted.rowCount !== 1) throw new Error('sso session user not found');
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
};

// Vigente = no revocada, `now - last_seen_at <= 30 min`, `now < absolute_expires_at`,
// `security_version` igual a la del user y misma persona. Con `touch` actualiza `last_seen_at`
// en la misma sentencia (el `Check` de la policy); sin `touch` solo consulta (canje del code).
export const isSsoSessionValid = async (
  db: Db,
  params: { uid: string; userId: string; now: Date; touch: boolean },
): Promise<boolean> => {
  const { uid, userId, now, touch } = params;
  const idleCutoff = new Date(now.getTime() - SSO_IDLE_MS);
  const valid = `s.oidc_session_uid = $1 AND s.user_id = $2 AND s.revoked_at IS NULL
        AND s.last_seen_at >= $4 AND s.absolute_expires_at > $3
        AND s.security_version = u.security_version AND u.status = 'active'`;
  const result = touch
    ? await db.query(
        `UPDATE sso_sessions s SET last_seen_at = $3 FROM users u
          WHERE u.id = s.user_id AND ${valid}`,
        [uid, userId, now, idleCutoff],
      )
    : await db.query(
        `SELECT 1 FROM sso_sessions s JOIN users u ON u.id = s.user_id WHERE ${valid}`,
        [uid, userId, now, idleCutoff],
      );
  return (result.rowCount ?? 0) === 1;
};

// Al destruirse la Session de la librería (evento `session.destroyed`, T1).
export const revokeSsoSession = async (
  db: Db,
  params: { uid: string; reason: SsoRevokeReason; now: Date },
): Promise<void> => {
  await db.query(
    `UPDATE sso_sessions SET revoked_at = $2, revoke_reason = $3
      WHERE oidc_session_uid = $1 AND revoked_at IS NULL`,
    [params.uid, params.now, params.reason],
  );
};
