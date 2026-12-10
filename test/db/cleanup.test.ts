import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { runCleanup } from '../../src/ops/cleanup.ts';
import { Browser, CLIENT_ID, createUser, exchangeCode, runAuthorization, startStack, tokenRequest, type Stack } from './oidc-harness.ts';

const DAY = 86_400_000;
const NOW = new Date('2026-12-10T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const HOUR = 3_600_000;

describe('AUT-32 limpieza de filas vencidas (runCleanup)', () => {
  let stack: Stack;
  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events, signup_challenges, password_recovery_tokens');
  });

  const limits = { auditRetentionDays: 90 };
  const count = async (table: string, where = 'true') =>
    Number((await stack.db.query(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)).rows[0].n);

  const payload = (kind: string, name: string, expiresAt: Date) =>
    stack.db.query(
      "INSERT INTO oidc_payloads (kind, id_hash, payload, expires_at) VALUES ($1, sha256($2::bytea), '{}', $3)",
      [kind, name, expiresAt],
    );
  const names = async (table: string, col: string) =>
    (await stack.db.query<Record<string, string>>(`SELECT ${col} AS v FROM ${table} ORDER BY 1`)).rows.map((r) => r.v);

  it('AUT-32-AC3: oidc_payloads borra solo lo vencido hace más de un día', async () => {
    await payload('AccessToken', 'viejo', ago(25 * HOUR));
    await payload('AccessToken', 'reciente', ago(23 * HOUR));
    await payload('AccessToken', 'futuro', new Date(NOW.getTime() + HOUR));
    const result = await runCleanup(stack.db, NOW, limits);
    expect(result.counts.oidc_payloads).toBe(1);
    expect(await count('oidc_payloads')).toBe(2);
    expect(await count('oidc_payloads', "id_hash = sha256('viejo'::bytea)")).toBe(0);
  });

  it('AUT-32-AC3: signup_challenges vencidos hace 25 h se borran y hace 23 h no', async () => {
    const insert = (uid: string, expires: Date) =>
      stack.db.query(
        `INSERT INTO signup_challenges (interaction_uid, client_id, application_id, email_normalized, code_hmac, created_at, expires_at)
         VALUES ($1::text, $2, $3, $4, sha256($1::text::bytea), $5, $6)`,
        [uid, CLIENT_ID, stack.applicationId, `${uid}@example.com`, new Date(expires.getTime() - 600_000), expires],
      );
    await insert('viejo', ago(25 * HOUR));
    await insert('reciente', ago(23 * HOUR));
    const result = await runCleanup(stack.db, NOW, limits);
    expect(result.counts.signup_challenges).toBe(1);
    expect(await names('signup_challenges', 'interaction_uid')).toEqual(['reciente']);
  });

  it('AUT-32-AC3: password_recovery_tokens vencidos hace 25 h se borran (vivos, consumidos o invalidados); hace 23 h y los vigentes no', async () => {
    const insert = (name: string, expires: Date, end: 'consumed_at' | 'invalidated_at' | null = null, user = stack.userId) =>
      stack.db.query(
        `INSERT INTO password_recovery_tokens (user_id, token_hash, created_at, expires_at${end ? `, ${end}` : ''})
         VALUES ($1, sha256($2::bytea), $3, $4${end ? ', $3' : ''})`,
        [user, name, new Date(expires.getTime() - 3_600_000 * 2), expires],
      );
    // El índice único permite un solo token vivo por persona: el vencido vive en otra cuenta.
    const other = await createUser(stack, { email: 'otra-limpieza@example.com', password: 'una-clave-de-prueba-larga' });
    await insert('viejo-vivo', ago(25 * HOUR), null, other);
    await insert('viejo-consumido', ago(26 * HOUR), 'consumed_at');
    await insert('viejo-invalidado', ago(27 * HOUR), 'invalidated_at');
    await insert('reciente', ago(23 * HOUR), 'consumed_at');
    await insert('vigente', new Date(NOW.getTime() + HOUR));
    const result = await runCleanup(stack.db, NOW, limits);
    expect(result.counts.password_recovery_tokens).toBe(3);
    expect(await count('password_recovery_tokens')).toBe(2);
    expect(await count('password_recovery_tokens', "token_hash = sha256('vigente'::bytea)")).toBe(1);
    expect(await count('password_recovery_tokens', "token_hash = sha256('reciente'::bytea)")).toBe(1);
  });

  it('AUT-32-AC3: login_throttle borra tat pasado y deja tat futuro', async () => {
    const insert = (name: string, tat: Date) =>
      stack.db.query("INSERT INTO login_throttle (scope, key_hash, tat) VALUES ('login_ip', sha256($1::bytea), $2)", [name, tat]);
    await insert('pasado', ago(1000));
    await insert('futuro', new Date(NOW.getTime() + 1000));
    const result = await runCleanup(stack.db, NOW, limits);
    expect(result.counts.login_throttle).toBe(1);
    expect(await count('login_throttle')).toBe(1);
    expect(await count('login_throttle', "key_hash = sha256('futuro'::bytea)")).toBe(1);
  });

  it('AUT-32-AC3: sso_sessions revocada hace 31 días se borra, hace 29 no; una vencida hace 31 sin revocar también; una vigente no', async () => {
    const insert = (uid: string, revokedAt: Date | null, absolute: Date) =>
      stack.db.query(
        `INSERT INTO sso_sessions (user_id, oidc_session_uid, auth_time, security_version, created_at, last_seen_at, absolute_expires_at, revoked_at, revoke_reason)
         VALUES ($1, $2, $3, 0, $3, $3, $4, $5, $6)`,
        [stack.userId, uid, ago(40 * DAY), absolute, revokedAt, revokedAt ? 'logout' : null],
      );
    await insert('rev-31', ago(31 * DAY), ago(30 * DAY));
    await insert('rev-29', ago(29 * DAY), ago(28 * DAY));
    await insert('exp-31', null, ago(31 * DAY));
    await insert('viva', null, new Date(NOW.getTime() + HOUR));
    const result = await runCleanup(stack.db, NOW, limits);
    expect(result.counts.sso_sessions).toBe(2);
    expect(await names('sso_sessions', 'oidc_session_uid')).toEqual(['rev-29', 'viva']);
  });

  it('AUT-32-AC3: auditoría de 91 días se borra y de 89 no (retención 90); el borde exacto se conserva', async () => {
    const insert = (id: string, at: Date) =>
      stack.db.query(
        "INSERT INTO audit_events (occurred_at, action, request_id, metadata) VALUES ($1, 'auth.login.failed', $2, '{}')",
        [at, id],
      );
    await insert('91', ago(91 * DAY));
    await insert('89', ago(89 * DAY));
    await insert('exacto', ago(90 * DAY));
    const result = await runCleanup(stack.db, NOW, limits);
    expect(result.counts.audit_events).toBe(1);
    expect(await names('audit_events', 'request_id')).toEqual(['89', 'exacto']);
    const custom = await runCleanup(stack.db, NOW, { auditRetentionDays: 7 });
    expect(custom.counts.audit_events).toBe(2);
  });

  it('AUT-32-AC3: con más de 1000 filas vencidas las borra todas en varios lotes', async () => {
    await stack.db.query(
      "INSERT INTO oidc_payloads (kind, id_hash, payload, expires_at) SELECT 'AccessToken', sha256(i::text::bytea), '{}', $1 FROM generate_series(1, 2500) i",
      [ago(2 * DAY)],
    );
    await payload('AccessToken', 'vigente', new Date(NOW.getTime() + HOUR));
    const result = await runCleanup(stack.db, NOW, limits);
    expect(result.counts.oidc_payloads).toBe(2500);
    expect(await count('oidc_payloads')).toBe(1);
  });

  it('AUT-32-AC3: un error en una tabla queda en errors y no impide limpiar las demás', async () => {
    await payload('AccessToken', 'viejo', ago(2 * DAY));
    await stack.db.query('ALTER TABLE login_throttle RENAME TO login_throttle_off');
    try {
      const result = await runCleanup(stack.db, NOW, limits);
      expect(result.errors.map((e) => e.table)).toEqual(['login_throttle']);
      expect(result.counts.oidc_payloads).toBe(1);
    } finally {
      await stack.db.query('ALTER TABLE login_throttle_off RENAME TO login_throttle');
    }
  });

  it('AUT-32-AC3: un RefreshToken consumido sigue tras la limpieza y su reuse todavía se detecta', async () => {
    const flow = await runAuthorization(stack, new Browser());
    const tokens = (await exchangeCode(stack, flow.code!, flow.verifier)).json as { refresh_token: string };
    const r1 = tokens.refresh_token;
    const rotated = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: r1 });
    expect(rotated.status).toBe(200);
    const consumed = await stack.db.query("SELECT expires_at FROM oidc_payloads WHERE kind = 'RefreshToken' AND consumed_at IS NOT NULL");
    expect(consumed.rows).toHaveLength(1);
    expect(consumed.rows[0].expires_at.getTime()).toBeGreaterThan(Date.now());

    // "Ahora" a una hora del vencimiento natural del tombstone: sigue protegido por el día de gracia.
    const result = await runCleanup(stack.db, new Date(consumed.rows[0].expires_at.getTime() + HOUR), limits);
    expect(result.counts.oidc_payloads).toBeGreaterThanOrEqual(0);
    expect(await count('oidc_payloads', "kind = 'RefreshToken' AND consumed_at IS NOT NULL")).toBe(1);

    // Con "ahora" real nada de lo vigente se toca y el reuse se detecta.
    await runCleanup(stack.db, new Date(), limits);
    const reuse = await tokenRequest(stack, { grant_type: 'refresh_token', refresh_token: r1 });
    expect(reuse.status).toBe(400);
    let found = 0;
    for (let i = 0; i < 50 && found === 0; i += 1) {
      found = await count('audit_events', "action = 'auth.refresh.reuse_detected'");
      if (found === 0) await new Promise((r) => setTimeout(r, 100));
    }
    expect(found).toBe(1);
  });
});
