import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import pg from 'pg';

import { buildApp } from '../../src/app.ts';
import { createPiiHasher, type PiiHasher } from '../../src/identity/pii-hash.ts';
import { generateDevKeys } from '../../src/cli/dev-keys.ts';
import { runSeed } from '../../src/cli/seed-dev.ts';
import { loadConfig, type AuthConfig } from '../../src/shared/config.ts';
import { createPool } from '../../src/shared/db.ts';
import type { OidcTestHooks } from '../../src/oidc/index.ts';
import { createFakeMailer, type FakeMailer } from '../helpers/fake-mailer.ts';
import { captureLogs } from '../helpers/logs.ts';
import { createMigratedDb, type EphemeralDb } from './ephemeral.ts';

export const TENANT_ID = '0198a0b2-0000-7000-8000-0000000000a6';
export const CLIENT_ID = 'brujula-test';
export const REDIRECT_URI = 'http://localhost:5173/auth/callback';
export const EMAIL = 'dev@example.com';
export const PASSWORD = 'una-clave-de-prueba-larga';

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

export type Stack = {
  app: ReturnType<typeof buildApp>;
  db: pg.Pool;
  baseUrl: string;
  issuer: string;
  port: number;
  clientSecret: string;
  applicationId: string;
  userId: string;
  logs: ReturnType<typeof captureLogs>;
  mailer: FakeMailer;
  jwks: { keys: Record<string, unknown>[] };
  config: AuthConfig;
  // AUT-32: el mismo hasher de PII que usa la app (mismo PII_HASH_KEY).
  pii: PiiHasher;
  env: Record<string, string>;
  close: () => Promise<void>;
};

export type StackOptions = {
  hooks?: OidcTestHooks;
  clientSecretPlaceholder?: string;
  // Variables extra de la config (límites de AUT-8); por defecto rigen los defaults.
  // Un valor `undefined` saca la variable del entorno (probar defaults).
  env?: Record<string, string | undefined>;
  // AUT-32: retardo de la primera corrida de la limpieza (default 60 s); solo tests.
  cleanup?: { firstRunDelayMs: number; batchSize?: number };
  // AUT-29: un mailer propio (con compuerta o fallas a pedido); por defecto el FakeMailer simple.
  mailer?: FakeMailer;
};

// Base efímera migrada + seed real + app en 127.0.0.1:<puerto libre>. Sin Portal real.
export const startStack = async (options: StackOptions = {}): Promise<Stack> => {
  const ephemeral: EphemeralDb = await createMigratedDb();
  const port = await freePort();
  const keys = generateDevKeys();
  const env: Record<string, string | undefined> = {
    NODE_ENV: 'test',
    DATABASE_URL: ephemeral.url,
    HOST: '127.0.0.1',
    PORT: String(port),
    LOG_LEVEL: 'info',
    // Docker sobre Windows a veces tarda más que los 2 s de producción (query_timeout = +500 ms).
    DB_STATEMENT_TIMEOUT_MS: '10000',
    OIDC_ISSUER: `http://127.0.0.1:${port}/oidc`,
    OIDC_JWKS: keys.jwks,
    OIDC_COOKIE_KEYS: keys.cookieKeys,
    // AUT-17 AC4: explícito, ningún test db se apoya en que falte.
    OIDC_LOGOUT_UI: 'library',
    MAIL_SMTP_URL: 'smtp://127.0.0.1:1025',
    MAIL_FROM: 'Nexo <no-reply@nexo.localhost>',
    SIGNUP_CODE_KEY: keys.signupCodeKey,
    PII_HASH_KEY: keys.piiHashKey,
    // AUT-32: sin limpieza en proceso salvo que el test la pida (los tests de db no esperan filas borradas).
    CLEANUP_INTERVAL_S: '0',
    ...(options.env ?? {}),
  };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  const result = loadConfig(env);
  if (!result.ok) throw new Error(`config de test inválida: ${JSON.stringify(result.errors)}`);

  let stdout = '';
  const code = await runSeed({
    env: {
      ...env,
      SEED_TENANT_ID: TENANT_ID,
      SEED_TENANT_NAME: 'Empresa de prueba',
      SEED_APP_SLUG: 'brujula',
      SEED_APP_NAME: 'Brújula',
      SEED_CLIENT_ID: CLIENT_ID,
      SEED_CLIENT_REDIRECT_URIS: REDIRECT_URI,
      SEED_USER_EMAIL: EMAIL,
      SEED_USER_PASSWORD: PASSWORD,
    },
    argv: [],
    createPool,
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    logger: { info: () => undefined, error: () => undefined },
  });
  if (code !== 0) throw new Error('el seed falló');
  const clientSecret = /SEED_CLIENT_SECRET=(\S+)/.exec(stdout)?.[1];
  if (!clientSecret) throw new Error('el seed no entregó el secreto');

  const logs = captureLogs();
  const mailer = options.mailer ?? createFakeMailer();
  const app = buildApp(result.config, {
    logStream: logs.stream,
    mailer,
    ...(options.cleanup ? { cleanup: options.cleanup } : {}),
    oidc: {
      ...(options.hooks ? { hooks: options.hooks } : {}),
      ...(options.clientSecretPlaceholder ? { clientSecretPlaceholder: options.clientSecretPlaceholder } : {}),
    },
  });
  await app.listen({ host: '127.0.0.1', port });

  const db = new pg.Pool({ connectionString: ephemeral.url, max: 4 });
  const ids = await db.query<{ app_id: string; user_id: string }>(
    `SELECT (SELECT id FROM applications LIMIT 1) AS app_id, (SELECT user_id FROM user_emails LIMIT 1) AS user_id`,
  );
  return {
    app,
    db,
    baseUrl: `http://127.0.0.1:${port}`,
    issuer: `http://127.0.0.1:${port}/oidc`,
    port,
    clientSecret,
    applicationId: ids.rows[0]?.app_id as string,
    userId: ids.rows[0]?.user_id as string,
    logs,
    mailer,
    jwks: JSON.parse(keys.jwks) as { keys: Record<string, unknown>[] },
    config: result.config,
    pii: createPiiHasher(result.config.piiHashKey),
    env: env as Record<string, string>,
    close: async () => {
      await app.close();
      await db.end();
      await ephemeral.drop();
    },
  };
};

