import type pg from 'pg';

import type { Queryable } from '../access/authorize-client.ts';
import { parseHomeUrl } from '../access/home-url.ts';
import { linkApplication } from '../access/link-application.ts';
import { recordAuditEvent } from '../audit/audit-events.ts';
import { clientSecret } from '../oauth/client-secret.ts';
import { revokeClientArtifacts } from '../oidc/revocation.ts';
import { transaction, type Db } from '../shared/db.ts';
import { generateClientId } from './client-id.ts';
import { MAX_OWNED_APPS } from './limits.ts';
import { validateAppPatch, type AppInput } from './validation.ts';

// AUT-24: alta y detalle de las apps propias de la consola.

// `AppDetail` del contrato menos `issuer`, que sale de la config y lo suma la ruta.
export type OwnedAppDetail = {
  clientId: string;
  name: string;
  status: 'active' | 'paused' | 'suspended';
  acceptsNewPeople: boolean;
  homeUrl: string | null;
  redirectUri: string;
  postLogoutRedirectUri: string | null;
  people: { total: number; blocked: number };
};

// D5: busca por `client_id` Y por dueño; si no es de la persona, `undefined` (el 404 no distingue).
export const getOwnedApp = async (db: Queryable, userId: string, clientId: string): Promise<OwnedAppDetail | undefined> => {
  const { rows } = await db.query<{
    client_id: string; name: string; status: OwnedAppDetail['status']; self_signup: boolean; home_url: string | null;
    redirect_uri: string | null; post_logout: string | null; total: string; blocked: string;
  }>(
    `SELECT c.client_id, a.name, a.status, a.self_signup, a.home_url,
            (SELECT redirect_uri FROM oauth_redirect_uris WHERE oauth_client_id = c.id ORDER BY created_at, id LIMIT 1) AS redirect_uri,
            (SELECT post_logout_redirect_uri FROM oauth_post_logout_redirect_uris WHERE oauth_client_id = c.id
              ORDER BY created_at, id LIMIT 1) AS post_logout,
            (SELECT count(*) FROM application_accesses aa WHERE aa.application_id = a.id) AS total,
            (SELECT count(*) FROM application_accesses aa JOIN memberships m ON m.id = aa.membership_id
              WHERE aa.application_id = a.id AND (aa.status <> 'active' OR m.status <> 'active')) AS blocked
       FROM oauth_clients c JOIN applications a ON a.id = c.application_id
      WHERE c.client_id = $1 AND a.owner_user_id = $2`,
    [clientId, userId],
  );
  const row = rows[0];
  if (!row) return undefined;
  // Las apps de la consola nacen con una `redirect_uri`: sin ella la fila está corrupta (no se oculta con un '').
  if (row.redirect_uri === null) throw new Error('owned app without redirect_uri');
  return {
    clientId: row.client_id,
    name: row.name,
    status: row.status,
    acceptsNewPeople: row.self_signup,
    homeUrl: parseHomeUrl(row.home_url),
    redirectUri: row.redirect_uri,
    postLogoutRedirectUri: row.post_logout,
    people: { total: Number(row.total), blocked: Number(row.blocked) },
  };
};

export type CreateOwnedAppResult =
  | { ok: true; app: OwnedAppDetail; secret: string }
  | { ok: false; reason: 'EMAIL_NOT_VERIFIED' | 'APP_LIMIT_REACHED' };

const CLIENT_ID_ATTEMPTS = 3;

// 23505 sobre `oauth_clients_client_id_key`: el `client_id` ya existe (otro sufijo lo resuelve).
const isClientIdCollision = (error: unknown): boolean => {
  const e = error as { code?: string; constraint?: string };
  return e.code === '23505' && e.constraint === 'oauth_clients_client_id_key';
};

