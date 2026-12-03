import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import * as jose from 'jose';
import { buildApp, CLIENTS, REDIRECT_URI, RESOURCE, type AppOptions, type TestHooks } from '../../src/app.ts';
import { createPool } from '../../src/db.ts';

export { RESOURCE, REDIRECT_URI };
export const CLIENT_A = CLIENTS[0];
export const CLIENT_B = CLIENTS[1];

export async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

export async function makeKey(kid: string) {
  const { privateKey } = await jose.generateKeyPair('ES256', { extractable: true });
  const jwk = await jose.exportJWK(privateKey);
  return { ...jwk, kid, use: 'sig', alg: 'ES256' };
}

export const pool = createPool();

export async function resetDb() {
  await pool.query('TRUNCATE oidc_payloads, spike_accounts, spike_app_access, spike_sso_sessions');
  await pool.query(`INSERT INTO spike_accounts (id, email) VALUES ('acc-1','ana@nexo.test'), ('acc-2','sin-acceso@nexo.test')`);
  await pool.query(`INSERT INTO spike_app_access (account_id, client_id) VALUES ('acc-1','bff-a'), ('acc-1','bff-b')`);
}

export interface Server {
  app: any;
  provider: any;
  baseUrl: string;
  issuer: string;
  port: number;
  hooks: TestHooks;
  logs: string[];
  close(): Promise<void>;
}

export async function startServer(opts: Partial<AppOptions> & { jwks: { keys: any[] }; port?: number }): Promise<Server> {
  const port = opts.port ?? (await freePort());
  const logs: string[] = [];
  const hooks: TestHooks = opts.hooks ?? {};
  const issuer = `http://127.0.0.1:${port}/oidc`;
  const { app, provider } = await buildApp({
    issuer,
    pool,
    logStream: { write: (m: string) => void logs.push(m) },
    ...opts,
    hooks,
  });
  await app.listen({ port, host: '127.0.0.1' });
  return { app, provider, baseUrl: `http://127.0.0.1:${port}`, issuer, port, hooks, logs, close: () => app.close() };
}

// ---- Browser minimo con cookie jar que respeta el path (necesario para Q14) ----
interface Cookie { name: string; value: string; path: string; secure: boolean }

export class Browser {
  jar: Cookie[] = [];
  lastSetCookies: string[] = [];

  cookieHeader(url: URL): string {
    return this.jar
      .filter((c) => url.pathname.startsWith(c.path))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }

  store(res: Response) {
    const set = res.headers.getSetCookie();
    this.lastSetCookies.push(...set);
    for (const line of set) {
      const [pair, ...attrs] = line.split(';').map((s) => s.trim());
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      let path = '/';
      let secure = false;
      for (const a of attrs) {
        if (a.toLowerCase().startsWith('path=')) path = a.slice(5);
        if (a.toLowerCase() === 'secure') secure = true;
      }
      this.jar = this.jar.filter((c) => !(c.name === name && c.path === path));
      if (value) this.jar.push({ name, value, path, secure });
    }
  }

  async request(url: string, init: RequestInit = {}): Promise<Response> {
    const u = new URL(url);
    const headers = new Headers(init.headers);
    const cookie = this.cookieHeader(u);
    if (cookie) headers.set('cookie', cookie);
    const res = await fetch(url, { ...init, headers, redirect: 'manual' });
    this.store(res);
    return res;
  }

  // Sigue redirects hasta que el Location sale del servidor (el callback del BFF) o `stopAt` matchee.
  async follow(url: string, stopAt?: (u: URL) => boolean): Promise<{ res: Response; url: string; callback?: URL; hops: string[] }> {
    const hops: string[] = [];
    let current = url;
    for (let i = 0; i < 15; i++) {
      if (stopAt?.(new URL(current))) return { res: undefined as any, url: current, hops };
      const res = await this.request(current);
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        const next = new URL(loc, current);
        hops.push(next.toString());
        if (next.origin !== new URL(current).origin) return { res, url: current, callback: next, hops };
        current = next.toString();
        continue;
      }
      return { res, url: current, hops };
    }
    throw new Error('too many redirects');
  }
}

export function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export interface AuthParams {
  client?: typeof CLIENT_A;
  redirectUri?: string;
  scope?: string;
  resource?: string | null;
  challenge?: string | null;
  method?: string;
  extra?: Record<string, string>;
  state?: string;
  // undefined = consent (necesario para offline_access); null = sin parametro prompt
  prompt?: string | null;
}

