import type { IncomingMessage, ServerResponse } from 'node:http';

import Provider, { errors, interactionPolicy } from 'oidc-provider';

import { authorizeClient } from '../access/authorize-client.ts';
import { describeRequestError } from '../observability/logger.ts';
import type { AuthConfig } from '../shared/config.ts';
import { describeDbError, type Db } from '../shared/db.ts';
import { createSsoSession, isSsoSessionValid, revokeSsoSession, SSO_ABSOLUTE_MS } from '../sessions/sso-sessions.ts';
import { compareClientSecretFromDb, createAdapterFactory, type AdapterHooks } from './adapter.ts';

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

export type InteractionContext = { uid: string; clientId: string; prompt: 'login' | 'create' };

export type Oidc = {
  callback: () => (req: IncomingMessage, res: ServerResponse) => void;
  getInteraction(req: IncomingMessage, res: ServerResponse): Promise<InteractionContext | undefined>;
  // Devuelven la ruta relativa de resume (`/oidc/auth/<uid>`), nunca el redirect_uri de la app.
  finishLogin(req: IncomingMessage, res: ServerResponse, userId: string): Promise<string>;
  denyInteraction(req: IncomingMessage, res: ServerResponse, error: 'access_denied'): Promise<string>;
};

export const resourceFor = (applicationId: string): string => `urn:nexo:app:${applicationId}`;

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
      // Canje del code: es lo único que corta una sesión/acceso revocado entre code y canje (T6).
      if (!token.clientId || !(await authorizeClient(db, sub, token.clientId))) return undefined;
      if (!token.sessionUid) return undefined;
      const valid = await isSsoSessionValid(db, { uid: token.sessionUid, userId: sub, now: new Date(), touch: false });
      if (!valid) return undefined;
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
      async (ctx: any) => {
        const { NO_NEED_TO_PROMPT, REQUEST_PROMPT } = interactionPolicy.Check;
        const session = ctx.oidc.session;
        const accountId = session?.accountId;
        if (!accountId) return NO_NEED_TO_PROMPT;
        if (!(await authorizeClient(db, accountId, ctx.oidc.client.clientId))) return REQUEST_PROMPT;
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
      if (existing && ctx.oidc.requestParamOIDCScopes.has('profile') && !existing.getOIDCScopeFiltered(new Set(['profile']))) {
        existing.addOIDCScope('profile');
        await existing.save();
      }
      return existing;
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
      hooks: { afterFind: (k, i, f) => hooks.afterFind?.(k, i, f) },
      ...(options.clientSecretPlaceholder ? { clientSecretPlaceholder: options.clientSecretPlaceholder } : {}),
    }),
    jwks: { keys: config.oidc.jwks.keys },
    findAccount,
    loadExistingGrant,
    // S1: solo Code. Sin implicit/hybrid (id_token, token) ni offline_access (no hay refresh hasta S2).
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
      long: { httpOnly: true, sameSite: 'lax', path: '/' },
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
      rpInitiatedLogout: { enabled: true },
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
  provider.on('server_error', (ctx: { req: { reqId?: string } }, err: unknown) =>
    log.error({ reqId: ctx.req.reqId, oidcError: describeRequestError(err) }, 'oidc server_error'),
  );

  const toPath = (returnTo: string): string => new URL(returnTo, config.oidc.issuer).pathname;

  return {
    callback: () => provider.callback(),
    async getInteraction(req, res) {
      try {
        const details = await provider.interactionDetails(req, res);
        const clientId = details?.params?.client_id;
        const prompt = details?.prompt?.name === 'create' ? 'create' : 'login';
        return typeof details?.uid === 'string' && typeof clientId === 'string'
          ? { uid: details.uid, clientId, prompt }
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
    async denyInteraction(req, res, error) {
      return toPath(
        await provider.interactionResult(req, res, { error, error_description: 'access denied' }),
      );
    },
  };
};