// D3: todo el alta es UNA transacción. El `FOR NO KEY UPDATE` del user serializa el tope (dos altas simultáneas de la misma
// persona no pasan las dos). El secreto sale solo en el resultado: nunca va a la auditoría ni a un log.
export const createOwnedApp = async (
  db: Db,
  params: { userId: string; input: AppInput; now: Date; requestId: string; ip: string | null },
): Promise<CreateOwnedAppResult> => {
  const { userId, input, now, requestId, ip } = params;
  return transaction(db, async (client: pg.PoolClient): Promise<CreateOwnedAppResult> => {
    await client.query('SELECT status FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
    const verified = await client.query(
      'SELECT 1 FROM user_emails WHERE user_id = $1 AND is_primary AND verified_at IS NOT NULL',
      [userId],
    );
    if (verified.rowCount === 0) return { ok: false, reason: 'EMAIL_NOT_VERIFIED' };
    const owned = await client.query<{ n: string }>('SELECT count(*) AS n FROM applications WHERE owner_user_id = $1', [userId]);
    if (Number(owned.rows[0]?.n) >= MAX_OWNED_APPS) return { ok: false, reason: 'APP_LIMIT_REACHED' };

    const tenant = await client.query<{ id: string }>('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [input.name]);
    const tenantId = tenant.rows[0]?.id as string;

    const secret = clientSecret.generate();
    let clientId = '';
    let oauthClientId = '';
    let applicationId = '';
    for (let attempt = 1; ; attempt++) {
      clientId = generateClientId(input.name);
      await client.query('SAVEPOINT alta_app');
      try {
        const app = await client.query<{ id: string }>(
          `INSERT INTO applications (tenant_id, slug, name, home_url, self_signup, owner_user_id)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [tenantId, clientId, input.name, input.homeUrl, input.acceptsNewPeople, userId],
        );
        applicationId = app.rows[0]?.id as string;
        const oauth = await client.query<{ id: string }>(
          `INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash)
           VALUES ($1, $2, 'confidential', $3) RETURNING id`,
          [applicationId, clientId, clientSecret.hash(secret)],
        );
        oauthClientId = oauth.rows[0]?.id as string;
        await client.query('RELEASE SAVEPOINT alta_app');
        break;
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT alta_app');
        if (!isClientIdCollision(error) || attempt >= CLIENT_ID_ATTEMPTS) throw error;
      }
    }

    await client.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [oauthClientId, input.redirectUri]);
    await client.query(
      'INSERT INTO oauth_post_logout_redirect_uris (oauth_client_id, post_logout_redirect_uri) VALUES ($1, $2)',
      [oauthClientId, input.postLogoutRedirectUri],
    );
    // El dueño entra a su propia app: Membership y acceso activos en el Tenant nuevo.
    await linkApplication(client, userId, { tenantId, applicationId });
    await recordAuditEvent(
      client,
      { action: 'app.created', actorUserId: userId, tenantId, requestId, ip, metadata: { clientId, via: 'console' } },
      now,
    );
    const app = await getOwnedApp(client, userId, clientId);
    return { ok: true, app: app as OwnedAppDetail, secret };
  });
};

// AUT-25: administrar una app propia. Cada operación es UNA transacción que empieza con el `FOR UPDATE` de la fila de la app
// (D1): dos operaciones sobre la misma app se serializan y el orden de locks respeta `data-model-mvp.md` (Application antes
// que accesos y artefactos). Resultado común: `NOT_FOUND` (no existe o no es de la persona, mismo 404) y `APP_SUSPENDED`
// (la suspendió NEXO: el dueño no la toca, tampoco para borrarla, AUTH-012 d14).
export type ManageFailure = { ok: false; reason: 'NOT_FOUND' | 'APP_SUSPENDED' };
export type ManageInvalid = { ok: false; reason: 'INVALID'; details: { field: string; code: string }[] };

export type LockedApp = {
  id: string; tenantId: string; name: string; status: OwnedAppDetail['status']; homeUrl: string | null; selfSignup: boolean;
  oauthClientId: string; clientId: string;
};

export const withOwnedApp = <T>(
  db: Db, userId: string, clientId: string, run: (client: pg.PoolClient, app: LockedApp) => Promise<T>,
): Promise<T | ManageFailure> =>
  transaction(db, async (client): Promise<T | ManageFailure> => {
    const { rows } = await client.query<{
      id: string; tenant_id: string; name: string; status: OwnedAppDetail['status']; home_url: string | null; self_signup: boolean; oauth_id: string;
    }>(
      `SELECT a.id, a.tenant_id, a.name, a.status, a.home_url, a.self_signup, c.id AS oauth_id
         FROM applications a JOIN oauth_clients c ON c.application_id = a.id
        WHERE c.client_id = $1 AND a.owner_user_id = $2
          FOR UPDATE OF a`,
      [clientId, userId],
    );
    const row = rows[0];
    if (!row) return { ok: false, reason: 'NOT_FOUND' };
    if (row.status === 'suspended') return { ok: false, reason: 'APP_SUSPENDED' };
    return run(client, {
      id: row.id, tenantId: row.tenant_id, name: row.name, status: row.status, homeUrl: row.home_url, selfSignup: row.self_signup,
      oauthClientId: row.oauth_id, clientId,
    });
  });

type Actor = { userId: string; clientId: string; now: Date; requestId: string; ip: string | null };

// D2: PATCH. Valida en modo parcial DESPUÉS de comprobar que la app existe, es de la persona y no está suspendida.
export const updateOwnedApp = (db: Db, params: Actor & { body: unknown }) =>
  withOwnedApp<{ ok: true; app: OwnedAppDetail } | ManageInvalid>(db, params.userId, params.clientId, async (client, app) => {
    const parsed = validateAppPatch(params.body);
    if (!parsed.ok) return { ok: false, reason: 'INVALID', details: parsed.details };
    const patch = parsed.value;
    const current = (await getOwnedApp(client, params.userId, params.clientId)) as OwnedAppDetail;

    // Si la post-logout queda vacía vuelve a la homeUrl resultante (la nueva si también vino). Sin homeUrl no hay a dónde:
    // nunca se guarda una post-logout vacía.
    const homeUrl = patch.homeUrl ?? current.homeUrl;
    let postLogout = current.postLogoutRedirectUri;
    if (patch.postLogoutRedirectUri === null) {
      if (homeUrl === null) return { ok: false, reason: 'INVALID', details: [{ field: 'homeUrl', code: 'REQUIRED' }] };
      postLogout = homeUrl;
    } else if (patch.postLogoutRedirectUri !== undefined) {
      postLogout = patch.postLogoutRedirectUri;
    }
    const redirectUri = patch.redirectUri ?? current.redirectUri;
    const selfSignup = patch.acceptsNewPeople ?? app.selfSignup;

    // Solo los campos que cambiaron (nombres, nunca valores). Sin cambios: 200 sin escribir ni auditar.
    const fields: string[] = [];
    if (patch.homeUrl !== undefined && patch.homeUrl !== app.homeUrl) fields.push('homeUrl');
    if (redirectUri !== current.redirectUri) fields.push('redirectUri');
    if (postLogout !== current.postLogoutRedirectUri) fields.push('postLogoutRedirectUri');
    if (selfSignup !== app.selfSignup) fields.push('acceptsNewPeople');
    if (fields.length === 0) return { ok: true, app: current };

    await client.query('UPDATE applications SET home_url = $2, self_signup = $3, updated_at = $4 WHERE id = $1', [
      app.id, patch.homeUrl ?? app.homeUrl, selfSignup, params.now,
    ]);
    // DELETE + INSERT de las filas del client. Una app con dueño tiene exactamente UNA redirect URI y a lo sumo UNA
    // post-logout (nacen así, AUT-24; `app:owner` lo exige para asignar dueño): borrar todas las del client es correcto. Si
    // alguien cargó más a mano por SQL, el PATCH las reemplaza por una sola.
    if (fields.includes('redirectUri')) {
      await client.query('DELETE FROM oauth_redirect_uris WHERE oauth_client_id = $1', [app.oauthClientId]);
      await client.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [app.oauthClientId, redirectUri]);
    }
    if (fields.includes('postLogoutRedirectUri')) {
      await client.query('DELETE FROM oauth_post_logout_redirect_uris WHERE oauth_client_id = $1', [app.oauthClientId]);
      await client.query(
        'INSERT INTO oauth_post_logout_redirect_uris (oauth_client_id, post_logout_redirect_uri) VALUES ($1, $2)', [app.oauthClientId, postLogout],
      );
    }
    await audit(client, 'app.updated', app, params, { fields });
    return { ok: true, app: (await getOwnedApp(client, params.userId, params.clientId)) as OwnedAppDetail };
  });

const audit = (
  client: pg.PoolClient, action: 'app.updated' | 'app.secret_rotated' | 'app.paused' | 'app.resumed' | 'app.deleted',
  app: LockedApp, actor: Actor, extra: { fields?: string[] } = {},
) =>
  recordAuditEvent(
    client,
    { action, actorUserId: actor.userId, tenantId: app.tenantId, requestId: actor.requestId, ip: actor.ip, metadata: { clientId: app.clientId, ...extra } },
    actor.now,
  );

// D3: secreto nuevo. Reemplaza `secret_hash` (el canje lo compara contra la base en cada llamada, sin caché: el anterior deja
// de servir en el request siguiente). No toca `oidc_payloads` ni `security_version`: las sesiones abiertas siguen. El
// secreto sale solo en el resultado, nunca a la auditoría ni a un log.
export const rotateOwnedAppSecret = (db: Db, params: Actor) =>
  withOwnedApp<{ ok: true; secret: string }>(db, params.userId, params.clientId, async (client, app) => {
    const secret = clientSecret.generate();
    await client.query('UPDATE oauth_clients SET secret_hash = $2, updated_at = $3 WHERE id = $1', [app.oauthClientId, clientSecret.hash(secret), params.now]);
    await audit(client, 'app.secret_rotated', app, params);
    return { ok: true, secret };
  });

// D4: pausar corta el acceso con el `status` (`authorizeClient` exige `active`) y con el borrado de los artefactos del client
// (code, refresh, access y Grant). Reactivar solo cambia el `status`: NO revive nada. Idempotentes: sin cambio, sin auditoría.
export const setOwnedAppPaused = (db: Db, params: Actor & { paused: boolean }) =>
  withOwnedApp<{ ok: true; app: OwnedAppDetail }>(db, params.userId, params.clientId, async (client, app) => {
    const target = params.paused ? 'paused' : 'active';
    if (app.status !== target) {
      if (params.paused) {
        await client.query("UPDATE applications SET status = 'paused', security_version = security_version + 1, updated_at = $2 WHERE id = $1", [app.id, params.now]);
        await revokeClientArtifacts(client, { clientId: params.clientId });
      } else {
        await client.query("UPDATE applications SET status = 'active', updated_at = $2 WHERE id = $1", [app.id, params.now]);
      }
      await audit(client, params.paused ? 'app.paused' : 'app.resumed', app, params);
    }
    return { ok: true, app: (await getOwnedApp(client, params.userId, params.clientId)) as OwnedAppDetail };
  });

// D5: eliminar, en este orden y en la misma transacción (las FK frenan cualquier otro orden). Las cuentas NEXO, sus emails,
// credenciales y sesiones, y las Memberships y accesos de otras apps no se tocan. El Tenant se borra solo si quedó sin
// applications (una app de la plataforma con dueño asignado vive en un Tenant compartido). `audit_events` no tiene FK al tenant.
export const deleteOwnedApp = (db: Db, params: Actor & { confirmName: string }) =>
  withOwnedApp<{ ok: true } | ManageInvalid>(db, params.userId, params.clientId, async (client, app) => {
    if (params.confirmName.trim() !== app.name) return { ok: false, reason: 'INVALID', details: [{ field: 'confirmName', code: 'MISMATCH' }] };
    await revokeClientArtifacts(client, { clientId: params.clientId });
    await client.query('DELETE FROM signup_challenges WHERE application_id = $1', [app.id]);
    await client.query('DELETE FROM application_accesses WHERE application_id = $1', [app.id]);
    await client.query('DELETE FROM oauth_clients WHERE id = $1', [app.oauthClientId]); // las URIs caen en cascada
    await client.query('DELETE FROM applications WHERE id = $1', [app.id]);
    const left = await client.query('SELECT 1 FROM applications WHERE tenant_id = $1 LIMIT 1', [app.tenantId]);
    if (left.rowCount === 0) {
      await client.query('DELETE FROM memberships WHERE tenant_id = $1', [app.tenantId]);
      await client.query('DELETE FROM tenants WHERE id = $1', [app.tenantId]);
    }
    await audit(client, 'app.deleted', app, params);
    return { ok: true };
  });
