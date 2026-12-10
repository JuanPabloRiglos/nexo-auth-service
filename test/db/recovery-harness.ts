import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';

import type { MailMessage } from '../../src/mail/mailer.ts';
import { TOKEN_TTL_S } from '../../src/recovery/tokens.ts';
import type { FakeMailer } from '../helpers/fake-mailer.ts';
import { createUser, EMAIL, sha256, startStack, type Stack, type StackOptions } from './oidc-harness.ts';

// AUT-29: FakeMailer que captura, puede fallar a pedido y tiene una compuerta (el `send` queda pendiente hasta abrirla).
export type GatedMailer = FakeMailer & {
  closeGate: () => void;
  openGate: () => void;
  // Los próximos `n` envíos rechazan (después de pasar la compuerta).
  failNext: (n?: number, error?: Error) => void;
  // Cantidad de `send` empezados (con la compuerta cerrada no terminan, pero cuentan).
  started: () => number;
};

export const createGatedMailer = (): GatedMailer => {
  const sent: MailMessage[] = [];
  let gate: Promise<void> | undefined;
  let open: () => void = () => undefined;
  let failures = 0;
  let failure: Error = new Error('smtp down');
  let started = 0;
  return {
    sent,
    async send(message) {
      started++;
      if (gate) await gate;
      if (failures > 0) {
        failures--;
        throw failure;
      }
      sent.push(message);
    },
    clear() {
      sent.length = 0;
      failures = 0;
      started = 0;
    },
    closeGate() {
      if (!gate) gate = new Promise<void>((resolve) => { open = resolve; });
    },
    openGate() {
      open();
      gate = undefined;
    },
    failNext(n = 1, error = new Error('smtp down')) {
      failures = n;
      failure = error;
    },
    started: () => started,
  };
};

export const ORIGIN_OF = (stack: Stack) => new URL(stack.issuer).origin;

export const recoverySuite = (options: StackOptions = {}) => {
  const mailer = createGatedMailer();
  let stack: Stack;
  beforeAll(async () => { stack = await startStack({ ...options, mailer }); });
  beforeEach(() => { mailer.clear(); });
  afterEach(async () => {
    vi.useRealTimers();
    mailer.openGate();
    // Los envíos diferidos terminan antes de limpiar (si no, un DELETE tardío pisaría el test siguiente).
    await stack.app.drainRecoveryMail();
    await stack.db.query(
      'TRUNCATE password_recovery_tokens, signup_challenges, login_throttle, audit_events, oidc_payloads, sso_sessions',
    );
    await stack.db.query("UPDATE users SET status = 'active', disabled_at = NULL WHERE status <> 'active'");
  });
  afterAll(async () => { await stack?.close(); });
  return { stack: () => stack, mailer };
};

export const post = (stack: Stack, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${stack.baseUrl}/v1/portal${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN_OF(stack), ...headers },
    body: JSON.stringify(body),
  }).then(async (res) => {
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: text === '' ? undefined : JSON.parse(text) as any };
  });

export const requestLink = (stack: Stack, email: string, headers: Record<string, string> = {}) =>
  post(stack, '/password-recovery-requests', { email }, headers);

// El token del último mail enviado a `to` (el link lleva `#t=<token>`).
export const tokenFromMail = (mailer: FakeMailer, to: string): string => {
  const text = mailer.sent.findLast((mail) => mail.to === to)?.text ?? '';
  const match = text.match(/#t=([A-Za-z0-9_-]{43})/);
  if (!match) throw new Error('el mail de prueba no trae un link de recuperación');
  return match[1]!;
};

// Pide el link y espera el mail diferido (el envío sale después de la respuesta).
export const requestToken = async (stack: Stack, mailer: FakeMailer, email: string): Promise<string> => {
  const before = mailer.sent.length;
  const res = await requestLink(stack, email);
  if (res.status !== 202) throw new Error(`el pedido dio ${res.status}`);
  await vi.waitFor(() => { if (mailer.sent.length <= before) throw new Error('todavía no llegó el mail'); }, { timeout: 5000 });
  return tokenFromMail(mailer, email);
};

export const checkToken = (stack: Stack, token: string) => post(stack, '/password-recoveries/check', { token });
export const completeRecovery = (stack: Stack, token: string, newPassword: string) =>
  post(stack, '/password-recoveries', { token, newPassword });

// Quita los frenos entre pedidos del mismo test (cuando no se mide el freno).
export const clearThrottle = (stack: Stack) => stack.db.query('TRUNCATE login_throttle');

export { createUser, EMAIL, sha256, TOKEN_TTL_S };
