import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';
import * as challenges from '../../src/signup/challenges.ts';
import type { FakeMailer } from '../helpers/fake-mailer.ts';
import { authorizeUrl, Browser, pkcePair, REDIRECT_URI, startStack, type Stack, type StackOptions } from './oidc-harness.ts';

export const signupSuite = (options?: StackOptions) => {
  let stack: Stack;
  beforeAll(async () => { stack = await startStack(options); });
  beforeEach(() => { stack.mailer.clear(); });
  afterEach(async () => {
    vi.useRealTimers();
    await stack.db.query('TRUNCATE signup_challenges, login_throttle, audit_events, oidc_payloads, sso_sessions');
  });
  afterAll(async () => { await stack?.close(); });
  return () => stack;
};

export const startSignup = async (stack: Stack, browser = new Browser(), scope?: string) => {
  const { verifier, challenge } = pkcePair();
  const url = authorizeUrl(stack.issuer, { redirectUri: REDIRECT_URI, challenge, prompt: 'create', scope });
  const first = await browser.follow(url);
  expect(first.res?.status).toBe(303);
  const location = new URL(first.res!.headers.get('location')!, url);
  expect(location.pathname).toMatch(/^\/registro\/[\w-]+$/);
  const interactionId = location.pathname.split('/').pop()!;
  const post = async (suffix: string, data: Record<string, unknown>, origin: string | null = stack.baseUrl) => {
    const response = await browser.request(stack.baseUrl + '/v1/portal/signups' + suffix, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(origin === null ? {} : { origin }) },
      body: JSON.stringify({ interactionId, ...data }),
    });
    return { status: response.status, headers: response.headers, body: await response.json() as {
      data?: { next?: string; continuation?: string; account?: { access: string; reason?: string; addedApp: string | null; otherApps: string[] } };
      error?: { code: string; details?: { field: string; code: string; attemptsLeft?: number }[] };
    } };
  };
  return { browser, interactionId, verifier, post };
};

export const codeFromMail = (fake: FakeMailer, to: string): string => {
  const text = fake.sent.findLast((mail) => mail.to === to)?.text ?? '';
  const match = text.match(/ es: ([0-9]{3}) ([0-9]{3})\./);
  if (!match) throw new Error('El mail de prueba no trae un código con el formato esperado');
  return match[1]! + match[2]!;
};

export const wrongCode = (code: string) => code === '000000' ? '111111' : '000000';

// Sincroniza las dos requests alrededor del UPDATE real, sin depender del orden de llegada.
export const raceVerifications = async (
  flow: Awaited<ReturnType<typeof startSignup>>,
  code: string,
  pause: 'before-reserve' | 'after-reserve',
) => {
  let arrived = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const rendezvous = async () => {
    if (++arrived === 2) release();
    await gate;
  };
  const reserve = challenges.reserveAttempt;
  const spy = vi.spyOn(challenges, 'reserveAttempt').mockImplementation(async (...args) => {
    if (pause === 'before-reserve') await rendezvous();
    const result = await reserve(...args);
    if (pause === 'after-reserve') await rendezvous();
    return result;
  });
  const requests = Promise.all([flow.post('/verify', { code }), flow.post('/verify', { code })]);
  try {
    const [results] = await Promise.all([requests, vi.waitFor(() => expect(arrived).toBe(2), { timeout: 5000 })]);
    return results;
  } finally {
    release();
    spy.mockRestore();
  }
};