// ---- Browser mínimo: cookie jar que respeta el path (necesario para `_interaction`) ----
type Cookie = { name: string; value: string; path: string; attrs: string[] };

export class Browser {
  jar: Cookie[] = [];
  setCookies: string[] = [];
  defaultHeaders: Record<string, string> = {};

  cookie(name: string): string | undefined {
    return this.jar.find((c) => c.name === name)?.value;
  }

  async request(url: string, init: RequestInit = {}): Promise<Response> {
    const u = new URL(url);
    const headers = new Headers({ ...this.defaultHeaders, ...(init.headers as Record<string, string> | undefined) });
    const cookie = this.jar
      .filter((c) => u.pathname.startsWith(c.path))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
    if (cookie) headers.set('cookie', cookie);
    const res = await fetch(url, { ...init, headers, redirect: 'manual' });
    for (const line of res.headers.getSetCookie()) {
      this.setCookies.push(line);
      const [pair = '', ...attrs] = line.split(';').map((s) => s.trim());
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      const path = attrs.find((a) => a.toLowerCase().startsWith('path='))?.slice(5) ?? '/';
      this.jar = this.jar.filter((c) => !(c.name === name && c.path === path));
      if (value) this.jar.push({ name, value, path, attrs });
    }
    return res;
  }

  // Sigue redirects del mismo origen; devuelve el primero que sale del servidor (el callback del BFF).
  async follow(url: string): Promise<{ res: Response | undefined; url: string; callback?: URL; hops: string[] }> {
    const hops: string[] = [];
    let current = url;
    for (let i = 0; i < 15; i++) {
      const res = await this.request(current);
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        const next = new URL(loc, current);
        hops.push(next.toString());
        // La página /login/<uid> o /registro/<uid> es del Portal (Astro): acá no existe, el test se frena en el 303.
        if (next.pathname.startsWith('/login/') || next.pathname.startsWith('/registro/')) return { res, url: current, hops };
        if (next.origin !== new URL(current).origin) return { res, url: current, callback: next, hops };
        current = next.toString();
        continue;
      }
      return { res, url: current, hops };
    }
    throw new Error('too many redirects');
  }
}

export const pkcePair = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

export type AuthorizeParams = {
  redirectUri?: string;
  scope?: string;
  resource?: string | null;
  challenge?: string | null;
  method?: string;
  prompt?: string;
  state?: string;
  nonce?: string;
  maxAge?: string;
  clientId?: string;
};

export const authorizeUrl = (issuer: string, p: AuthorizeParams): string => {
  const q = new URLSearchParams({
    client_id: p.clientId ?? CLIENT_ID,
    response_type: 'code',
    scope: p.scope ?? 'openid email api',
    state: p.state ?? 'st-' + randomBytes(4).toString('hex'),
    nonce: p.nonce ?? 'n-' + randomBytes(4).toString('hex'),
  });
  if (p.redirectUri !== undefined) q.set('redirect_uri', p.redirectUri);
  if (p.prompt) q.set('prompt', p.prompt);
  if (p.maxAge) q.set('max_age', p.maxAge);
  if (p.resource) q.set('resource', p.resource);
  if (p.challenge) {
    q.set('code_challenge', p.challenge);
    q.set('code_challenge_method', p.method ?? 'S256');
  }
  return `${issuer}/auth?${q.toString()}`;
};

export type Flow = {
  verifier: string;
  state: string;
  nonce: string;
  code?: string;
  error?: string;
  callback?: URL;
  interactionUrl?: string;
  loginResponse?: { status: number; body: any };
  status?: number;
  location?: string | null;
};

