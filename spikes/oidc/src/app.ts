import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import middie from '@fastify/middie';
import Provider, { errors, interactionPolicy } from 'oidc-provider';
import type pg from 'pg';
import { createAdapterFactory, type AdapterHooks } from './adapter.ts';

export const RESOURCE = 'https://api.nexo.test';
export const REDIRECT_URI = 'https://bff.nexo.test/cb';

export const CLIENTS = [
  {
    client_id: 'bff-a',
    client_secret: 'secret-a-0123456789abcdef0123456789abcdef',
    redirect_uris: [REDIRECT_URI],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'client_secret_basic',
  },
  {
    client_id: 'bff-b',
    client_secret: 'secret-b-0123456789abcdef0123456789abcdef',
    redirect_uris: ['https://other.nexo.test/cb'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'client_secret_basic',
  },
];

export interface TestHooks extends AdapterHooks {
  // Q9: hook async que corre ENTRE la decision (findAccount con token) y el calculo de iat/exp.
  beforeTokenSign?: () => Promise<void> | void;
  // Instante (epoch s) de la ultima revalidacion de estado, usado por ttl.AccessToken.
  onDecision?: (tDecision: number) => void;
  // Q13: rate limit de prueba (onRequest global). true = cortar con 429.
  rateLimit?: (req: any) => boolean;
}

export interface AppOptions {
  issuer: string;
  jwks: { keys: any[] };
  pool: pg.Pool;
  hooks?: TestHooks;
  // Q14 opcion A: override del path de la cookie _interaction.
  interactionCookiePath?: string;
  logStream?: { write(msg: string): void };
}

const epoch = () => Math.floor(Date.now() / 1000);
export const SESSION_ABSOLUTE_S = 8 * 3600;
export const SESSION_IDLE_S = 30 * 60;

export async function buildApp(opts: AppOptions) {
  const { pool } = opts;
  const hooks: TestHooks = opts.hooks ?? {};
  const Adapter = createAdapterFactory(pool, { afterFind: (k, i, f) => hooks.afterFind?.(k, i, f) });

  const app = Fastify({
    logger: opts.logStream ? { level: 'info', stream: opts.logStream } : false,
    genReqId: () => randomUUID(),
    requestIdHeader: false, // el request ID lo asigna el servidor
    trustProxy: true,
    forceCloseConnections: true,
  });

  // Hooks globales (rate limit / limites) registrados ANTES de middie: en Fastify el orden de
  // registro de los hooks onRequest es el orden de ejecucion.
  app.addHook('onRequest', async (request, reply) => {
    (request.raw as any).reqId = request.id; // para correlacionar logs del provider
    if (hooks.rateLimit?.(request)) {
      reply.code(429).header('retry-after', '1').send({ error: { code: 'rate_limited', requestId: request.id } });
      return reply;
    }
  });

  async function findAccount(ctx: any, sub: string, token?: any) {
    const { rows } = await pool.query('SELECT id, email, suspended FROM spike_accounts WHERE id=$1', [sub]);
    const acc = rows[0];
    if (!acc) return undefined;
    if (token) {
      // Revalidacion en code exchange y en cada refresh (Q8b, Q8c): la libreria llama a
      // findAccount(ctx, sub, token) desde validateAccount() ANTES de consumir/rotar.
      if (acc.suspended) return undefined;
      if (token.clientId) {
        const a = await pool.query('SELECT 1 FROM spike_app_access WHERE account_id=$1 AND client_id=$2', [sub, token.clientId]);
        if (a.rowCount === 0) return undefined;
      }
      // Sesion central: idle 30 min en codigo propio (Q10b). Clave: sessionUid del token.
      if (token.sessionUid) {
        const now = new Date();
        const s = await pool.query('SELECT last_seen_at FROM spike_sso_sessions WHERE session_uid=$1', [token.sessionUid]);
        if (s.rowCount === 0) {
          await pool.query('INSERT INTO spike_sso_sessions VALUES ($1,$2,$3,$3)', [token.sessionUid, sub, now]);
        } else {
          const idle = (now.getTime() - new Date(s.rows[0].last_seen_at).getTime()) / 1000;
          if (idle > SESSION_IDLE_S) return undefined;
          await pool.query('UPDATE spike_sso_sessions SET last_seen_at=$2 WHERE session_uid=$1', [token.sessionUid, now]);
        }
      }
      // Instante de la decision para exp (Q9)
      const t = epoch();
      if (ctx) {
        ctx.state ??= {};
        ctx.state.tDecision = t;
      }
      hooks.onDecision?.(t);
    }
    return {
      accountId: acc.id,
      async claims() {
        return { sub: acc.id, email: acc.email };
      },
    };
  }

  // AC3/AC4: policy de login que vuelve a pedir interaccion si el usuario esta suspendido
  // o no tiene ApplicationAccess para el client, incluso con sesion SSO vigente.
  const policy = interactionPolicy.base();
  policy.get('login').checks.unshift(
    new interactionPolicy.Check('no_app_access', 'user suspended or without application access', async (ctx: any) => {
      const accountId = ctx.oidc.session?.accountId;
      if (!accountId) return interactionPolicy.Check.NO_NEED_TO_PROMPT;
      const { rows } = await pool.query(
        `SELECT a.suspended, (SELECT count(*) FROM spike_app_access x WHERE x.account_id=a.id AND x.client_id=$2) AS n
         FROM spike_accounts a WHERE a.id=$1`,
        [accountId, ctx.oidc.client.clientId],
      );
      const r = rows[0];
      return !r || r.suspended || Number(r.n) === 0 ? interactionPolicy.Check.REQUEST_PROMPT : interactionPolicy.Check.NO_NEED_TO_PROMPT;
    }),
  );

  const provider = new Provider(opts.issuer, {
    adapter: Adapter as any,
    clients: CLIENTS as any,
    jwks: opts.jwks as any,
    findAccount,
    pkce: { required: () => true },
    allowOmittingSingleRegisteredRedirectUri: false,
    rotateRefreshToken: true,
    clockTolerance: 0, // default 15 s de gracia sobre exp de artefactos guardados: lo apagamos (AC4)
    expiresWithSession: async () => true, // offline_access tambien muere con la sesion (Q10b)
    claims: { openid: ['sub'], email: ['email'] },
    clientDefaults: { id_token_signed_response_alg: 'ES256' },
    cookies: {
      keys: ['spike-cookie-key-0123456789abcdef'],
      short: opts.interactionCookiePath
        ? { httpOnly: true, sameSite: 'lax', path: opts.interactionCookiePath }
        : { httpOnly: true, sameSite: 'lax' },
    },
    interactions: {
      url: (_ctx: any, interaction: any) => `/v1/portal/interactions/${interaction.uid}`,
      policy,
    },
    features: {
      devInteractions: { enabled: false },
      revocation: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: async (_ctx: any, _client: any, oneOf: any) => oneOf ?? RESOURCE,
        useGrantedResource: async () => true,
        getResourceServerInfo: async (_ctx: any, resource: string) => {
          // Q9: este hook corre despues de la decision y antes de calcular iat/exp.
          await hooks.beforeTokenSign?.();
          if (resource !== RESOURCE) throw new errors.InvalidTarget();
          return { scope: 'api', audience: RESOURCE, accessTokenTTL: 300, accessTokenFormat: 'jwt' } as any;
        },
      },
    },
    ttl: {
      AccessToken: (ctx: any, token: any) => {
        // Q9: exp = t_decision + 300 aunque haya pasado tiempo entre la decision y la firma.
        const t = ctx?.state?.tDecision;
        const base = token.resourceServer?.accessTokenTTL ?? 300;
        return t === undefined ? base : Math.max(1, base - (epoch() - t));
      },
      Session: SESSION_ABSOLUTE_S, // absoluta 8 h (Q10b); idle en findAccount
      Grant: SESSION_ABSOLUTE_S * 4,
      RefreshToken: SESSION_ABSOLUTE_S,
      AuthorizationCode: 60,
      IdToken: 300,
      Interaction: 600,
    },
  } as any);
  provider.proxy = true; // detras del reverse proxy publico (Q13)

  // Q13c: el request ID llega al log
  provider.on('grant.success', (ctx: any) => app.log.info({ reqId: ctx.req.reqId, route: 'oidc-token' }, 'oidc grant.success'));
  provider.on('server_error', (ctx: any, err: Error) => app.log.error({ reqId: ctx.req.reqId, err: err.message }, 'oidc server_error'));

  await app.register(middie);
  app.use('/oidc', provider.callback() as any);

  // --- Stand-in del Portal (Q14), con las rutas exactas de mvp-contracts.md:29-30 ---
  async function completeInteraction(interaction: any, email: string) {
    const params = interaction.params;
    const { rows } = await pool.query('SELECT id, suspended FROM spike_accounts WHERE email=$1', [email]);
    const acc = rows[0];
    let allowed = false;
    if (acc && !acc.suspended) {
      const a = await pool.query('SELECT 1 FROM spike_app_access WHERE account_id=$1 AND client_id=$2', [acc.id, params.client_id]);
      allowed = a.rowCount === 1;
    }
    if (!allowed) {
      interaction.result = { error: 'access_denied', error_description: 'no access' };
    } else {
      const grant = new provider.Grant({ accountId: acc.id, clientId: params.client_id });
      const scopes = String(params.scope ?? 'openid').split(' ');
      grant.addOIDCScope(scopes.filter((s) => s !== 'api').join(' '));
      if (scopes.includes('api')) grant.addResourceScope(params.resource ?? RESOURCE, 'api');
      const grantId = await grant.save();
      interaction.result = { login: { accountId: acc.id, remember: true }, consent: { grantId } };
    }
    await interaction.save(interaction.exp - epoch());
    return interaction.returnTo as string;
  }

  app.get('/v1/portal/interactions/:interactionId', async (request, reply) => {
    // La cookie _interaction llega solo si su path cubre esta URL.
    try {
      const details = await provider.interactionDetails(request.raw, reply.raw);
      return { data: { interactionId: details.uid, prompt: details.prompt.name, clientId: (details.params as any).client_id } };
    } catch {
      return reply.code(404).send({ error: { code: 'not_found', requestId: request.id } });
    }
  });

  app.post('/v1/portal/sessions', async (request, reply) => {
    const body = request.body as { interactionId?: string; email?: string; mode?: 'cookie' | 'id' };
    try {
      if (body.mode === 'cookie') {
        // Opcion A: depende de la cookie _interaction
        const details = await provider.interactionDetails(request.raw, reply.raw);
        const returnTo = await completeInteraction(details, body.email!);
        return { data: { continuation: returnTo } };
      }
      // Opcion B: resolver por interactionId del body, sin cookie
      const interaction = await provider.Interaction.find(body.interactionId!);
      if (!interaction) return reply.code(404).send({ error: { code: 'not_found', requestId: request.id } });
      const returnTo = await completeInteraction(interaction, body.email!);
      return { data: { continuation: returnTo } };
    } catch (e: any) {
      return reply.code(404).send({ error: { code: 'not_found', requestId: request.id, hint: e.message } });
    }
  });

  // Ruta propia con envelope (Q13b)
  app.get('/v1/ping', async (request) => ({ data: { ok: true }, meta: { requestId: request.id } }));

  return { app, provider };
}

// Revocar un grant "por codigo" (lo que haria el logout central): destruye el Grant y todos
// sus tokens usando APIs publicas de los modelos de la libreria.
export async function revokeGrantFamily(provider: any, grantId: string) {
  await Promise.all([
    provider.Grant.find(grantId).then((g: any) => g?.destroy()),
    provider.AccessToken.revokeByGrantId(grantId),
    provider.RefreshToken.revokeByGrantId(grantId),
    provider.AuthorizationCode.revokeByGrantId(grantId),
  ]);
}
