import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CADDYFILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'Caddyfile');
export const SITE_HOST = 'auth.localhost';

/** Falla con un mensaje claro si Caddy no está en el PATH (nunca pasa en verde sin el binario). */
export function requireCaddy(env: NodeJS.ProcessEnv = process.env): string {
  const result = spawnSync('caddy', ['version'], { env, encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error(
      'Falta Caddy en el PATH: los tests del proxy lo necesitan (winget install CaddyServer.Caddy).',
    );
  }
  return result.stdout.trim();
}

export interface EchoRecord {
  upstream: string;
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  bytes: number;
  /** true si el body llegó completo (un request cortado a mitad nunca llega a 'end'). */
  complete: boolean;
}

export interface Echo {
  port: number;
  records: EchoRecord[];
  /** Cabeceras que el eco agrega a la respuesta (cada caso las setea y las limpia). */
  responseHeaders: Record<string, string>;
  close(): Promise<void>;
}

export async function startEcho(name: string): Promise<Echo> {
  const records: EchoRecord[] = [];
  const echo: Echo = { port: 0, records, responseHeaders: {}, close: async () => {} };
  const server = http.createServer((req, res) => {
    const record: EchoRecord = {
      upstream: name,
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
      bytes: 0,
      complete: false,
    };
    records.push(record);
    req.on('data', (chunk: Buffer) => {
      record.bytes += chunk.length;
    });
    req.on('error', () => {});
    req.on('end', () => {
      record.complete = true;
      res.writeHead(200, { 'content-type': 'application/json', ...echo.responseHeaders });
      res.end(JSON.stringify(record));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  echo.port = (server.address() as AddressInfo).port;
  echo.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return echo;
}

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export interface Proxy {
  httpsPort: number;
  ca: string;
  stop(): Promise<void>;
}

export interface ProxyOptions {
  authPort: number;
  portalPort: number;
}

export async function startProxy(options: ProxyOptions): Promise<Proxy> {
  requireCaddy();
  const httpsPort = await freePort();
  // XDG_DATA_HOME aislado: la CA del test no toca %AppData%\Caddy.
  const dataHome = mkdtempSync(join(tmpdir(), 'aut4-caddy-'));
  const child: ChildProcess = spawn('caddy', ['run', '--adapter', 'caddyfile', '--config', CADDYFILE], {
    env: {
      ...process.env,
      XDG_DATA_HOME: dataHome,
      AUTH_UPSTREAM: `127.0.0.1:${options.authPort}`,
      PORTAL_UPSTREAM: `127.0.0.1:${options.portalPort}`,
      PROXY_HTTPS_PORT: String(httpsPort),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const rootCrt = join(dataHome, 'caddy', 'pki', 'authorities', 'local', 'root.crt');
  const stop = async (): Promise<void> => {
    if (child.exitCode === null) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill();
      await exited;
    }
    rmSync(dataHome, { recursive: true, force: true });
  };
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Caddy terminó al arrancar:\n${stderr}`);
    if (existsSync(rootCrt)) {
      const ca = readFileSync(rootCrt, 'utf8');
      try {
        const res = await request({ httpsPort, ca }, { path: '/__ready' });
        if (res.status > 0) return { httpsPort, ca, stop };
      } catch {
        // todavía sin certificado o sin listener
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await stop();
  throw new Error(`Caddy no quedó listo en 30 s:\n${stderr}`);
}

export interface RequestOptions {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  /** Body con Content-Length (o sin él si `chunked`). */
  body?: Buffer;
  chunked?: boolean;
  /** Manda `Expect: 100-continue` y el body recién tras el `continue`: un 413 temprano no corta al cliente a mitad de la escritura. */
  expectContinue?: boolean;
}

export interface Response {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/**
 * Cliente `node:https` contra 127.0.0.1 con SNI y Host = auth.localhost y la CA del proxy como `ca`
 * (nunca rejectUnauthorized:false). Node en Windows no resuelve *.localhost, por eso se conecta por IP.
 */
export function request(
  target: { httpsPort: number; ca: string; host?: string },
  options: RequestOptions,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: SITE_HOST, ...options.headers };
    if (options.body && !options.chunked) headers['content-length'] = String(options.body.length);
    const expectContinue = Boolean(options.body && !options.chunked && options.expectContinue);
    if (expectContinue) headers.expect = '100-continue';
    const req = https.request(
      {
        host: target.host ?? '127.0.0.1',
        port: target.httpsPort,
        servername: SITE_HOST,
        method: options.method ?? 'GET',
        path: options.path,
        headers,
        ca: target.ca,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (options.body) {
      if (options.chunked) {
        const step = 1024;
        for (let i = 0; i < options.body.length; i += step) req.write(options.body.subarray(i, i + step));
        req.end();
      } else if (expectContinue) {
        const body = options.body;
        req.once('continue', () => req.end(body));
      } else {
        req.end(options.body);
      }
    } else {
      req.end();
    }
  });
}
