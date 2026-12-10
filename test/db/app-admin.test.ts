import { createHash } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { ensureAccountClient } from '../../src/account/account-client.ts';
import { assignOwner, reactivateApp, suspendApp } from '../../src/account/app-admin.ts';
import {
  authorizeUrl, Browser, CLIENT_ID, createUser, EMAIL, PASSWORD, pkcePair, postLogin, REDIRECT_URI, runAuthorization,
  startStack, tokenRequest, type Stack,
} from './oidc-harness.ts';

const ACCOUNT_CLIENT = 'nexo-cuenta';

// AUT-27: Root suspende, reactiva y asigna dueño por CLI (lógica en src/account/app-admin.ts).
describe('AUT-27 app-admin (suspender, reactivar, asignar dueño)', () => {
  let stack: Stack;
  let origin: string;
  let seq = 0;
  beforeAll(async () => {
    stack = await startStack();
    origin = new URL(stack.issuer).origin;
    await ensureAccountClient(stack.db, { clientId: ACCOUNT_CLIENT, issuerOrigin: origin });
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    const { db } = stack;
    await db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events');
    await db.query("UPDATE applications SET status = 'active', owner_user_id = NULL WHERE id = $1", [stack.applicationId]);
    // Apps de prueba (todas menos la seed y la de la consola).
    const extra = "(SELECT a.id FROM applications a JOIN oauth_clients c ON c.application_id = a.id WHERE c.client_id NOT IN ($1, $2))";
    const tenants = (await db.query(
      `SELECT DISTINCT tenant_id FROM applications WHERE id IN ${extra}`, [CLIENT_ID, ACCOUNT_CLIENT],
    )).rows.map((r) => r.tenant_id);
    await db.query(`DELETE FROM application_accesses WHERE application_id IN ${extra}`, [CLIENT_ID, ACCOUNT_CLIENT]);
    await db.query(`DELETE FROM oauth_clients WHERE application_id IN ${extra}`, [CLIENT_ID, ACCOUNT_CLIENT]);
    await db.query('DELETE FROM applications WHERE tenant_id = ANY($1::uuid[])', [tenants]);
    await db.query('DELETE FROM memberships WHERE tenant_id = ANY($1::uuid[])', [tenants]);
    await db.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenants]);
    // Accesos de Juan a la seed y a la consola que creó el login de prueba.
    const nexo = '(SELECT a.tenant_id FROM oauth_clients c JOIN applications a ON a.id = c.application_id WHERE c.client_id = $1)';
    await db.query(`DELETE FROM application_accesses WHERE tenant_id = ${nexo}`, [ACCOUNT_CLIENT]);
    await db.query(`DELETE FROM memberships WHERE tenant_id = ${nexo}`, [ACCOUNT_CLIENT]);
  });

  const rows = async (sql: string, params: unknown[] = []) => (await stack.db.query(sql, params)).rows as any[];
  const params = (clientId: string) => ({ clientId, now: new Date(), requestId: 'req_test' });
  const owner = (clientId: string, userId: string, accountClientId = ACCOUNT_CLIENT) =>
    assignOwner(stack.db, { ...params(clientId), userId, accountClientId });
  const status = async (clientId: string) =>
    (await rows('SELECT a.status, a.owner_user_id, a.security_version FROM applications a JOIN oauth_clients c ON c.application_id = a.id WHERE c.client_id = $1', [clientId]))[0];
  const audit = (action: string) => rows('SELECT actor_user_id, tenant_id, request_id, ip, metadata FROM audit_events WHERE action = $1', [action]);
  const makeApp = async (opts: { name?: string; owner?: string | null; status?: string; redirects?: number; postLogouts?: number; homeUrl?: string | null } = {}) => {
    const n = ++seq;
    const tenant = (await rows('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [`T${n}`]))[0].id;
    const app = (await rows(
      'INSERT INTO applications (tenant_id, slug, name, status, owner_user_id, home_url) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
      [tenant, `adm-${n}`, opts.name ?? `App ${n}`, opts.status ?? 'active', opts.owner ?? null, opts.homeUrl === undefined ? null : opts.homeUrl],
    ))[0].id;
    const clientId = `adm-${n}-client`;
    const pk = (await rows(
      "INSERT INTO oauth_clients (application_id, client_id, client_type, secret_hash) VALUES ($1, $2, 'confidential', $3) RETURNING id",
      [app, clientId, createHash('sha256').update(clientId).digest()],
    ))[0].id;
    for (let i = 0; i < (opts.redirects ?? 1); i++) {
      await stack.db.query('INSERT INTO oauth_redirect_uris (oauth_client_id, redirect_uri) VALUES ($1, $2)', [pk, `https://app${n}.example.com/cb${i}`]);
    }
    for (let i = 0; i < (opts.postLogouts ?? 0); i++) {
      await stack.db.query('INSERT INTO oauth_post_logout_redirect_uris (oauth_client_id, post_logout_redirect_uri) VALUES ($1, $2)', [pk, `https://app${n}.example.com/bye${i}`]);
    }
    return { clientId, appId: app, tenantId: tenant };
  };
  // Login + canje de la app seed (devuelve el refresh).
  const signIn = async () => {
    const flow = await runAuthorization(stack, new Browser(), {});
    expect(flow.code).toBeTruthy();
    const res = await tokenRequest(stack, { grant_type: 'authorization_code', code: flow.code!, redirect_uri: REDIRECT_URI, code_verifier: flow.verifier });
    expect(res.status).toBe(200);
    return res.json.refresh_token as string;
  };
  const refresh = (token: string) => tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: token });
  const authStatus = async (clientId: string, redirectUri: string) => {
    const res = await new Browser().request(authorizeUrl(stack.issuer, { clientId, redirectUri, challenge: pkcePair().challenge }));
    return { status: res.status, location: res.headers.get('location') };
  };

  it('AUT-27-AC1: suspender revoca el refresh, /oidc/auth falla, audita via cli y la segunda vez es unchanged sin auditar', async () => {
    const token = await signIn();
    const before = (await status(CLIENT_ID)).security_version;
    expect(await suspendApp(stack.db, params(CLIENT_ID))).toEqual({ outcome: 'suspended' });
    expect(await status(CLIENT_ID)).toMatchObject({ status: 'suspended', security_version: before + 1 });
    const dead = await refresh(token);
    // Suspendida el ClientStore no devuelve el client (adapter.ts): la librería responde invalid_client, no invalid_grant.
    expect(dead.status).toBe(401);
    expect(dead.json.error).toBe('invalid_client');
    expect(await authStatus(CLIENT_ID, REDIRECT_URI)).toEqual({ status: 400, location: null });
    const events = await audit('app.suspended');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor_user_id: null, ip: null, tenant_id: (await rows('SELECT tenant_id FROM applications WHERE id = $1', [stack.applicationId]))[0].tenant_id,
      metadata: { clientId: CLIENT_ID, via: 'cli' },
    });
    expect(events[0].request_id).toBe('req_test');
    expect(await suspendApp(stack.db, params(CLIENT_ID))).toEqual({ outcome: 'unchanged', status: 'suspended' });
    expect(await audit('app.suspended')).toHaveLength(1);
    expect((await status(CLIENT_ID)).security_version).toBe(before + 1);
    expect(await suspendApp(stack.db, params('no-existe'))).toEqual({ outcome: 'not_found' });
  });

  it('AUT-27-AC2: reactivar deja active, el refresh viejo sigue muerto y un login nuevo entra; desde paused es un error sin cambios', async () => {
    const token = await signIn();
    await suspendApp(stack.db, params(CLIENT_ID));
    expect(await reactivateApp(stack.db, params(CLIENT_ID))).toEqual({ outcome: 'reactivated' });
    expect((await status(CLIENT_ID)).status).toBe('active');
    expect((await refresh(token)).json.error).toBe('invalid_grant');
    expect((await runAuthorization(stack, new Browser(), {})).code).toBeTruthy();
    expect(await audit('app.unsuspended')).toHaveLength(1);
    expect((await audit('app.unsuspended'))[0].metadata).toEqual({ clientId: CLIENT_ID, via: 'cli' });
    expect(await reactivateApp(stack.db, params(CLIENT_ID))).toEqual({ outcome: 'unchanged', status: 'active' });
    expect(await audit('app.unsuspended')).toHaveLength(1);

    await stack.db.query("UPDATE applications SET status = 'paused' WHERE id = $1", [stack.applicationId]);
    expect(await reactivateApp(stack.db, params(CLIENT_ID))).toEqual({ outcome: 'paused_by_owner' });
    expect((await status(CLIENT_ID)).status).toBe('paused');
    expect(await audit('app.unsuspended')).toHaveLength(1);
    expect(await reactivateApp(stack.db, params('no-existe'))).toEqual({ outcome: 'not_found' });
  });

  it('AUT-27-AC3: asignar dueño da acceso, audita y aparece en ownedApps (con 3 propias igual); nexo-cuenta -> not_found', async () => {
    const juan = stack.userId;
    for (let i = 0; i < 3; i++) await makeApp({ owner: juan });
    expect(await owner(CLIENT_ID, juan)).toEqual({ outcome: 'assigned', previousOwnerUserId: null });
    expect((await status(CLIENT_ID)).owner_user_id).toBe(juan);
    expect(await rows(
      `SELECT aa.status FROM application_accesses aa JOIN memberships m ON m.id = aa.membership_id
        WHERE aa.application_id = $1 AND m.user_id = $2 AND m.status = 'active'`, [stack.applicationId, juan],
    )).toEqual([{ status: 'active' }]);
    const events = await audit('app.owner_assigned');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor_user_id: null, ip: null, metadata: { clientId: CLIENT_ID, targetUserId: juan, previousOwnerUserId: null, via: 'cli' } });
    expect(JSON.stringify(events)).not.toContain('example.com');

    const browser = new Browser();
    const first = await browser.follow(`${stack.baseUrl}/v1/portal/account/login`);
    const login = await postLogin(stack, browser, new URL(first.hops.at(-1)!).pathname.split('/').pop()!, EMAIL, PASSWORD);
    await browser.follow(`${stack.baseUrl}${login.body.data.continuation}`);
    const body = (await (await browser.request(`${stack.baseUrl}/v1/portal/account`)).json()) as any;
    expect(body.data.ownedApps.map((a: any) => a.clientId)).toContain(CLIENT_ID);

    expect(await owner(ACCOUNT_CLIENT, juan)).toEqual({ outcome: 'not_found' });
    expect((await rows('SELECT owner_user_id FROM applications a JOIN oauth_clients c ON c.application_id = a.id WHERE c.client_id = $1', [ACCOUNT_CLIENT]))[0].owner_user_id).toBeNull();
    expect(await owner('no-existe', juan)).toEqual({ outcome: 'not_found' });
    expect(await owner(CLIENT_ID, '00000000-0000-4000-8000-000000000000')).toEqual({ outcome: 'user_not_found' });
  });

  it('AUT-27-AC3: reemplaza al dueño anterior', async () => {
    const otro = await createUser(stack, { email: 'otro@example.com', password: PASSWORD });
    const app = await makeApp({ owner: stack.userId });
    expect(await owner(app.clientId, otro)).toEqual({ outcome: 'assigned', previousOwnerUserId: stack.userId });
    expect((await audit('app.owner_assigned'))[0].metadata).toEqual({ clientId: app.clientId, targetUserId: otro, previousOwnerUserId: stack.userId, via: 'cli' });
    expect((await status(app.clientId)).owner_user_id).toBe(otro);
    await stack.db.query('UPDATE applications SET owner_user_id = NULL WHERE id = $1', [app.appId]);
    await stack.db.query('DELETE FROM application_accesses WHERE application_id = $1', [app.appId]);
    await stack.db.query('DELETE FROM memberships WHERE user_id = $1', [otro]);
    await stack.db.query('DELETE FROM credentials WHERE user_id = $1', [otro]);
    await stack.db.query('DELETE FROM user_emails WHERE user_id = $1', [otro]);
    await stack.db.query('DELETE FROM users WHERE id = $1', [otro]);
  });

  it('AUT-27-AC4: suspender la app de A no toca la de B', async () => {
    const a = await makeApp({ owner: stack.userId });
    const b = await makeApp({ owner: stack.userId });
    await stack.db.query("INSERT INTO oidc_payloads (kind, id_hash, payload, account_id, expires_at) VALUES ('Grant', $1, $2::jsonb, $3, now() + interval '1 hour')",
      [createHash('sha256').update('b').digest(), JSON.stringify({ clientId: b.clientId }), stack.userId]);
    await suspendApp(stack.db, params(a.clientId));
    expect((await status(a.clientId)).status).toBe('suspended');
    expect((await status(b.clientId)).status).toBe('active');
    expect((await status(CLIENT_ID)).status).toBe('active');
    expect(await rows("SELECT 1 FROM oidc_payloads WHERE payload->>'clientId' = $1", [b.clientId])).toHaveLength(1);
    await reactivateApp(stack.db, params(a.clientId));
  });

  it('AUT-27-AC7: 2 redirect URIs -> redirect_uris sin cambios; 1 redirect y 2 post-logout -> post_logout_uris; 0 post-logout y home_url NULL -> asigna', async () => {
    const two = await makeApp({ redirects: 2 });
    expect(await owner(two.clientId, stack.userId)).toEqual({ outcome: 'redirect_uris', count: 2 });
    const none = await makeApp({ redirects: 0 });
    expect(await owner(none.clientId, stack.userId)).toEqual({ outcome: 'redirect_uris', count: 0 });
    const pl = await makeApp({ postLogouts: 2 });
    expect(await owner(pl.clientId, stack.userId)).toEqual({ outcome: 'post_logout_uris', count: 2 });
    for (const app of [two, none, pl]) {
      expect((await status(app.clientId)).owner_user_id).toBeNull();
      expect(await rows('SELECT 1 FROM application_accesses WHERE application_id = $1', [app.appId])).toHaveLength(0);
    }
    expect(await audit('app.owner_assigned')).toHaveLength(0);
    const ok = await makeApp({ postLogouts: 0, homeUrl: null });
    expect(await owner(ok.clientId, stack.userId)).toEqual({ outcome: 'assigned', previousOwnerUserId: null });
    const ok1 = await makeApp({ postLogouts: 1 });
    expect(await owner(ok1.clientId, stack.userId)).toEqual({ outcome: 'assigned', previousOwnerUserId: null });
  });

  it('AUT-27-AC3: user suspendido, membership o acceso no activos -> user_not_active sin cambios ni auditoría; sin credencial pero activo se asigna', async () => {
    const susp = await createUser(stack, { email: 'susp@example.com', password: PASSWORD, status: 'suspended' });
    const app = await makeApp();
    expect(await owner(app.clientId, susp)).toEqual({ outcome: 'user_not_active' });
    const blockedM = await createUser(stack, { email: 'bm@example.com', password: PASSWORD });
    await stack.db.query("INSERT INTO memberships (tenant_id, user_id, status) VALUES ($1, $2, 'suspended')", [app.tenantId, blockedM]);
    expect(await owner(app.clientId, blockedM)).toEqual({ outcome: 'user_not_active' });
    const blockedA = await createUser(stack, { email: 'ba@example.com', password: PASSWORD });
    const m = (await rows("INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id", [app.tenantId, blockedA]))[0].id;
    await stack.db.query("INSERT INTO application_accesses (tenant_id, membership_id, application_id, status) VALUES ($1, $2, $3, 'suspended')", [app.tenantId, m, app.appId]);
    expect(await owner(app.clientId, blockedA)).toEqual({ outcome: 'user_not_active' });
    expect((await status(app.clientId)).owner_user_id).toBeNull();
    expect(await audit('app.owner_assigned')).toHaveLength(0);
    const noCred = await createUser(stack, { email: 'nc@example.com' });
    expect(await owner(app.clientId, noCred)).toEqual({ outcome: 'assigned', previousOwnerUserId: null });
    await stack.db.query('UPDATE applications SET owner_user_id = NULL WHERE id = $1', [app.appId]);
    await stack.db.query('DELETE FROM application_accesses WHERE application_id = $1', [app.appId]);
    await stack.db.query('DELETE FROM memberships WHERE user_id = ANY($1::uuid[])', [[blockedM, blockedA, noCred]]);
    for (const id of [susp, blockedM, blockedA, noCred]) {
      await stack.db.query('DELETE FROM credentials WHERE user_id = $1', [id]);
      await stack.db.query('DELETE FROM user_emails WHERE user_id = $1', [id]);
      await stack.db.query('DELETE FROM users WHERE id = $1', [id]);
    }
  });

  it('AUT-27-AC3: asignar dueño a una app suspendida o pausada se permite y no cambia su estado', async () => {
    for (const st of ['suspended', 'paused']) {
      const app = await makeApp({ status: st });
      expect(await owner(app.clientId, stack.userId)).toEqual({ outcome: 'assigned', previousOwnerUserId: null });
      expect(await status(app.clientId)).toMatchObject({ status: st, owner_user_id: stack.userId });
    }
  });

  it('AUT-27-AC8: paused -> suspender -> reactivar termina en active', async () => {
    await stack.db.query("UPDATE applications SET status = 'paused' WHERE id = $1", [stack.applicationId]);
    expect(await suspendApp(stack.db, params(CLIENT_ID))).toEqual({ outcome: 'suspended' });
    expect(await reactivateApp(stack.db, params(CLIENT_ID))).toEqual({ outcome: 'reactivated' });
    expect((await status(CLIENT_ID)).status).toBe('active');
  });
});
