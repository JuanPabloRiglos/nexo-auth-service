import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Browser, createUser, EMAIL, PASSWORD, postLogin, startInteraction, startStack, type Stack } from './oidc-harness.ts';

const WRONG = 'una-clave-incorrecta-larga';
const ROUNDS = 30;

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
};

describe('AUT-8 timing del 401 (D9)', () => {
  let stack: Stack;

  beforeAll(async () => {
    // Límites altos: el test mide hashes, no el freno.
    stack = await startStack({
      env: { LOGIN_EMAIL_LIMIT: '100000', LOGIN_IP_LIMIT: '100000', REQUEST_LIMIT_PER_MIN: '100000' },
    });
    await createUser(stack, { email: 'suspendido@example.com', password: PASSWORD, status: 'suspended' });
    await createUser(stack, { email: 'sincred@example.com' });
  });
  afterAll(async () => {
    await stack?.close();
  });

  it('AUT-8-AC7: ningún caso de 401 es notoriamente más rápido que bad_password (mediana >= 0.5x), 30 rondas intercaladas', async () => {
    const browser = new Browser();
    const interactionId = await startInteraction(stack, browser);
    const cases = {
      bad_password: [EMAIL, WRONG],
      unknown_email: ['nadie@example.com', WRONG],
      suspended: ['suspendido@example.com', PASSWORD],
      no_credential: ['sincred@example.com', PASSWORD],
    } as const;
    const samples: Record<string, number[]> = { bad_password: [], unknown_email: [], suspended: [], no_credential: [] };
    // Calentamiento: la primera verificación paga la carga del módulo nativo.
    await postLogin(stack, browser, interactionId, EMAIL, WRONG);
    for (let round = 0; round < ROUNDS; round++) {
      for (const [name, [email, password]] of Object.entries(cases)) {
        const start = performance.now();
        const res = await postLogin(stack, browser, interactionId, email as string, password as string);
        samples[name]!.push(performance.now() - start);
        expect(res.status, name).toBe(401);
      }
    }
    const baseline = median(samples.bad_password!);
    for (const [name, values] of Object.entries(samples)) {
      expect(median(values), `${name}: mediana ${median(values).toFixed(1)} ms vs bad_password ${baseline.toFixed(1)} ms`).toBeGreaterThanOrEqual(
        0.5 * baseline,
      );
    }
    // Cuánto tarda una verificación en esta máquina (para recalibrar HASH_CONCURRENCY, paso 1).
    console.info(`AUT-8 timing: mediana bad_password ${baseline.toFixed(0)} ms`);
  }, 300_000);
});
