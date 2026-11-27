import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  Browser, CLIENT_A, countRows, exchangeCode, fullLogin, grantIdOfRefresh, makeKey, pool, refresh, resetDb,
  runAuthorization, startServer, tokenRequest, type Server,
} from './helpers/harness.ts';
import { revokeGrantFamily } from '../src/app.ts';

let s: Server;
beforeAll(async () => {
  s = await startServer({ jwks: { keys: [await makeKey('k1')] } });
});
afterAll(async () => {
  await s.close();
});
beforeEach(async () => {
  await resetDb();
  s.hooks.afterFind = undefined;
});

describe('Q4 refresh con rotacion', () => {
  it('Q4 el refresh devuelve un refresh token nuevo y el anterior deja de servir', async () => {
    const { tokens } = await fullLogin(s);
    const r1 = await refresh(s, tokens.refresh_token);
    expect(r1.status).toBe(200);
    expect(r1.json.refresh_token).toBeTruthy();
    expect(r1.json.refresh_token).not.toBe(tokens.refresh_token);
    const old = await refresh(s, tokens.refresh_token);
    expect(old.status).toBe(400);
    expect(old.json.error).toBe('invalid_grant');
  });
});

describe('Q5 reuse de un refresh rotado revoca la familia', () => {
  it('Q5 reusar el refresh viejo falla y el hijo tambien queda revocado', async () => {
    const { tokens } = await fullLogin(s);
    const r1 = await refresh(s, tokens.refresh_token);
    const child = r1.json.refresh_token;
    const reuse = await refresh(s, tokens.refresh_token);
    expect(reuse.json.error).toBe('invalid_grant');
    const childTry = await refresh(s, child);
    expect(childTry.status).toBe(400);
    expect(childTry.json.error).toBe('invalid_grant');
  });
});

describe('Q6 dos refresh concurrentes dejan un solo descendiente', () => {
  it('Q6 barrera en adapter.find: un 200 y un invalid_grant; la familia queda revocada incluido el hijo ganador', async () => {
    const { tokens } = await fullLogin(s);
    const grantId = await grantIdOfRefresh(tokens.refresh_token);
    // Barrera determinista: las dos requests leen consumed=false antes de que ninguna siga.
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    s.hooks.afterFind = async (kind, id) => {
      if (kind === 'RefreshToken' && id === tokens.refresh_token) {
        arrived++;
        if (arrived === 2) release();
        await gate;
      }
    };
    const [a, b] = await Promise.all([refresh(s, tokens.refresh_token), refresh(s, tokens.refresh_token)]);
    s.hooks.afterFind = undefined;
    expect(arrived).toBe(2);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 400]);
    const loser = a.status === 400 ? a : b;
    const winner = a.status === 200 ? a : b;
    // N3: el perdedor recibe invalid_grant (no server_error)
    expect(loser.json.error).toBe('invalid_grant');
    // Estado final AC8: hijo del ganador inutilizable; Grant destruido (N4)
    const childTry = await refresh(s, winner.json.refresh_token);
    expect(childTry.status).toBe(400);
    expect(childTry.json.error).toBe('invalid_grant');
    const { rows } = await pool.query("SELECT 1 FROM oidc_payloads WHERE kind='Grant' AND id=$1", [grantId]);
    expect(rows.length).toBe(0);
  });
});

describe('Q7 revocacion', () => {
  it('Q7a POST al revocation endpoint con el refresh hace fallar el refresh siguiente (y destruye el Grant, N4)', async () => {
    const { tokens } = await fullLogin(s);
    const grantId = await grantIdOfRefresh(tokens.refresh_token);
    const res = await fetch(`${s.issuer}/token/revocation`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Basic ' + Buffer.from(`${CLIENT_A.client_id}:${CLIENT_A.client_secret}`).toString('base64'),
      },
      body: new URLSearchParams({ token: tokens.refresh_token, token_type_hint: 'refresh_token' }),
    });
    expect(res.status).toBe(200);
    const r = await refresh(s, tokens.refresh_token);
    expect(r.json.error).toBe('invalid_grant');
    const { rows } = await pool.query("SELECT 1 FROM oidc_payloads WHERE kind='Grant' AND id=$1", [grantId]);
    expect(rows.length).toBe(0);
  });
  it('Q7b revocar el grant por codigo bloquea el refresh y el code exchange pendiente', async () => {
    const { tokens } = await fullLogin(s);
    const grantId = await grantIdOfRefresh(tokens.refresh_token);
    // un segundo login deja un code pendiente en OTRO grant del mismo usuario: revocamos ese grant
    const pending = await runAuthorization(s, new Browser());
    const { rows } = await pool.query("SELECT grant_id FROM oidc_payloads WHERE kind='AuthorizationCode' AND consumed_at IS NULL");
    expect(rows.length).toBe(1);
    await revokeGrantFamily(s.provider, grantId);
    await revokeGrantFamily(s.provider, rows[0].grant_id);
    expect((await refresh(s, tokens.refresh_token)).json.error).toBe('invalid_grant');
    expect((await exchangeCode(s, pending.code!, pending.verifier)).json.error).toBe('invalid_grant');
    expect(await countRows('RefreshToken', grantId)).toBe(0);
  });
  it('Q7c el access token JWT ya emitido sigue verificando hasta exp tras revocar', async () => {
    const { tokens } = await fullLogin(s);
    const grantId = await grantIdOfRefresh(tokens.refresh_token);
    await revokeGrantFamily(s.provider, grantId);
    const jose = await import('jose');
    const { jwksVerifier } = await import('./helpers/harness.ts');
    const v = await jose.jwtVerify(tokens.access_token, jwksVerifier(s), { issuer: s.issuer });
    expect(v.payload.exp).toBeGreaterThan(Date.now() / 1000);
  });
});

