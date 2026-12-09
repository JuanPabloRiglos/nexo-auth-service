import type { Queryable } from './authorize-client.ts';

// AUT-22 D7 (AUTH-012 d18): último ingreso de una persona a una app. Lo llama el canje del code (el momento en que la
// app recibió a la persona), después de `authorizeClient` y de validar la sesión central; el refresh no lo toca.
// Un error de la base propaga: el canje falla cerrado, como el resto de `findAccount`.
export const touchLastLogin = async (db: Queryable, userId: string, clientId: string, now: Date): Promise<void> => {
  await db.query(
    `UPDATE application_accesses aa
        SET last_login_at = $3::timestamptz
       FROM memberships m, oauth_clients c
      WHERE c.client_id = $2
        AND aa.application_id = c.application_id
        AND aa.membership_id = m.id AND m.tenant_id = aa.tenant_id
        AND m.user_id = $1`,
    [userId, clientId, now.toISOString()],
  );
};
