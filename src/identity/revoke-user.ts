import { revokeAccount } from '../oidc/revocation.ts';
import type { Db } from '../shared/db.ts';

// AUT-29 D8: "cerrar todo lo de una persona", compartido por la suspensión (AUT-18) y el cambio de contraseña por
// recuperación. Corre DENTRO de la transacción del llamador, que ya tiene el `FOR UPDATE` de `users` (primer lock del
// orden global). `security_version + 1` invalida cualquier cookie/sesión vieja; las `sso_sessions` vivas quedan
// revocadas por `security_version`; `revokeAccount` borra Session, Grants, codes, tokens e Interactions de la persona,
// y el token de recuperación vivo queda invalidado (un link previo no revive al reactivar; ajuste post-revisión de AUT-29).
// El llamador agrega lo suyo al mismo UPDATE de `users` (status, disabled_at) antes o después de esta llamada.
export const revokeEverythingForUser = async (client: Pick<Db, 'query'>, userId: string, now: Date): Promise<void> => {
  await client.query('UPDATE users SET security_version = security_version + 1, updated_at = $2 WHERE id = $1', [
    userId,
    now,
  ]);
  await client.query(
    `UPDATE sso_sessions SET revoked_at = $2, revoke_reason = 'security_version'
     WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId, now],
  );
  await revokeAccount(client, userId);
  // Un link de recuperación vivo no sobrevive: sin esto, suspender y reactivar dentro de los 30 min lo dejaría servir.
  await client.query(
    `UPDATE password_recovery_tokens SET invalidated_at = $2
      WHERE user_id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL`,
    [userId, now],
  );
};
