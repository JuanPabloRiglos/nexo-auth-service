import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { clientSecret } from '../../src/oauth/client-secret.ts';
import { authorizeUrl, CLIENT_ID, pkcePair, REDIRECT_URI, startStack, tokenRequest, type Stack } from './oidc-harness.ts';

const PLACEHOLDER = 'placeholder-inyectado-para-el-test-0123456789';

// Paso 1 de AUT-6: el camino adapter `Client` + override de `compareClientSecret` no tenía
// evidencia ejecutada (el spike usó clients estáticos).
describe('AUT-6 client desde la base y override del secreto', () => {
  let stack: Stack;
  const bogusCode = { grant_type: 'authorization_code', code: 'no-existe', redirect_uri: REDIRECT_URI, code_verifier: 'x'.repeat(43) };

  beforeAll(async () => {
    stack = await startStack({ clientSecretPlaceholder: PLACEHOLDER });
  });
  afterAll(async () => {
    await stack?.close();
  });

  it('AUT-6-AC1: secreto correcto pasa la autenticación (llega a invalid_grant)', async () => {
    const res = await tokenRequest(stack, bogusCode);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('invalid_grant');
  });

  it('AUT-6-AC1: secreto incorrecto, placeholder, hash en hex y en base64 -> 401 invalid_client', async () => {
    const { rows } = await stack.db.query<{ secret_hash: Buffer }>('SELECT secret_hash FROM oauth_clients');
    const hash = rows[0]?.secret_hash as Buffer;
    for (const secret of ['secreto-incorrecto', PLACEHOLDER, hash.toString('hex'), hash.toString('base64'), hash.toString('base64url')]) {
      const res = await tokenRequest(stack, bogusCode, secret);
      expect(res.status, `secreto de ${secret.length} caracteres`).toBe(401);
      expect(res.json.error).toBe('invalid_client');
    }
  });

  it('AUT-6-AC1: secreto vacío no autentica (el lib lo rechaza como invalid_request)', async () => {
    const res = await tokenRequest(stack, bogusCode, '');
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('invalid_request');
  });

  it('AUT-6-AC1: tras cambiar secret_hash en la base el secreto viejo da 401 (sin caché)', async () => {
    const before = await tokenRequest(stack, bogusCode);
    expect(before.status).toBe(400);
    const next = clientSecret.generate();
    await stack.db.query('UPDATE oauth_clients SET secret_hash = $1', [clientSecret.hash(next)]);
    const old = await tokenRequest(stack, bogusCode);
    expect(old.status).toBe(401);
    const fresh = await tokenRequest(stack, bogusCode, next);
    expect(fresh.status).toBe(400);
    expect(fresh.json.error).toBe('invalid_grant');
    await stack.db.query('UPDATE oauth_clients SET secret_hash = $1', [clientSecret.hash(stack.clientSecret)]);
  });

  it.each([
    ['client', 'UPDATE oauth_clients SET status = $1'],
    ['application', 'UPDATE applications SET status = $1'],
    ['tenant', 'UPDATE tenants SET status = $1'],
  ])('AUT-6-AC1: %s suspendido -> /oidc/auth da 400 sin Location', async (_name, sql) => {
    const table = sql.split(' ')[1] as string;
    const url = authorizeUrl(stack.issuer, { redirectUri: REDIRECT_URI, challenge: pkcePair().challenge });
    const ok = await fetch(url, { redirect: 'manual' });
    expect(ok.status).toBe(303);
    await stack.db.query(sql, ['suspended']);
    try {
      const res = await fetch(url, { redirect: 'manual' });
      expect(res.status, table).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    } finally {
      await stack.db.query(sql, ['active']);
    }
  });

  it('AUT-6-AC1: discovery sin HS*, registro, PAR, DPoP, userinfo ni revocation; /oidc/reg da 404', async () => {
    const res = await fetch(`${stack.issuer}/.well-known/openid-configuration`);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc.token_endpoint_auth_methods_supported).toEqual(['client_secret_basic']);
    for (const [key, value] of Object.entries(doc)) {
      if (key.endsWith('_alg_values_supported')) {
        expect(JSON.stringify(value), key).not.toMatch(/HS\d|none/);
      }
    }
    for (const key of [
      'registration_endpoint',
      'pushed_authorization_request_endpoint',
      'dpop_signing_alg_values_supported',
      'userinfo_endpoint',
      'revocation_endpoint',
    ]) {
      expect(doc, key).not.toHaveProperty(key);
    }
    expect(doc.response_types_supported).toEqual(['code']);
    expect(doc.grant_types_supported).toEqual(['authorization_code', 'refresh_token']); // AUT-16 AC1
    expect(doc.scopes_supported).not.toContain('offline_access');
    expect(doc.issuer).toBe(stack.issuer);
    const reg = await fetch(`${stack.issuer}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(reg.status).toBe(404);
    expect(CLIENT_ID).toBeTruthy();
  });
});
