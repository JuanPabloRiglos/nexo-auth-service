import type { IncomingMessage, ServerResponse } from 'node:http';

import Provider, { errors, interactionPolicy } from 'oidc-provider';

import { authorizeClient, findApplicationSignupInfo } from '../access/authorize-client.ts';
import { touchLastLogin } from '../access/last-login.ts';
import { ensureOpenAccess } from '../access/open-access.ts';
import { recordAuditEvent } from '../audit/audit-events.ts';
import { describeRequestError } from '../observability/logger.ts';
import { auditIp } from '../security/client-ip.ts';
import type { AuthConfig } from '../shared/config.ts';
import { describeDbError, type Db } from '../shared/db.ts';
import { createSsoSession, isSsoSessionValid, revokeSsoSession, SSO_ABSOLUTE_MS } from '../sessions/sso-sessions.ts';
import { compareClientSecretFromDb, createAdapterFactory, type AdapterHooks } from './adapter.ts';
import { revokeCentralSession } from './revocation.ts';

// Único módulo que importa `oidc-provider` (regla de lint). Expone el provider como callback
// de Koa y una fachada chica para el Portal: getInteraction, finishLogin, denyInteraction.

const ACCESS_TOKEN_TTL_S = 300;
const SESSION_ABSOLUTE_S = SSO_ABSOLUTE_MS / 1000;
const CODE_TTL_S = 60;

export type OidcTestHooks = AdapterHooks & {
  // Corre entre la decisión (findAccount con token) y el cálculo de iat/exp (Q9). No-op por defecto.
  beforeTokenSign?: () => Promise<void> | void;
};

export type OidcOptions = {
  config: AuthConfig;
  db: Db;
  log: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };
  hooks?: OidcTestHooks;
  clientSecretPlaceholder?: string;
};

// AUT-19 D6: `sessionUid`/`sessionAccountId` son la Session de la librería a la que nació atada la interacción (si había).
export type InteractionContext = {
  uid: string;
  clientId: string;
  prompt: 'login' | 'create';
  sessionUid?: string;
  sessionAccountId?: string;
};

export type Oidc = {
  callback: () => (req: IncomingMessage, res: ServerResponse) => void;
  getInteraction(req: IncomingMessage, res: ServerResponse): Promise<InteractionContext | undefined>;
  // Devuelven la ruta relativa de resume (`/oidc/auth/<uid>`), nunca el redirect_uri de la app.
  finishLogin(req: IncomingMessage, res: ServerResponse, userId: string): Promise<string>;
  denyInteraction(req: IncomingMessage, res: ServerResponse, error: 'access_denied'): Promise<string>;
  // Con una Session de la librería con cuenta y un pedido pendiente (`state.secret`); si no, `undefined`. No consulta `sso_sessions`.
  getLogoutRequest(req: IncomingMessage, res: ServerResponse): Promise<LogoutRequest | undefined>;
  // Cierra la sesión central en una transacción (D7) y borra la cookie. Sirve en los dos modos del flag.
  // `false` si no había sesión con cuenta o si otro cierre ya la destruyó (nada que cerrar).
  // `expectedSessionUid` (AUT-19): si la cookie trae OTRA Session distinta de esa, no se cierra nada (devuelve `false`).
  endCentralSession(
    req: IncomingMessage,
    res: ServerResponse,
    reason: 'rp_logout' | 'switch_account' | 'account_logout',
    expectedSessionUid?: string,
  ): Promise<boolean>;
  // AUT-23 D3: la persona de la Session de la librería que trae la cookie central (con cuenta y uid), o `undefined`.
  // No consulta `sso_sessions`: quien la usa (`requireAccount`) valida la sesión aparte.
  getCentralAccount(req: IncomingMessage, res: ServerResponse): Promise<{ userId: string; sessionUid: string } | undefined>;
  // AUT-19 D1: `/oidc/auth?<params guardados en la interacción>&prompt=login`. Solo lee la interacción (nunca el request).
  restartAuthorization(req: IncomingMessage, res: ServerResponse): Promise<string | undefined>;
  // AUT-19 D4: destruye la interacción por su uid (después de `endCentralSession`, que la deja sin sesión).
  destroyInteraction(uid: string): Promise<void>;
};

