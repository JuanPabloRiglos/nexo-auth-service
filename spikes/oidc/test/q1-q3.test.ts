import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as jose from 'jose';
import * as oc from 'openid-client';
import {
  Browser, CLIENT_A, CLIENT_B, REDIRECT_URI, RESOURCE, authorizeUrl, exchangeCode, jwksVerifier, makeKey,
  pkcePair, resetDb, runAuthorization, startServer, tokenRequest, countRows, pool, type Server,
} from './helpers/harness.ts';

let s: Server;
beforeAll(async () => {
  s = await startServer({ jwks: { keys: [await makeKey('k1')] } });
});
afterAll(async () => {
  await s.close();
});
beforeEach(resetDb);

describe('Q1 login completo Code + PKCE S256 desde BFF confidencial', () => {
  it('Q1 openid-client: code + PKCE S256 + client_secret, ID token y access token JWT por audience', async () => {
    const config = await oc.discovery(new URL(s.issuer), CLIENT_A.client_id, CLIENT_A.client_secret, undefined, {
      execute: [oc.allowInsecureRequests],
    });
    const verifier = oc.randomPKCECodeVerifier();
    const challenge = await oc.calculatePKCECodeChallenge(verifier);
    const state = oc.randomState();
    const nonce = oc.randomNonce();
    const url = oc.buildAuthorizationUrl(config, {
      redirect_uri: REDIRECT_URI, scope: 'openid offline_access api', resource: RESOURCE, prompt: 'consent',
      code_challenge: challenge, code_challenge_method: 'S256', state, nonce,
    });
    const browser = new Browser();
    // Reusar el flujo manual a partir de la URL generada por openid-client
    const first = await browser.follow(url.toString(), (u) => u.pathname.startsWith('/v1/portal/interactions/'));
    const interactionId = first.url.split('/').pop();
    const r = await browser.request(`${s.baseUrl}/v1/portal/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ interactionId, email: 'ana@nexo.test' }),
    });
    const { data } = (await r.json()) as any;
    const done = await browser.follow(data.continuation);
    expect(done.callback!.origin + done.callback!.pathname).toBe(REDIRECT_URI);

    const tokens = await oc.authorizationCodeGrant(config, done.callback!, {
      pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce, idTokenExpected: true,
    }, { resource: RESOURCE });

    // ID token: iss / aud / exp (openid-client ya valido firma, iss, aud y exp)
    const claims = tokens.claims()!;
    expect(claims.iss).toBe(s.issuer);
    expect(claims.aud).toBe(CLIENT_A.client_id);
    expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(claims.sub).toBe('acc-1');

    // Access token JWT con aud = resource pedido
    const at = await jose.jwtVerify(tokens.access_token, jwksVerifier(s), { issuer: s.issuer, audience: RESOURCE });
    expect(at.payload.aud).toBe(RESOURCE);
    expect(at.payload.client_id).toBe(CLIENT_A.client_id);
    expect(at.protectedHeader.typ).toBe('at+jwt');
    expect(tokens.refresh_token).toBeTruthy();
  });

  it('Q1 un resource no permitido se rechaza con invalid_target', async () => {
    const { challenge } = pkcePair();
    const url = authorizeUrl(s, { challenge, resource: 'https://evil.example' });
    const res = await new Browser().follow(url);
    // El redirect_uri es valido: el error vuelve por redirect al callback
    expect(res.callback?.searchParams.get('error')).toBe('invalid_target');
  });
});

describe('Q2 canje del code estricto', () => {
  it('Q2a authorize sin code_challenge falla (cliente confidencial)', async () => {
    const f = await runAuthorization(s, new Browser(), { challenge: null });
    expect(f.code).toBeUndefined();
    expect(f.error).toBe('invalid_request');
  });
  it('Q2a authorize con method plain falla', async () => {
    const f = await runAuthorization(s, new Browser(), { challenge: 'x'.repeat(43), method: 'plain' });
    expect(f.code).toBeUndefined();
    expect(f.error).toBe('invalid_request');
  });
  it('Q2b downgrade: challenge en authorize y token sin code_verifier da invalid_grant', async () => {
    const f = await runAuthorization(s, new Browser());
    const r = await exchangeCode(s, f.code!, undefined);
    expect(r.status).toBe(400);
    expect(r.json.error).toBe('invalid_grant');
  });
  it('Q2c verifier incorrecto da invalid_grant', async () => {
    const f = await runAuthorization(s, new Browser());
    const r = await exchangeCode(s, f.code!, pkcePair().verifier);
    expect(r.json.error).toBe('invalid_grant');
  });
  it('Q2d replay del code da invalid_grant y revoca los tokens del primer canje', async () => {
    const f = await runAuthorization(s, new Browser());
    const first = await exchangeCode(s, f.code!, f.verifier);
    expect(first.status).toBe(200);
    const replay = await exchangeCode(s, f.code!, f.verifier);
    expect(replay.json.error).toBe('invalid_grant');
    const r = await tokenRequest(s, { grant_type: 'refresh_token', refresh_token: first.json.refresh_token });
    expect(r.json.error).toBe('invalid_grant');
  });
  it('Q2e client_secret incorrecto da invalid_client', async () => {
    const f = await runAuthorization(s, new Browser());
    const r = await tokenRequest(s, {
      grant_type: 'authorization_code', code: f.code!, redirect_uri: REDIRECT_URI, code_verifier: f.verifier,
    }, CLIENT_A, 'not-the-secret');
    expect(r.status).toBe(401);
    expect(r.json.error).toBe('invalid_client');
  });
  it('Q2f un code emitido para el client A y canjeado por B da invalid_grant', async () => {
    const f = await runAuthorization(s, new Browser());
    const r = await exchangeCode(s, f.code!, f.verifier, { redirect_uri: CLIENT_B.redirect_uris[0] }, CLIENT_B);
    expect(r.json.error).toBe('invalid_grant');
  });
});

describe('Q3 redirect exacto, sin redirigir ante error', () => {
  const bad = [
    ['no registrado', 'https://evil.example/cb'],
    ['con query extra', `${REDIRECT_URI}?x=1`],
    ['con trailing slash', `${REDIRECT_URI}/`],
    ['con otro puerto', 'https://bff.nexo.test:8443/cb'],
  ] as const;
  for (const [label, uri] of bad) {
    it(`Q3 redirect ${label}: error mostrado por el provider, sin Location hacia esa URL y sin code`, async () => {
      const { challenge } = pkcePair();
      const before = await countRows('AuthorizationCode');
      const res = await new Browser().request(authorizeUrl(s, { challenge, redirectUri: uri }));
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
      expect(await res.text()).toContain('redirect_uri');
      expect(await countRows('AuthorizationCode')).toBe(before);
    });
  }
  it('Q3 redirect_uri omitido en authorize falla', async () => {
    const { challenge } = pkcePair();
    const u = new URL(authorizeUrl(s, { challenge }));
    u.searchParams.delete('redirect_uri');
    const res = await new Browser().request(u.toString());
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
  });
  it('Q3 redirect_uri distinto en token (enviado en authorize) da invalid_grant', async () => {
    const f = await runAuthorization(s, new Browser());
    const r = await exchangeCode(s, f.code!, f.verifier, { redirect_uri: `${REDIRECT_URI}/` });
    expect(r.json.error).toBe('invalid_grant');
  });
  // N1: bajo PKCE S256 la libreria NO exige redirect_uri en el token (OAuth 2.1). Se documenta, fuera del gate.
  it('Q3 [documentado, fuera de gate] redirect_uri omitido en token bajo PKCE S256 se acepta (OAuth 2.1)', async () => {
    const f = await runAuthorization(s, new Browser());
    const r = await exchangeCode(s, f.code!, f.verifier, { redirect_uri: undefined });
    expect(r.status).toBe(200);
  });
});