// authorize -> (interacción) -> login -> code. Si no hay interacción (SSO) devuelve el callback directo.
export const runAuthorization = async (
  stack: Stack,
  browser: Browser,
  p: AuthorizeParams & { email?: string; password?: string } = {},
): Promise<Flow> => {
  const { verifier, challenge } = pkcePair();
  const state = p.state ?? 'st-' + randomBytes(4).toString('hex');
  const nonce = p.nonce ?? 'n-' + randomBytes(4).toString('hex');
  const url = authorizeUrl(stack.issuer, {
    redirectUri: REDIRECT_URI,
    challenge,
    resource: null,
    ...p,
    state,
    nonce,
  });
  const flow: Flow = { verifier, state, nonce };
  const first = await browser.follow(url);
  const finish = (cb: URL): Flow => {
    flow.callback = cb;
    flow.code = cb.searchParams.get('code') ?? undefined;
    flow.error = cb.searchParams.get('error') ?? undefined;
    return flow;
  };
  if (first.callback) return finish(first.callback);
  const last = new URL(first.url);
  flow.status = first.res?.status;
  flow.location = first.res?.headers.get('location');
  if (first.res && first.res.status >= 300 && first.res.status < 400 && flow.location) {
    const target = new URL(flow.location, first.url);
    if (target.pathname.startsWith('/login/')) {
      flow.interactionUrl = target.toString();
    }
  }
  if (!flow.interactionUrl) {
    if (last.pathname.startsWith('/login/')) flow.interactionUrl = last.toString();
    else return flow;
  }
  const interactionId = new URL(flow.interactionUrl).pathname.split('/').pop() as string;
  const res = await browser.request(`${stack.baseUrl}/v1/portal/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(stack.issuer).origin },
    body: JSON.stringify({ interactionId, email: p.email ?? EMAIL, password: p.password ?? PASSWORD }),
  });
  const body = (await res.json()) as any;
  flow.loginResponse = { status: res.status, body };
  const continuation = body?.data?.continuation as string | undefined;
  if (!continuation) return flow;
  const done = await browser.follow(`${stack.baseUrl}${continuation}`);
  if (done.callback) return finish(done.callback);
  flow.status = done.res?.status;
  return flow;
};

export const tokenRequest = async (
  stack: Stack,
  body: Record<string, string>,
  secret: string = stack.clientSecret,
  clientId: string = CLIENT_ID,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; json: any }> => {
  const res = await fetch(`${stack.issuer}/token`, {
    method: 'POST',
    headers: {
      ...extraHeaders,
      'content-type': 'application/x-www-form-urlencoded',
      authorization: 'Basic ' + Buffer.from(`${clientId}:${secret}`).toString('base64'),
    },
    body: new URLSearchParams(body),
  });
  return { status: res.status, json: await res.json() };
};

export const exchangeCode = (stack: Stack, code: string, verifier: string) =>
  tokenRequest(stack, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: verifier });

// ---- Helpers de AUT-8 ----

// authorize -> 303 a /login/<uid>: devuelve el interactionId (queda la cookie `_interaction` en el browser).
export const startInteraction = async (stack: Stack, browser: Browser): Promise<string> => {
  const url = authorizeUrl(stack.issuer, { redirectUri: REDIRECT_URI, challenge: pkcePair().challenge, resource: null });
  const first = await browser.follow(url);
  const location = first.res?.headers.get('location');
  if (!location) throw new Error('no hubo redirect a /login');
  return new URL(location, url).pathname.split('/').pop() as string;
};

export type LoginResult = { status: number; headers: Headers; body: any };

export const postLogin = async (
  stack: Stack,
  browser: Browser,
  interactionId: string,
  email: string,
  password: string,
  headers: Record<string, string> = {},
): Promise<LoginResult> => {
  const res = await browser.request(`${stack.baseUrl}/v1/portal/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(stack.issuer).origin, ...headers },
    body: JSON.stringify({ interactionId, email, password }),
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
};

// Crea un user con email (y credencial si hay password). Hashea con Argon2 real.
export const createUser = async (
  stack: Stack,
  options: { email: string; password?: string; status?: 'active' | 'suspended' },
): Promise<string> => {
  const { hashPassword } = await import('../../src/identity/password.ts');
  const { rows } = await stack.db.query<{ id: string }>('INSERT INTO users (status) VALUES ($1) RETURNING id', [
    options.status ?? 'active',
  ]);
  const id = rows[0]?.id as string;
  await stack.db.query('INSERT INTO user_emails (user_id, email_normalized, is_primary) VALUES ($1, $2, true)', [
    id,
    options.email,
  ]);
  if (options.password !== undefined) {
    await stack.db.query("INSERT INTO credentials (user_id, kind, secret_hash) VALUES ($1, 'password', $2)", [
      id,
      await hashPassword(options.password),
    ]);
  }
  return id;
};

export const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();
