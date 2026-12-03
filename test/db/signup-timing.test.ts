import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { EMAIL } from './oidc-harness.ts';
import { signupSuite, startSignup } from './signup-harness.ts';

describe('Tiempo de respuesta de la solicitud de código', () => {
  const stack = signupSuite({ env: { SIGNUP_EMAIL_LIMIT: '80', SIGNUP_IP_LIMIT: '100' } });

  it('AUT-15-AC6: mediana de los dos caminos dentro de un factor de dos en 30 rondas intercaladas', async () => {
    const times = new Map<string, number[]>();
    const fresh = 'timing-new@example.com';
    for (let i = 0; i < 30; i++) {
      for (const email of i % 2 === 0 ? [fresh, EMAIL] : [EMAIL, fresh]) {
        const flow = await startSignup(stack());
        const before = performance.now();
        const result = await flow.post('', { email });
        const elapsed = performance.now() - before;
        expect(result.status).toBe(202);
        const samples = times.get(email) ?? [];
        samples.push(elapsed);
        times.set(email, samples);
      }
    }
    const median = (samples: number[]) => {
      const sorted = [...samples].sort((a, b) => a - b);
      return (sorted[14]! + sorted[15]!) / 2;
    };
    const newMedian = median(times.get(fresh)!);
    const existingMedian = median(times.get(EMAIL)!);
    expect(existingMedian).toBeGreaterThanOrEqual(newMedian * 0.5);
    expect(newMedian).toBeGreaterThanOrEqual(existingMedian * 0.5);
  });
});