// AUT-20 D5: el pedido de logout pendiente que `logoutSource` dejó en la Session de la librería.
export type LogoutRequest = {
  accountId: string;
  sessionUid: string;
  grantIds: string[];
  clientId: string | null;
  postLogoutRedirectUri: string | null;
  state: string | null;
  hinted: boolean;
  requestedAt: number | null;
};

export const resourceFor = (applicationId: string): string => `urn:nexo:app:${applicationId}`;

// Grants de las apps que esta sesión autorizó (D5).
const grantIdsOf = (session: { authorizations?: Record<string, { grantId?: unknown }> }): string[] =>
  Object.values(session.authorizations ?? {}).flatMap((a) => (typeof a?.grantId === 'string' ? [a.grantId] : []));

// Opciones de la cookie de sesión (`cookies.long`): las usa el provider y el borrado de `endCentralSession`.
const SESSION_COOKIE_OPTIONS = { httpOnly: true, sameSite: 'lax', path: '/' } as const;

const epoch = (): number => Math.floor(Date.now() / 1000);

// Tiempo restante hasta `loginTs + 8 h` (absoluto, no deslizante); sin `loginTs` devuelve el máximo.
// Siempre entero >= 1: la librería exige un entero positivo.
const remainingAbsolute = (loginTs: unknown, max: number): number => {
  if (typeof loginTs !== 'number') return max;
  return Math.max(1, Math.min(max, Math.floor(loginTs + SESSION_ABSOLUTE_S - epoch())));
};

