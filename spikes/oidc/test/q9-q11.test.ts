import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as jose from 'jose';
import {
  fullLogin, jwksVerifier, makeKey, refresh, resetDb, startServer, runAuthorization, Browser, exchangeCode, type Server,
} from './helpers/harness.ts';
import { SESSION_IDLE_S } from '../src/app.ts';

const T0 = new Date('2026-12-01T10:00:00Z');
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
const nowS = () => Math.floor(Date.now() / 1000);

let s: Server;
beforeAll(async () => {
  s = await startServer({ jwks: { keys: [await makeKey('k1')] } });
});
afterAll(async () => {
  await s.close();
});
beforeEach(async () => {
  await resetDb();
  s.hooks.beforeTokenSign = undefined;
  s.hooks.onDecision = undefined;
  // Solo Date: el servidor corre en el mismo proceso y necesita timers reales.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Q9 exp atado al instante de la decision', () => {
  it('Q9 exp <= t_decision + 300 aunque un hook async avance Date 20 s antes de firmar; iat - t_decision = demora', async () => {
    const f = await runAuthorization(s, new Browser());
    let tDecision = 0;
    s.hooks.onDecision = (t) => (tDecision = t);
    // getResourceServerInfo corre DESPUES de la decision (findAccount) y ANTES de calcular iat/exp.
    // (extraTokenClaims y adapter.upsert corren despues del calculo: no sirven para este test.)
    s.hooks.beforeTokenSign = () => {
      advance(20_000);
    };
    const r = await exchangeCode(s, f.code!, f.verifier);
    expect(r.status).toBe(200);
    const at = jose.decodeJwt(r.json.access_token);
    expect(tDecision).toBeGreaterThan(0);
    expect(at.exp).toBeLessThanOrEqual(tDecision + 300);
    const iatLag = at.iat! - tDecision;
    console.log(`[Q9] t_decision=${tDecision} iat=${at.iat} exp=${at.exp} iat-t_decision=${iatLag}s exp-t_decision=${at.exp! - tDecision}s expires_in=${r.json.expires_in}`);
    expect(iatLag).toBeGreaterThanOrEqual(0);
    expect(iatLag).toBeLessThanOrEqual(20); // acotada por la demora inyectada
    expect(at.exp! - at.iat!).toBe(280);
  });
  it('Q9 el mismo atado vale en refresh', async () => {
    const { tokens } = await fullLogin(s);
    let tDecision = 0;
    s.hooks.onDecision = (t) => (tDecision = t);
    s.hooks.beforeTokenSign = () => {
      advance(20_000);
    };
    const r = await refresh(s, tokens.refresh_token);
    expect(r.status).toBe(200);
    const at = jose.decodeJwt(r.json.access_token);
    expect(at.exp).toBeLessThanOrEqual(tDecision + 300);
    expect(at.iat! - tDecision).toBeLessThanOrEqual(20);
  });
});

describe('Q10 TTL y sesion a los defaults', () => {
  it('Q10a access token de 300 s', async () => {
    const { tokens } = await fullLogin(s);
    const at = jose.decodeJwt(tokens.access_token);
    expect(at.exp! - at.iat!).toBe(300);
    expect(tokens.expires_in).toBe(300);
  });

  it('Q10b idle 30 min (codigo propio en findAccount): ventana deslizante y vencimiento, tambien con offline_access', async () => {
    const { tokens } = await fullLogin(s);
    advance((SESSION_IDLE_S - 60) * 1000);
    const r1 = await refresh(s, tokens.refresh_token);
    expect(r1.status).toBe(200);
    advance((SESSION_IDLE_S - 60) * 1000); // 58 min desde el login, 29 desde el ultimo uso
    const r2 = await refresh(s, r1.json.refresh_token);
    expect(r2.status).toBe(200);
    advance((SESSION_IDLE_S + 1) * 1000);
    const r3 = await refresh(s, r2.json.refresh_token);
    expect(r3.status).toBe(400);
    expect(r3.json.error).toBe('invalid_grant');
  });

  it('Q10b absoluta 8 h (config: ttl.Session + expiresWithSession=true): no desliza aunque haya actividad', async () => {
    const { tokens } = await fullLogin(s);
    let rt = tokens.refresh_token;
    let elapsed = 0;
    while (elapsed < 7 * 3600 + 40 * 60) {
      advance(20 * 60 * 1000);
      elapsed += 20 * 60;
      const r = await refresh(s, rt);
      expect(r.status).toBe(200);
      rt = r.json.refresh_token;
    }
    advance(20 * 60 * 1000 + 1000); // 8 h 0 min 1 s desde el login, 20 min desde el ultimo uso
    const late = await refresh(s, rt);
    expect(late.status).toBe(400);
    expect(late.json.error).toBe('invalid_grant');
  });

  it('Q10c skew de 30 s en el consumidor (jose clockTolerance): acepta en exp+29 y rechaza en exp+30', async () => {
    const { tokens } = await fullLogin(s);
    const exp = jose.decodeJwt(tokens.access_token).exp!;
    const jwks = jwksVerifier(s);
    const opts = { issuer: s.issuer, clockTolerance: 30 };
    await expect(jose.jwtVerify(tokens.access_token, jwks, { ...opts, currentDate: new Date((exp + 29) * 1000) })).resolves.toBeTruthy();
    await expect(jose.jwtVerify(tokens.access_token, jwks, { ...opts, currentDate: new Date((exp + 30) * 1000) })).rejects.toThrow(/exp/);
  });
});

describe('Q11 JWKS con kid y rotacion de keys', () => {
  it('Q11 discovery y JWKS exponen kid; con dos keys el token viejo sigue verificando y los nuevos salen con la nueva', async () => {
    vi.useRealTimers();
    const kOld = await makeKey('key-old');
    const kNew = await makeKey('key-new');
    const port = 0;
    void port;
    const s1 = await startServer({ jwks: { keys: [kOld] } });
    const login1 = await fullLogin(s1);
    const hdr1 = jose.decodeProtectedHeader(login1.tokens.access_token);
    expect(hdr1.kid).toBe('key-old');
    const issuerPort = s1.port;
    await s1.close();
    await new Promise((r) => setTimeout(r, 300)); // deja que undici descarte los sockets keep-alive del puerto reutilizado

    const s2 = await startServer({ jwks: { keys: [kNew, kOld] }, port: issuerPort });
    try {
      const disc: any = await (await fetch(`${s2.issuer}/.well-known/openid-configuration`)).json();
      expect(disc.jwks_uri).toBe(`${s2.issuer}/jwks`);
      const jwks: any = await (await fetch(disc.jwks_uri)).json();
      expect(jwks.keys.map((k: any) => k.kid).sort()).toEqual(['key-new', 'key-old']);
      expect(jwks.keys.every((k: any) => k.d === undefined)).toBe(true); // nunca la parte privada
      await expect(jose.jwtVerify(login1.tokens.access_token, jwksVerifier(s2), { issuer: s2.issuer })).resolves.toBeTruthy();
      const login2 = await fullLogin(s2);
      expect(jose.decodeProtectedHeader(login2.tokens.access_token).kid).toBe('key-new');
      expect(jose.decodeProtectedHeader(login2.tokens.id_token).kid).toBe('key-new');
      await expect(jose.jwtVerify(login2.tokens.access_token, jwksVerifier(s2), { issuer: s2.issuer })).resolves.toBeTruthy();
    } finally {
      await s2.close();
    }
  });
});
