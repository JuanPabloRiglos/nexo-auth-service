import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  CADDYFILE,
  type Echo,
  type Proxy,
  request,
  requireCaddy,
  SITE_HOST,
  startEcho,
  startProxy,
} from './harness.ts';

describe('proxy local (Caddy)', () => {
  let auth: Echo;
  let portal: Echo;
  let proxy: Proxy;
  const target = () => ({ httpsPort: proxy.httpsPort, ca: proxy.ca });

  before(async () => {
    auth = await startEcho('auth');
    portal = await startEcho('portal');
    proxy = await startProxy({ authPort: auth.port, portalPort: portal.port });
  });

  after(async () => {
    await proxy?.stop();
    await auth?.close();
    await portal?.close();
  });

  beforeEach(() => {
    auth.records.length = 0;
    portal.records.length = 0;
    auth.responseHeaders = {};
    portal.responseHeaders = {};
  });

  const upstreamOf = async (path: string): Promise<string> => {
    const res = await request(target(), { path });
    assert.equal(res.status, 200, `${path} debería llegar a un upstream`);
    return (JSON.parse(res.body) as { upstream: string }).upstream;
  };

  it('AUT-4-AC1 enruta /oidc/* y /v1/* a Auth y el resto al Portal', async () => {
    assert.equal(await upstreamOf('/oidc/.well-known/openid-configuration'), 'auth');
    assert.equal(await upstreamOf('/v1/x'), 'auth');
    assert.equal(await upstreamOf('/'), 'portal');
    assert.equal(await upstreamOf('/_astro/a.js'), 'portal');
    assert.equal(await upstreamOf('/oidc'), 'portal');
    assert.equal(await upstreamOf('/oidcx'), 'portal');
    assert.equal(await upstreamOf('/v1'), 'portal');
  });

  it('AUT-4-AC2 el upstream ve Host/X-Forwarded-* del proxy y nunca los del cliente', async () => {
    const spoof = {
      'x-forwarded-host': 'evil.test',
      'x-forwarded-proto': 'http',
      'x-forwarded-for': '203.0.113.9',
      forwarded: 'for=203.0.113.9;host=evil.test;proto=http',
      'x-forwarded-port': '9999',
      'x-forwarded-prefix': '/evil',
      'x-real-ip': '203.0.113.9',
      'x-forwarded-server': 'evil',
      'x-forwarded-ssl': 'off',
      'x-original-url': '/evil',
      'x-client-ip': '203.0.113.9',
    };
    for (const [echo, path] of [
      [auth, '/v1/x'],
      [portal, '/'],
    ] as const) {
      const res = await request(target(), { path, headers: spoof });
      assert.equal(res.status, 200);
      const [seen] = echo.records;
      assert.ok(seen, `${path} no llegó al eco`);
      assert.equal(seen.headers.host, SITE_HOST);
      assert.equal(seen.headers['x-forwarded-proto'], 'https');
      assert.equal(seen.headers['x-forwarded-host'], SITE_HOST);
      assert.match(String(seen.headers['x-forwarded-for']), /^(127\.0\.0\.1|::1)$/);
      for (const name of [
        'forwarded',
        'x-forwarded-port',
        'x-forwarded-prefix',
        'x-real-ip',
        'x-forwarded-server',
        'x-forwarded-ssl',
        'x-original-url',
        'x-client-ip',
      ]) {
        assert.equal(seen.headers[name], undefined, `${name} del cliente llegó a ${path}`);
      }
      echo.records.length = 0;
    }
  });

  describe('AUT-4-AC3 límite de body de 32 KiB a nivel de sitio', () => {
    const big = Buffer.alloc(33 * 1024, 0x61);
    const edge = Buffer.alloc(32768, 0x61);
    const over = Buffer.alloc(32769, 0x61);
    for (const path of ['/oidc/token', '/']) {
      for (const chunked of [false, true]) {
        const mode = chunked ? 'chunked' : 'Content-Length';
        it(`32768 bytes (${mode}) en POST ${path} llega al upstream completos`, async () => {
          const res = await request(target(), { method: 'POST', path, body: edge, chunked });
          assert.equal(res.status, 200);
          const echo = path === '/' ? portal : auth;
          assert.equal(echo.records[0]?.bytes, 32768);
        });

        it(`32769 bytes (${mode}) en POST ${path} da 413 y el upstream no recibe el body completo`, async () => {
          const res = await request(target(), {
            method: 'POST',
            path,
            body: over,
            chunked,
            expectContinue: true,
          });
          assert.equal(res.status, 413);
          const records = [...auth.records, ...portal.records];
          if (!chunked) {
            assert.equal(records.length, 0);
            return;
          }
          // Chunked: Caddy no conoce el tamaño de antemano, así que el request puede llegar al upstream, pero
          // cortado en 32768 bytes y sin completarse.
          for (const record of records) {
            assert.ok(record.bytes <= 32768, `el eco recibió ${record.bytes} bytes`);
            assert.equal(record.complete, false);
          }
        });
      }

      it(`Content-Length de 33 KiB en POST ${path} da 413 y el eco no registra nada`, async () => {
        const res = await request(target(), {
          method: 'POST',
          path,
          body: big,
          expectContinue: true,
        });
        assert.equal(res.status, 413);
        assert.equal(auth.records.length + portal.records.length, 0);
      });

      it(`33 KiB chunked en POST ${path} da 413 y el eco nunca recibe más de 32 KiB`, async () => {
        const res = await request(target(), { method: 'POST', path, body: big, chunked: true });
        assert.equal(res.status, 413);
        for (const record of [...auth.records, ...portal.records]) {
          assert.ok(record.bytes <= 32 * 1024, `el eco recibió ${record.bytes} bytes`);
        }
      });

      it(`1 KiB en POST ${path} llega al upstream`, async () => {
        const res = await request(target(), { method: 'POST', path, body: Buffer.alloc(1024, 0x61) });
        assert.equal(res.status, 200);
        const echo = path === '/' ? portal : auth;
        assert.equal(echo.records[0]?.bytes, 1024);
      });
    }

    it('un POST sin Content-Length ni body no rompe el matcher', async () => {
      const res = await request(target(), { method: 'POST', path: '/' });
      assert.equal(res.status, 200);
    });
  });

  it('AUT-4-AC4 /_astro/a.js sale con las 4 cabeceras de T7, sin HSTS, y respeta las del upstream', async () => {
    const plain = await request(target(), { path: '/_astro/a.js' });
    assert.equal(plain.headers['x-content-type-options'], 'nosniff');
    assert.equal(plain.headers['x-frame-options'], 'DENY');
    assert.equal(plain.headers['referrer-policy'], 'no-referrer');
    assert.equal(plain.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
    assert.equal(plain.headers['strict-transport-security'], undefined);
    assert.equal(plain.headers['alt-svc'], undefined, 'sin HTTP/3 no debe anunciar Alt-Svc');

    portal.responseHeaders = {
      'x-frame-options': 'SAMEORIGIN',
      'content-security-policy': "default-src 'none'",
    };
    const own = await request(target(), { path: '/_astro/a.js' });
    assert.equal(own.headers['x-frame-options'], 'SAMEORIGIN');
    assert.equal(own.headers['content-security-policy'], "default-src 'none'");
  });

  it('AUT-4-AC5 el proxy no responde por una IPv4 no loopback de la máquina', async (t) => {
    const external = Object.values(networkInterfaces())
      .flat()
      .find((i) => i && i.family === 'IPv4' && !i.internal);
    if (!external) {
      t.skip('la máquina no tiene una IPv4 no loopback');
      return;
    }
    await assert.rejects(
      request({ ...target(), host: external.address }, { path: '/' }),
      (error: NodeJS.ErrnoException) => error.code === 'ECONNREFUSED',
    );
  });
});

describe('AUT-4-AC5 prerrequisitos', () => {
  it('sin Caddy en el PATH falla con un mensaje que lo dice', () => {
    assert.throws(() => requireCaddy({ PATH: '', Path: '' }), /Falta Caddy/);
  });

  it('el Caddyfile valida', () => {
    requireCaddy();
    const result = spawnSync('caddy', ['validate', '--adapter', 'caddyfile', '--config', CADDYFILE], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  });
});