export function authorizeUrl(s: Server, p: AuthParams & { challenge: string | null }) {
  const client = p.client ?? CLIENT_A;
  const q = new URLSearchParams({
    client_id: client.client_id,
    response_type: 'code',
    redirect_uri: p.redirectUri ?? client.redirect_uris[0],
    scope: p.scope ?? 'openid offline_access api',
    state: p.state ?? 'st-' + randomBytes(4).toString('hex'),
    nonce: 'n-' + randomBytes(4).toString('hex'),
  });
  if (p.prompt !== null) q.set('prompt', p.prompt ?? 'consent');
  if (p.resource !== null) q.set('resource', p.resource ?? RESOURCE);
  if (p.challenge !== null) {
    q.set('code_challenge', p.challenge);
    q.set('code_challenge_method', p.method ?? 'S256');
  }
  for (const [k, v] of Object.entries(p.extra ?? {})) q.set(k, v);
  return `${s.issuer}/auth?${q}`;
}

export interface FlowResult {
  callback?: URL;
  code?: string;
  error?: string;
  state?: string | null;
  verifier: string;
  hops: string[];
  finalStatus?: number;
  finalBody?: string;
  location?: string | null;
}

// Authorize -> interaccion del Portal (login con cuenta fija) -> code.
export async function runAuthorization(
  s: Server,
  browser: Browser,
  p: AuthParams & { email?: string; mode?: 'cookie' | 'id' } = {},
): Promise<FlowResult> {
  const { verifier, challenge } = pkcePair();
  const url = authorizeUrl(s, { ...p, challenge: p.challenge === undefined ? challenge : p.challenge });
  const first = await browser.follow(url, (u) => u.pathname.startsWith('/v1/portal/interactions/'));
  const out: FlowResult = { verifier, hops: first.hops };
  if (first.callback) return finish(out, first.callback);
  if (!new URL(first.url).pathname.startsWith('/v1/portal/interactions/')) {
    out.finalStatus = first.res?.status;
    out.finalBody = await first.res?.text();
    out.location = first.res?.headers.get('location');
    return out;
  }
  const interactionId = first.url.split('/').pop()!;
  const res = await browser.request(`${s.baseUrl}/v1/portal/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ interactionId, email: p.email ?? 'ana@nexo.test', mode: p.mode ?? 'id' }),
  });
  const body: any = await res.json();
  const continuation = body?.data?.continuation;
  if (!continuation) {
    out.finalStatus = res.status;
    out.finalBody = JSON.stringify(body);
    return out;
  }
  const done = await browser.follow(continuation);
  out.hops.push(...done.hops);
  if (done.callback) return finish(out, done.callback);
  out.finalStatus = done.res?.status;
  out.finalBody = await done.res?.text();
  return out;
}

function finish(out: FlowResult, cb: URL): FlowResult {
  out.callback = cb;
  out.code = cb.searchParams.get('code') ?? undefined;
  out.error = cb.searchParams.get('error') ?? undefined;
  out.state = cb.searchParams.get('state');
  return out;
}

export async function tokenRequest(
  s: Server,
  body: Record<string, string>,
  client = CLIENT_A,
  secret = client.client_secret,
) {
  const res = await fetch(`${s.issuer}/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: 'Basic ' + Buffer.from(`${client.client_id}:${secret}`).toString('base64'),
    },
    body: new URLSearchParams(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

export const exchangeCode = (s: Server, code: string, verifier: string | undefined, extra: Record<string, string | undefined> = {}, client = CLIENT_A) => {
  const body: Record<string, string> = { grant_type: 'authorization_code', code, redirect_uri: client.redirect_uris[0] };
  if (verifier !== undefined) body.code_verifier = verifier;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete body[k];
    else body[k] = v;
  }
  return tokenRequest(s, body, client);
};

export const refresh = (s: Server, refreshToken: string, client = CLIENT_A) =>
  tokenRequest(s, { grant_type: 'refresh_token', refresh_token: refreshToken }, client);

// Login completo -> tokens
export async function fullLogin(s: Server, p: Parameters<typeof runAuthorization>[2] = {}) {
  const browser = new Browser();
  const flow = await runAuthorization(s, browser, p);
  if (!flow.code) throw new Error('no code: ' + JSON.stringify({ ...flow, callback: flow.callback?.toString() }));
  const tok = await exchangeCode(s, flow.code, flow.verifier, {}, p.client ?? CLIENT_A);
  if (tok.status !== 200) throw new Error('token failed: ' + JSON.stringify(tok));
  return { browser, flow, tokens: tok.json };
}

export function jwksVerifier(s: Server) {
  return jose.createRemoteJWKSet(new URL(`${s.issuer}/jwks`), { cooldownDuration: 0, cacheMaxAge: 0 });
}

export async function grantIdOfRefresh(refreshToken: string): Promise<string> {
  const { rows } = await pool.query("SELECT grant_id FROM oidc_payloads WHERE kind='RefreshToken' AND id=$1", [refreshToken]);
  return rows[0]?.grant_id;
}

export async function countRows(kind: string, grantId?: string) {
  const { rows } = grantId
    ? await pool.query('SELECT count(*)::int AS n FROM oidc_payloads WHERE kind=$1 AND grant_id=$2', [kind, grantId])
    : await pool.query('SELECT count(*)::int AS n FROM oidc_payloads WHERE kind=$1', [kind]);
  return rows[0].n as number;
}
