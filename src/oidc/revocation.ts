import { hashId } from './adapter.ts';
import { recordAuditEvent } from '../audit/audit-events.ts';
import { revokeSsoSession } from '../sessions/sso-sessions.ts';
import type { Db } from '../shared/db.ts';

// AUT-20 D7: cierre de la sesión central en UNA transacción (el commit es `t0`). Las APIs de modelo de la
// librería son escrituras sueltas y el evento `session.destroyed` nadie lo espera: acá no se usan.
// No importa `oidc-provider`: trabaja directo sobre `oidc_payloads` y `sso_sessions`.
export type CentralRevocation = {
  sessionUid: string;
  grantIds: readonly string[];
  userId: string;
  reason: 'rp_logout' | 'switch_account' | 'account_logout';
  clientId: string | null;
  now: Date;
  requestId: string;
  ip: string | null;
};

// AUT-18 D3: borra TODO lo renovable de una persona (Session, Grants, codes, tokens, Interactions con el login
// resuelto) por la columna `account_id`. Corre dentro de la transacción del llamador (la suspensión). Devuelve
// cuántas filas borró.
export const revokeAccount = async (client: Pick<Db, 'query'>, userId: string): Promise<number> => {
  const res = await client.query('DELETE FROM oidc_payloads WHERE account_id = $1', [userId]);
  return res.rowCount ?? 0;
};

// AUT-22 D8: borra los Grants, codes, access y refresh tokens de UN client (y, con `accountId`, solo los de esa
// persona en ese client). No toca Session ni Interaction: la sesión central y las demás apps siguen. Corre dentro de la
// transacción del llamador (AUT-25, AUT-26, AUT-27). Borrar no es reuse: el refresh borrado da `invalid_grant` y no
// audita. Devuelve cuántas filas borró.
export const revokeClientArtifacts = async (
  client: Pick<Db, 'query'>,
  params: { clientId: string; accountId?: string },
): Promise<number> => {
  const values: string[] = [params.clientId];
  if (params.accountId !== undefined) values.push(params.accountId);
  const res = await client.query(
    `DELETE FROM oidc_payloads
      WHERE kind IN ('Grant', 'AuthorizationCode', 'AccessToken', 'RefreshToken')
        AND payload->>'clientId' = $1${params.accountId === undefined ? '' : ' AND account_id = $2'}`,
    values,
  );
  return res.rowCount ?? 0;
};

// Devuelve false si la Session ya no existía (otro cierre ganó): nada que revocar ni auditar, ROLLBACK.
export const revokeCentralSession = async (db: Db, params: CentralRevocation): Promise<boolean> => {
  const { sessionUid, grantIds, userId, reason, clientId, now, requestId, ip } = params;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Primero la Session: su DELETE serializa los cierres simultáneos y solo uno ve rowCount 1.
    const destroyed = await client.query("DELETE FROM oidc_payloads WHERE kind = 'Session' AND uid = $1", [sessionUid]);
    if (destroyed.rowCount !== 1) {
      await client.query('ROLLBACK');
      return false;
    }
    // Tokens, codes y refresh de cada Grant de la sesión.
    await client.query('DELETE FROM oidc_payloads WHERE grant_id = ANY($1::text[])', [grantIds]);
    // Los Grants mismos (su id_hash es el SHA-256 del id) y la Session de la librería.
    await client.query("DELETE FROM oidc_payloads WHERE kind = 'Grant' AND id_hash = ANY($1::bytea[])", [
      grantIds.map((id) => hashId(id)),
    ]);
    await revokeSsoSession(client, { uid: sessionUid, reason: 'logout', now });
    const tenant =
      clientId === null
        ? undefined
        : (
            await client.query<{ tenant_id: string }>(
              'SELECT a.tenant_id FROM oauth_clients c JOIN applications a ON a.id = c.application_id WHERE c.client_id = $1',
              [clientId],
            )
          ).rows[0];
    await recordAuditEvent(
      client,
      {
        action: 'auth.logout',
        actorUserId: userId,
        tenantId: tenant?.tenant_id ?? null,
        requestId,
        ip,
        metadata: { clientId, reason },
      },
      now,
    );
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
};
