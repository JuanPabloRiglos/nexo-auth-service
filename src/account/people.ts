import type pg from 'pg';

import type { Queryable } from '../access/authorize-client.ts';
import { recordAuditEvent } from '../audit/audit-events.ts';
import { revokeClientArtifacts } from '../oidc/revocation.ts';
import type { Db } from '../shared/db.ts';
import { withOwnedApp, type ManageFailure } from './apps.ts';

// AUT-26: las personas de una app propia. Solo se ve la relación con ESTA app (nada de otras apps ni de la Membership).

export type PeopleFilter = 'all' | 'active' | 'blocked';
export type Person = {
  userId: string;
  name: string | null;
  email: string;
  access: 'active' | 'blocked';
  isOwner: boolean;
  lastLoginAt: string | null;
};
export type PeopleList = {
  people: Person[];
  counts: { total: number; active: number; blocked: number };
  truncated: boolean;
};

const MAX_ROWS = 200;

type PersonRow = {
  user_id: string; display_name: string | null; email: string; status: string; is_owner: boolean; last_login_at: Date | null;
};
const toPerson = (r: PersonRow): Person => ({
  userId: r.user_id,
  name: r.display_name,
  email: r.email,
  access: r.status === 'suspended' ? 'blocked' : 'active',
  isOwner: r.is_owner,
  lastLoginAt: r.last_login_at === null ? null : r.last_login_at.toISOString(),
});

// Accesos de la app con el email primario. `$1` = application_id.
const FROM = `FROM application_accesses aa
  JOIN applications a ON a.id = aa.application_id
  JOIN memberships m ON m.id = aa.membership_id
  JOIN users u ON u.id = m.user_id
  JOIN user_emails e ON e.user_id = u.id AND e.is_primary
 WHERE aa.application_id = $1`;
const COLUMNS = `u.id AS user_id, u.display_name, e.email_normalized AS email, aa.status, aa.last_login_at,
  (u.id = a.owner_user_id) AS is_owner`;

// `\`, `%` y `_` son literales: la búsqueda es por texto, no por patrón.
const likePattern = (q: string): string => `%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

// D1. `undefined` = la app no existe o no es de la persona (mismo 404). Funciona también con la app suspendida: es lectura.
export const listAppPeople = async (
  db: Queryable, userId: string, clientId: string, opts: { filter: PeopleFilter; q?: string },
): Promise<PeopleList | undefined> => {
  const app = await db.query<{ id: string }>(
    `SELECT a.id FROM applications a JOIN oauth_clients c ON c.application_id = a.id WHERE c.client_id = $1 AND a.owner_user_id = $2`,
    [clientId, userId],
  );
  const appId = app.rows[0]?.id;
  if (appId === undefined) return undefined;

  const params: unknown[] = [appId];
  let where = '';
  if (opts.filter === 'blocked') where += " AND aa.status = 'suspended'";
  if (opts.filter === 'active') where += " AND aa.status <> 'suspended'";
  if (opts.q !== undefined) {
    params.push(likePattern(opts.q));
    where += ` AND (u.display_name ILIKE $2 ESCAPE '\\' OR e.email_normalized ILIKE $2 ESCAPE '\\')`;
  }
  const { rows } = await db.query<PersonRow>(
    `SELECT ${COLUMNS} ${FROM}${where}
      ORDER BY is_owner DESC, aa.last_login_at DESC NULLS LAST, u.display_name, u.id
      LIMIT ${MAX_ROWS + 1}`,
    params,
  );
  const totals = await db.query<{ total: string; blocked: string }>(
    `SELECT count(*) AS total, count(*) FILTER (WHERE aa.status = 'suspended') AS blocked ${FROM}`,
    [appId],
  );
  const total = Number(totals.rows[0]?.total);
  const blocked = Number(totals.rows[0]?.blocked);
  return {
    people: rows.slice(0, MAX_ROWS).map(toPerson),
    counts: { total, active: total - blocked, blocked },
    truncated: rows.length > MAX_ROWS,
  };
};

export type SetAccessResult = { ok: true; person: Person } | ManageFailure | { ok: false; reason: 'OWNER_NOT_BLOCKABLE' };

// D2/D3: una transacción. Orden de locks (`data-model-mvp.md`): la app, después el acceso de esa persona. Bloquear corta solo
// esa app (`status` + artefactos del client de esa persona); reactivar solo cambia el `status` y no revive nada.
export const setPersonAccess = (
  db: Db,
  params: { userId: string; clientId: string; targetUserId: string; access: 'active' | 'blocked'; now: Date; requestId: string; ip: string | null },
) =>
  withOwnedApp<SetAccessResult>(db, params.userId, params.clientId, async (client: pg.PoolClient, app): Promise<SetAccessResult> => {
    // "Es el dueño" se resuelve en SQL (uuid sin distinguir mayúsculas) y el id sale de la fila, no del request: un UUID del
    // dueño en mayúsculas no puede esquivar el 409, y la auditoría y los artefactos usan el id canónico.
    const locked = await client.query<{ id: string; status: string; user_id: string; is_owner: boolean }>(
      `SELECT aa.id, aa.status, m.user_id, (m.user_id = a.owner_user_id) AS is_owner
         FROM application_accesses aa JOIN memberships m ON m.id = aa.membership_id JOIN applications a ON a.id = aa.application_id
        WHERE aa.application_id = $1 AND m.user_id = $2 FOR UPDATE OF aa`,
      [app.id, params.targetUserId],
    );
    const access = locked.rows[0];
    if (!access) return { ok: false, reason: 'NOT_FOUND' };
    const targetUserId = access.user_id;
    const blocking = params.access === 'blocked';
    if (access.is_owner && blocking) return { ok: false, reason: 'OWNER_NOT_BLOCKABLE' };

    if ((access.status === 'suspended') !== blocking) {
      if (blocking) {
        await client.query(
          "UPDATE application_accesses SET status = 'suspended', security_version = security_version + 1, updated_at = $2 WHERE id = $1",
          [access.id, params.now],
        );
        await revokeClientArtifacts(client, { clientId: params.clientId, accountId: targetUserId });
      } else {
        await client.query("UPDATE application_accesses SET status = 'active', updated_at = $2 WHERE id = $1", [access.id, params.now]);
      }
      await recordAuditEvent(
        client,
        {
          action: blocking ? 'app.person.blocked' : 'app.person.reactivated', actorUserId: params.userId, tenantId: app.tenantId,
          requestId: params.requestId, ip: params.ip, metadata: { clientId: params.clientId, targetUserId },
        },
        params.now,
      );
    }
    const row = await client.query<PersonRow>(`SELECT ${COLUMNS} ${FROM} AND u.id = $2`, [app.id, targetUserId]);
    return { ok: true, person: toPerson(row.rows[0] as PersonRow) };
  });
