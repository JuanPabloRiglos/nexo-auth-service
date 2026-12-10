import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { Browser, postLogin, startInteraction, startStack, type Stack } from './oidc-harness.ts';
import { codeFromMail, startSignup } from './signup-harness.ts';

const sha = (text: string) => createHash('sha256').update(text).digest();

describe('AUT-32-AC1 digests con clave en la base', () => {
  let stack: Stack;
  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(async () => {
    await stack?.close();
  });
  afterEach(async () => {
    await stack.db.query('TRUNCATE oidc_payloads, sso_sessions, login_throttle, audit_events, signup_challenges');
  });

  const keys = async (scope: string) =>
    (await stack.db.query<{ key_hash: Buffer }>('SELECT key_hash FROM login_throttle WHERE scope = $1', [scope])).rows.map((r) => r.key_hash);

  it('AUT-32-AC1: tras un login fallido, login_email y login_ip llevan el HMAC (no sha256) y el emailHash de auditoría es el HMAC en hex', async () => {
    const browser = new Browser();
    const interactionId = await startInteraction(stack, browser);
    const email = 'Alguien@Example.com';
    const res = await postLogin(stack, browser, interactionId, email, 'clave-incorrecta-larga', { 'x-forwarded-for': '203.0.113.7' });
    expect(res.status).toBe(401);

    const [emailKey] = await keys('login_email');
    expect(emailKey!.equals(stack.pii.email(email))).toBe(true);
    expect(emailKey!.equals(sha(email.toLowerCase()))).toBe(false);
    const [ipKey] = await keys('login_ip');
    expect(ipKey!.equals(stack.pii.ip('203.0.113.7'))).toBe(true);
    expect(ipKey!.equals(sha('203.0.113.7'))).toBe(false);

    const { rows } = await stack.db.query<{ metadata: { emailHash: string } }>('SELECT metadata FROM audit_events');
    expect(rows[0]!.metadata.emailHash).toBe(stack.pii.email(email).toString('hex'));
    expect(rows[0]!.metadata.emailHash).not.toBe(sha(email.toLowerCase()).toString('hex'));
  });

  it('AUT-32-AC1: el registro usa el HMAC en signup_ip, signup_email, signup_verify_ip y signup_verify_email', async () => {
    const fresh = 'nuevo-pii@example.com';
    const flow = await startSignup(stack);
    expect((await flow.post('', { email: fresh })).status).toBe(202);
    const code = codeFromMail(stack.mailer, fresh);
    expect((await flow.post('/verify', { code })).status).toBe(200);

    expect((await keys('signup_ip'))[0]!.equals(stack.pii.ip('127.0.0.1'))).toBe(true);
    expect((await keys('signup_verify_ip'))[0]!.equals(stack.pii.ip('127.0.0.1'))).toBe(true);
    expect((await keys('signup_email'))[0]!.equals(stack.pii.email(fresh))).toBe(true);
    expect((await keys('signup_verify_email'))[0]!.equals(stack.pii.email(fresh))).toBe(true);
    for (const scope of ['signup_ip', 'signup_verify_ip']) {
      expect((await keys(scope))[0]!.equals(sha('127.0.0.1'))).toBe(false);
    }
    expect((await keys('signup_email'))[0]!.equals(sha(fresh))).toBe(false);
  });
});
