import type { Queryable } from '../access/authorize-client.ts';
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
// en la misma sentencia (el `Check` de la policy y el refresh); sin `touch` solo consulta (canje del code).
// `familyStartedAt` (AUT-16 D5, refresh): exige que la fila sea anterior a la familia del token
// (`iiat`, en segundos), así un refresh rechazado por inactividad no revive con una fila nueva
// de la misma `Session` de la librería. Borde aceptado: mismo segundo (se trunca a segundos).
export const isSsoSessionValid = async (
  db: Db,
  params: { uid: string; userId: string; now: Date; touch: boolean; familyStartedAt?: number },
): Promise<boolean> => {
  const { uid, userId, now, touch, familyStartedAt } = params;
  const idleCutoff = new Date(now.getTime() - SSO_IDLE_MS);
  const queryParams: unknown[] = [uid, userId, now, idleCutoff];
  let family = '';
  if (familyStartedAt !== undefined) {
    queryParams.push(familyStartedAt);
    family = " AND date_trunc('second', s.created_at) <= to_timestamp($5::double precision)";
  }
  const valid = `s.oidc_session_uid = $1 AND s.user_id = $2 AND s.revoked_at IS NULL
        AND s.last_seen_at >= $4 AND s.absolute_expires_at > $3
        AND s.security_version = u.security_version AND u.status = 'active'${family}`;
  const result = touch
    ? await db.query(
        `UPDATE sso_sessions s SET last_seen_at = $3 FROM users u
          WHERE u.id = s.user_id AND ${valid}`,
        queryParams,
      )
    : await db.query(
        `SELECT 1 FROM sso_sessions s JOIN users u ON u.id = s.user_id WHERE ${valid}`,
        queryParams,
      );
  return (result.rowCount ?? 0) === 1;
};

// Al destruirse la Session de la librería (evento `session.destroyed`, T1).
export const revokeSsoSession = async (
  db: Queryable,
  params: { uid: string; reason: SsoRevokeReason; now: Date },
): Promise<void> => {
  await db.query(
    `UPDATE sso_sessions SET revoked_at = $2, revoke_reason = $3
      WHERE oidc_session_uid = $1 AND revoked_at IS NULL`,
    [params.uid, params.now, params.reason],
  );
};

// AUT-19 D6: ¿la sesión de la librería `uid` de esa persona venció POR TIEMPO? Mira la última fila de ese uid:
// `expired` (revocada por un re-login tardío) o sin revocar pero con inactividad > 30 min o pasada la absoluta.
// Un logout, una suspensión o un cambio de `security_version` no son "vencida". Sin fila, `false`.
export const ssoSessionExpired = async (
  db: Queryable,
  params: { uid: string; userId: string; now: Date },
): Promise<boolean> => {
  const { uid, userId, now } = params;
  const idleCutoff = new Date(now.getTime() - SSO_IDLE_MS);
  const { rows } = await db.query<{ expired: boolean }>(
    `SELECT (revoke_reason = 'expired'
             OR (revoked_at IS NULL AND (last_seen_at < $3 OR absolute_expires_at <= $4))) AS expired
       FROM sso_sessions
      WHERE oidc_session_uid = $1 AND user_id = $2
      ORDER BY created_at DESC LIMIT 1`,
    [uid, userId, idleCutoff, now],
  );
  return rows[0]?.expired === true;
};
