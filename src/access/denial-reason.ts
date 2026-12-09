import type { Queryable } from './authorize-client.ts';

export type DenialReason = 'paused' | 'blocked';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// AUT-22 D4 (AUTH-012 d16): por qué una persona YA autenticada no entra a una app. Solo lectura: la decisión de
// acceso sigue siendo `authorizeClient`. `'paused'` si la app del client está en pausa (client y tenant `active`);
// si no, `'blocked'` si su ApplicationAccess en esa app está `suspended` y su Membership `active`; si no, `null`
// (cualquier otro motivo se muestra como "Sin acceso"). La pausa gana sobre el bloqueo. Llamarla SOLO después de
// autenticar: el motivo nunca sale antes de probar que es la persona.
export const accessDenialReason = async (
  db: Queryable,
  userId: string,
  clientId: string,
): Promise<DenialReason | null> => {
  if (typeof userId !== 'string' || !UUID.test(userId) || typeof clientId !== 'string' || clientId === '') return null;
  const { rows } = await db.query<{ paused: boolean; blocked: boolean }>(
    `SELECT (a.status = 'paused') AS paused,
            EXISTS (
              SELECT 1
                FROM memberships m
                JOIN application_accesses aa
                  ON aa.membership_id = m.id AND aa.application_id = a.id AND aa.tenant_id = t.id
               WHERE m.user_id = $1 AND m.tenant_id = t.id
                 AND m.status = 'active' AND aa.status = 'suspended'
            ) AS blocked
       FROM oauth_clients c
       JOIN applications a ON a.id = c.application_id
       JOIN tenants t ON t.id = a.tenant_id
      WHERE c.client_id = $2 AND c.status = 'active' AND t.status = 'active'`,
    [userId, clientId],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.paused) return 'paused';
  return row.blocked ? 'blocked' : null;
};