describe('Q8 se revalida el estado al emitir el code, al canjearlo y en cada refresh', () => {
  it('Q8a usuario sin ApplicationAccess no recibe code (hook: interactions.policy + stand-in del Portal)', async () => {
    const f = await runAuthorization(s, new Browser(), { email: 'sin-acceso@nexo.test' });
    expect(f.code).toBeUndefined();
    expect(f.error).toBe('access_denied');
    expect(await countRows('AuthorizationCode')).toBe(0);
  });
  it('Q8a con sesion SSO vigente, perder el acceso fuerza interaccion y no emite code', async () => {
    const b = new Browser();
    const ok = await runAuthorization(s, b);
    expect(ok.code).toBeTruthy();
    await pool.query("DELETE FROM spike_app_access WHERE account_id='acc-1' AND client_id='bff-a'");
    const again = await runAuthorization(s, b); // misma cookie de sesion
    expect(again.code).toBeUndefined();
    expect(again.error).toBe('access_denied');
  });
  it('Q8a con sesion SSO y authorize SIN prompt, perder el acceso no emite code (lo corta el Check no_app_access de la policy)', async () => {
    const b = new Browser();
    expect((await runAuthorization(s, b)).code).toBeTruthy(); // crea sesion SSO y grant
    await pool.query("DELETE FROM spike_app_access WHERE account_id='acc-1' AND client_id='bff-a'");
    const again = await runAuthorization(s, b, { prompt: null });
    expect(again.code).toBeUndefined();
    expect(again.error).toBe('access_denied');
  });
  it('Q8a control: con sesion SSO y acceso vigente, authorize SIN prompt emite code sin interaccion', async () => {
    const b = new Browser();
    await runAuthorization(s, b);
    const again = await runAuthorization(s, b, { prompt: null });
    expect(again.code).toBeTruthy();
    expect(again.hops.some((h) => h.includes('/v1/portal/interactions/'))).toBe(false);
  });
  it('Q8b suspender entre la emision del code y el exchange impide emitir tokens (hook: findAccount con token)', async () => {
    const f = await runAuthorization(s, new Browser());
    expect(f.code).toBeTruthy();
    await pool.query("UPDATE spike_accounts SET suspended=true WHERE id='acc-1'");
    const r = await exchangeCode(s, f.code!, f.verifier);
    expect(r.status).toBe(400);
    expect(r.json.error).toBe('invalid_grant');
    expect(r.json.access_token).toBeUndefined();
  });
  it('Q8b-acceso quitar ApplicationAccess entre la emision del code y el exchange impide emitir tokens (FR-06)', async () => {
    const f = await runAuthorization(s, new Browser());
    expect(f.code).toBeTruthy();
    await pool.query("DELETE FROM spike_app_access WHERE account_id='acc-1' AND client_id='bff-a'");
    const r = await exchangeCode(s, f.code!, f.verifier);
    expect(r.status).toBe(400);
    expect(r.json.error).toBe('invalid_grant');
    expect(r.json.access_token).toBeUndefined();
  });
  it('Q8c-acceso quitar ApplicationAccess entre dos refresh hace que el segundo falle (FR-07)', async () => {
    const { tokens } = await fullLogin(s);
    const r1 = await refresh(s, tokens.refresh_token);
    expect(r1.status).toBe(200);
    await pool.query("DELETE FROM spike_app_access WHERE account_id='acc-1' AND client_id='bff-a'");
    const r2 = await refresh(s, r1.json.refresh_token);
    expect(r2.status).toBe(400);
    expect(r2.json.error).toBe('invalid_grant');
  });
  it('Q8c suspender entre dos refresh hace que el segundo falle (hook: findAccount con token)', async () => {
    const { tokens } = await fullLogin(s);
    const r1 = await refresh(s, tokens.refresh_token);
    expect(r1.status).toBe(200);
    await pool.query("UPDATE spike_accounts SET suspended=true WHERE id='acc-1'");
    const r2 = await refresh(s, r1.json.refresh_token);
    expect(r2.status).toBe(400);
    expect(r2.json.error).toBe('invalid_grant');
    // el refresh rechazado por suspension NO se consumio (validateAccount va antes del consume): al reactivar, el mismo token vuelve a servir
    await pool.query("UPDATE spike_accounts SET suspended=false WHERE id='acc-1'");
    expect((await tokenRequest(s, { grant_type: 'refresh_token', refresh_token: r1.json.refresh_token })).status).toBe(200);
  });
});