export const createOidc = (options: OidcOptions): Oidc => {
  const { config, db, log } = options;
  const hooks = options.hooks ?? {};

  const applicationIdOf = async (clientId: string): Promise<string | undefined> => {
    const { rows } = await db.query<{ application_id: string }>(
      'SELECT application_id FROM oauth_clients WHERE client_id = $1',
      [clientId],
    );
    return rows[0]?.application_id;
  };

  const findAccount = async (ctx: any, sub: string, token?: any) => {
    const { rows } = await db.query<{ id: string; email: string | null; display_name: string | null }>(
      `SELECT u.id, u.display_name,
              (SELECT e.email_normalized FROM user_emails e WHERE e.user_id = u.id AND e.is_primary) AS email
         FROM users u WHERE u.id = $1 AND u.status = 'active'`,
      [sub],
    );
    const user = rows[0];
    if (!user) return undefined;
    if (token) {
      // Canje del code y refresh: es lo único que corta una sesión/acceso revocado después de emitir (T6).
      if (!token.clientId || !(await authorizeClient(db, sub, token.clientId))) return undefined;
      if (!token.sessionUid) return undefined;
      // AUT-16 D4/D5: el refresh cuenta como actividad (touch) y exige una fila de sso_sessions anterior
      // a su familia (`iiat`); el code no toca la sesión.
      const isRefresh = token.kind === 'RefreshToken';
      // Sin `iiat` no se puede aplicar D5: se rechaza en vez de aceptar (falla cerrado).
      if (isRefresh && typeof token.iiat !== 'number') return undefined;
      const valid = await isSsoSessionValid(db, {
        uid: token.sessionUid,
        userId: sub,
        now: new Date(),
        touch: isRefresh,
        ...(isRefresh && typeof token.iiat === 'number' ? { familyStartedAt: token.iiat } : {}),
      });
      if (!valid) return undefined;
      // AUT-22 D7: el canje del code es el momento en que la app recibió a la persona (el refresh no cuenta).
      if (token.kind === 'AuthorizationCode') await touchLastLogin(db, sub, token.clientId, new Date());
      // T8: exp atado al instante de la decisión.
      ctx.state ??= {};
      ctx.state.tDecision = epoch();
    }
    return {
      accountId: user.id,
      async claims() {
        return { sub: user.id, email: user.email ?? undefined, name: user.display_name ?? undefined };
      },
    };
  };

  // T6: el Check es el portero de la sesión central y del acceso (también en SSO sin `prompt`).
  const policy = interactionPolicy.base();
  policy.remove('consent'); // T7: consentimiento implícito, el Portal nunca ve `consent`.
  // AUT-14 D5: prompt=create (sin Check propio) antes de login para abrir /registro/<uid>.
  policy.add(new interactionPolicy.Prompt({ name: 'create', requestable: true }), 0);
  policy.get('login').checks.unshift(
    new interactionPolicy.Check(
      'nexo_session',
      'central session is missing, expired or has no access to this client',
      // AUT-21 AC6b: con `prompt=none` el error a la app es `login_required` (sin esto la librería manda interaction_required).
      'login_required',
      async (ctx: any) => {
        const { NO_NEED_TO_PROMPT, REQUEST_PROMPT } = interactionPolicy.Check;
        const session = ctx.oidc.session;
        const accountId = session?.accountId;
        if (!accountId) return NO_NEED_TO_PROMPT;
        const clientId: string = ctx.oidc.client.clientId;
        if (!(await authorizeClient(db, accountId, clientId))) {
          // AUT-21 D3: sin acceso. Solo con la sesión central válida (touch: false) y fuera del login recién hecho
          // (D2 ya sumó la app) se intenta el alta silenciosa en una app abierta; después `authorizeClient` decide.
          if (ctx.oidc.result?.login) return REQUEST_PROMPT;
          // Reautenticación pedida (`prompt=login`, `max_age` vencido o `id_token_hint` de otra cuenta): no hay alta
          // silenciosa; la persona pasa por el login y D2 hace el alta con `via: 'password'`.
          const hint = ctx.oidc.entities?.IdTokenHint?.payload?.sub;
          const maxAge = ctx.oidc.params?.max_age;
          if (
            ctx.oidc.promptPending('login')
            || (maxAge !== undefined && session.past(maxAge))
            || (hint !== undefined && hint !== accountId)
          ) return REQUEST_PROMPT;
          if (!(await isSsoSessionValid(db, { uid: session.uid, userId: accountId, now: new Date(), touch: false }))) {
            return REQUEST_PROMPT;
          }
          // AUT-28 D3 (AUTH-012 d21): el alta silenciosa vale solo para las apps de NEXO; en una de terceros la primera
          // vez la persona entra con su contraseña o código (D4), que es el consentimiento.
          if (!(await findApplicationSignupInfo(db, clientId))?.firstParty) return REQUEST_PROMPT;
          // D3b: `reqId` y `clientIp` los copia el hook onRequest de app.ts; nunca `ctx.ip` (proxy = true).
          const reqId: string = ctx.req?.reqId ?? 'req_unknown';
          const ip = typeof ctx.req?.clientIp === 'string' ? auditIp(ctx.req.clientIp) : null;
          await ensureOpenAccess(db, accountId, clientId, { requestId: reqId, ip, via: 'sso' });
          if (!(await authorizeClient(db, accountId, clientId))) return REQUEST_PROMPT;
          // `loadGrant` de la librería corrió ANTES de este Check, sin acceso: dejó un Grant vacío y la autorización
          // terminaría en access_denied. Con el acceso ya sumado se recarga el Grant (mismo `loadExistingGrant`).
          const grant = await loadExistingGrant(ctx);
          if (!grant) return REQUEST_PROMPT;
          ctx.oidc.session.ensureClientContainer(clientId);
          ctx.oidc.session.grantIdFor(clientId, grant.jti);
          ctx.oidc.entity('Grant', grant);
        }
        const now = new Date();
        if (ctx.oidc.result?.login) {
          await createSsoSession(db, { userId: accountId, uid: session.uid, now });
          return NO_NEED_TO_PROMPT;
        }
        const valid = await isSsoSessionValid(db, { uid: session.uid, userId: accountId, now, touch: true });
        return valid ? NO_NEED_TO_PROMPT : REQUEST_PROMPT;
      },
    ),
  );

  const loadExistingGrant = async (ctx: any) => {
    const grantId = ctx.oidc.result?.consent?.grantId || ctx.oidc.session.grantIdFor(ctx.oidc.client.clientId);
    if (grantId) {
      const existing = await ctx.oidc.provider.Grant.find(grantId);
      // AUT-16 D9: un reuse revoca el Grant pero no la sesión central; con el Grant ausente se cae a crear uno
      // nuevo (si no, cada /oidc/auth termina en access_denied hasta que la sesión vence).
      if (existing) {
        if (ctx.oidc.requestParamOIDCScopes.has('profile') && !existing.getOIDCScopeFiltered(new Set(['profile']))) {
          existing.addOIDCScope('profile');
          await existing.save();
        }
        return existing;
      }
    }
    const accountId = ctx.oidc.session.accountId;
    const access = accountId ? await authorizeClient(db, accountId, ctx.oidc.client.clientId) : undefined;
    if (!access) return undefined;
    const grant = new ctx.oidc.provider.Grant({ accountId, clientId: ctx.oidc.client.clientId });
    grant.addOIDCScope('openid email profile');
    grant.addResourceScope(resourceFor(access.applicationId), 'api');
    await grant.save();
    return grant;
  };

  const ES256 = ['ES256'];
  const provider = new Provider(config.oidc.issuer, {
    adapter: createAdapterFactory({
      db,
      hooks: {
        afterFind: (k, i, f) => hooks.afterFind?.(k, i, f),
        afterConsume: (k, i) => hooks.afterConsume?.(k, i),
      },
      ...(options.clientSecretPlaceholder ? { clientSecretPlaceholder: options.clientSecretPlaceholder } : {}),
    }),
    jwks: { keys: config.oidc.jwks.keys },
    findAccount,
    loadExistingGrant,
    // Solo Code. Sin implicit/hybrid (id_token, token) ni offline_access (exige prompt=consent y sobrevive al logout).
    // AUT-16 D1: refresh para todo client que lo declara en grant_types, sin offline_access (esto suma
    // `refresh_token` a los grant types de la librería, lib/helpers/configuration.js:514).
    issueRefreshToken: async (_ctx: unknown, client: { grantTypeAllowed(type: string): boolean }) =>
      client.grantTypeAllowed('refresh_token'),
    responseTypes: ['code'],
    scopes: ['openid', 'profile'],
    pkce: { required: () => true },
    allowOmittingSingleRegisteredRedirectUri: false,
    rotateRefreshToken: true,
    clockTolerance: 0,
    expiresWithSession: async () => true,
    claims: { openid: ['sub'], email: ['email'], profile: ['name'] },
    clientDefaults: { id_token_signed_response_alg: 'ES256' },
    clientAuthMethods: ['client_secret_basic'],
    enabledJWA: {
      clientAuthSigningAlgValues: ES256,
      idTokenSigningAlgValues: ES256,
      requestObjectSigningAlgValues: ES256,
      userinfoSigningAlgValues: ES256,
      introspectionSigningAlgValues: ES256,
      authorizationSigningAlgValues: ES256,
    },
    cookies: {
      names: { session: '__Host-nexo_session' },
      keys: [...config.oidc.cookieKeys],
      long: SESSION_COOKIE_OPTIONS,
      short: { httpOnly: true, sameSite: 'lax', path: '/v1/portal' },
    },
    interactions: {
      url: (_ctx: unknown, interaction: { uid: string; prompt?: { name?: string } }) =>
        interaction.prompt?.name === 'create' ? `/registro/${interaction.uid}` : `/login/${interaction.uid}`,
      policy,
    },
    discovery: { prompt_values_supported: ['none', 'login', 'create'] },
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: false },
      registrationManagement: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      dPoP: { enabled: false },
      userinfo: { enabled: false },
      revocation: { enabled: false },
      introspection: { enabled: false },
      encryption: { enabled: false },
      // AUT-20 D1/D2/D6: con `portal` el logout lo muestra el Portal; con `library`, las páginas de la librería.
      rpInitiatedLogout:
        config.oidc.logoutUi === 'portal'
          ? {
              enabled: true,
              logoutSource: async (ctx: any) => {
                const session = ctx.oidc.session;
                const hint = ctx.oidc.entities.IdTokenHint?.payload;
                // D2: el hint ata el cierre a ESTA sesión: misma persona, emitido después del login y para una app
                // que esta sesión autorizó (el `id_token` no trae `sid`).
                const hinted =
                  !!hint &&
                  typeof hint.aud === 'string' &&
                  hint.sub === session.accountId &&
                  typeof hint.iat === 'number' &&
                  typeof session.loginTs === 'number' &&
                  hint.iat >= session.loginTs &&
                  Object.prototype.hasOwnProperty.call(session.authorizations ?? {}, hint.aud);
                session.state.requestedAt = epoch();
                session.state.hinted = hinted;
                ctx.status = 303;
                ctx.redirect('/salir');
              },
              postLogoutSuccessSource: async (ctx: any) => {
                ctx.status = 303;
                ctx.redirect('/sesion-cerrada');
              },
            }
          : { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: async (_ctx: unknown, client: { clientId: string }, oneOf?: string) => {
          if (oneOf) return oneOf;
          const appId = await applicationIdOf(client.clientId);
          if (!appId) throw new errors.InvalidTarget();
          return resourceFor(appId);
        },
        useGrantedResource: async () => true,
        getResourceServerInfo: async (_ctx: unknown, resource: string, client: { clientId: string }) => {
          // Q9: este hook corre después de la decisión y antes de calcular iat/exp.
          await hooks.beforeTokenSign?.();
          const appId = await applicationIdOf(client.clientId);
          if (!appId || resource !== resourceFor(appId)) throw new errors.InvalidTarget();
          return { scope: 'api', audience: resource, accessTokenTTL: ACCESS_TOKEN_TTL_S, accessTokenFormat: 'jwt' };
        },
      },
    },
    ttl: {
      AccessToken: (ctx: any, token: any) => {
        const tDecision = ctx?.state?.tDecision;
        const base = token.resourceServer?.accessTokenTTL ?? ACCESS_TOKEN_TTL_S;
        return typeof tDecision === 'number' ? Math.max(1, base - (epoch() - tDecision)) : base;
      },
      Session: (_ctx: unknown, session: { loginTs?: number }) => remainingAbsolute(session?.loginTs, SESSION_ABSOLUTE_S),
      Grant: (ctx: any) => remainingAbsolute(ctx?.oidc?.session?.loginTs, SESSION_ABSOLUTE_S),
      AuthorizationCode: (ctx: any) => remainingAbsolute(ctx?.oidc?.session?.loginTs, CODE_TTL_S),
      // AUT-16 D2: el refresh nunca vive más que la sesión absoluta de 8 h (la marca su propio exp).
      RefreshToken: (_ctx: unknown, token: { authTime?: number }) => remainingAbsolute(token?.authTime, SESSION_ABSOLUTE_S),
      IdToken: ACCESS_TOKEN_TTL_S,
      Interaction: 1800,
    },
  });
  provider.proxy = true; // detrás del reverse proxy de AUT-4 (T10)

  // Override de compareClientSecret (T2): primero que se prueba en AUT-6.
  provider.Client.prototype.compareClientSecret = compareClientSecretFromDb(db);

  // Revocación de la fila central cuando se destruye la Session de la librería (T1). El handler
  // es async y nadie lo espera: atrapa y loguea sus errores sin valores.
  provider.on('session.destroyed', (session: { uid?: string }) => {
    if (!session?.uid) return;
    revokeSsoSession(db, { uid: session.uid, reason: 'logout', now: new Date() }).catch((err: unknown) =>
      log.warn({ dbError: describeDbError(err) }, 'sso session revoke failed'),
    );
  });
  // AUT-16 D8: reuse de refresh (secuencial: el detalle lo pone la librería; carrera: lo pone el adapter).
  // No se audita con `RefreshToken not found` (fila ausente por logout o suspensión). Async y sin esperar.
  provider.on('grant.error', (ctx: any, err: { error_detail?: string }) => {
    if (err?.error_detail !== 'refresh token already used' && err?.error_detail !== 'RefreshToken already consumed') return;
    const accountId: unknown = ctx?.oidc?.entities?.RefreshToken?.accountId;
    const clientId: unknown = ctx?.oidc?.client?.clientId;
    if (typeof clientId !== 'string') return;
    const reqId: string = ctx.req?.reqId ?? 'req_unknown';
    log.warn({ reqId, clientId }, 'oidc.refresh_reuse');
    void (async () => {
      const tenant = await db.query<{ tenant_id: string }>(
        'SELECT a.tenant_id FROM oauth_clients c JOIN applications a ON a.id = c.application_id WHERE c.client_id = $1',
        [clientId],
      );
      await recordAuditEvent(db, {
        action: 'auth.refresh.reuse_detected',
        actorUserId: typeof accountId === 'string' ? accountId : null,
        tenantId: tenant.rows[0]?.tenant_id ?? null,
        requestId: reqId,
        ip: typeof ctx.req?.clientIp === 'string' ? auditIp(ctx.req.clientIp) : null,
        metadata: { clientId },
      });
    })().catch((auditErr: unknown) => log.warn({ dbError: describeDbError(auditErr) }, 'refresh reuse audit failed'));
  });
  provider.on('server_error', (ctx: { req: { reqId?: string } }, err: unknown) =>
    log.error({ reqId: ctx.req.reqId, oidcError: describeRequestError(err) }, 'oidc server_error'),
  );

  const readSession = async (req: IncomingMessage, res: ServerResponse): Promise<{ ctx: any; session: any }> => {
    const ctx = provider.createContext(req, res);
    return { ctx, session: await provider.Session.get(ctx) };
  };

  const toPath = (returnTo: string): string => new URL(returnTo, config.oidc.issuer).pathname;

  return {
    callback: () => provider.callback(),
    async getInteraction(req, res) {
      try {
        const details = await provider.interactionDetails(req, res);
        const clientId = details?.params?.client_id;
        const prompt = details?.prompt?.name === 'create' ? 'create' : 'login';
        const sessionUid: unknown = details?.session?.uid;
        const sessionAccountId: unknown = details?.session?.accountId;
        return typeof details?.uid === 'string' && typeof clientId === 'string'
          ? {
              uid: details.uid,
              clientId,
              prompt,
              ...(typeof sessionUid === 'string' ? { sessionUid } : {}),
              ...(typeof sessionAccountId === 'string' ? { sessionAccountId } : {}),
            }
          : undefined;
      } catch {
        return undefined;
      }
    },
    async finishLogin(req, res, userId) {
      const details = await provider.interactionDetails(req, res).catch(() => undefined);
      const result =
        details?.prompt?.name === 'create'
          ? { login: { accountId: userId, remember: true }, create: {} }
          : { login: { accountId: userId, remember: true } };
      return toPath(await provider.interactionResult(req, res, result));
    },
    async getLogoutRequest(req, res) {
      const { session } = await readSession(req, res);
      const state = session.state;
      if (typeof session.accountId !== 'string' || typeof session.uid !== 'string') return undefined;
      if (!state || typeof state.secret !== 'string') return undefined;
      const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
      return {
        accountId: session.accountId,
        sessionUid: session.uid,
        grantIds: grantIdsOf(session),
        clientId: str(state.clientId),
        postLogoutRedirectUri: str(state.postLogoutRedirectUri),
        state: str(state.state),
        hinted: state.hinted === true,
        requestedAt: typeof state.requestedAt === 'number' ? state.requestedAt : null,
      };
    },
    async getCentralAccount(req, res) {
      const { session } = await readSession(req, res);
      if (typeof session.accountId !== 'string' || typeof session.uid !== 'string') return undefined;
      return { userId: session.accountId, sessionUid: session.uid };
    },
    async restartAuthorization(req, res) {
      const details = await provider.interactionDetails(req, res).catch(() => undefined);
      const params: unknown = details?.params;
      if (!params || typeof params !== 'object') return undefined;
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
        // `prompt` se reemplaza; `id_token_hint` es de la cuenta que se abandona (la librería lo contrasta con quien entra).
        if (key === 'prompt' || key === 'id_token_hint') continue;
        for (const v of Array.isArray(value) ? value : [value]) if (typeof v === 'string') query.append(key, v);
      }
      query.set('prompt', 'login');
      return `${new URL(config.oidc.issuer).pathname}/auth?${query.toString()}`;
    },
    async destroyInteraction(uid) {
      const interaction = await provider.Interaction.find(uid);
      await interaction?.destroy();
    },
    async endCentralSession(req, res, reason, expectedSessionUid) {
      const { ctx, session } = await readSession(req, res);
      if (typeof session.accountId !== 'string' || typeof session.uid !== 'string') return false;
      if (expectedSessionUid !== undefined && session.uid !== expectedSessionUid) return false;
      const raw = req as { reqId?: string; clientIp?: string };
      const revoked = await revokeCentralSession(db, {
        sessionUid: session.uid,
        grantIds: grantIdsOf(session),
        userId: session.accountId,
        reason,
        clientId: typeof session.state?.clientId === 'string' ? session.state.clientId : null,
        now: new Date(),
        requestId: raw.reqId ?? 'req_unknown',
        // Nunca `ctx.ip`: con `proxy = true` toma cualquier X-Forwarded-For del cliente.
        ip: typeof raw.clientIp === 'string' ? auditIp(raw.clientIp) : null,
      });
      if (!revoked) return false;
      ctx.cookies.set(provider.cookieName('session'), null, SESSION_COOKIE_OPTIONS);
      return true;
    },
    async denyInteraction(req, res, error) {
      return toPath(
        await provider.interactionResult(req, res, { error, error_description: 'access denied' }),
      );
    },
  };
};
