import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';

import { createUser } from './oidc-harness.ts';
import { recoverySuite, requestLink } from './recovery-harness.ts';

describe('Tiempo de respuesta del pedido de recuperación (AUT-29 D3)', () => {
  // Frenos altos: si no, cortan las rondas y se mediría otra cosa (el 429 o el 202 silencioso).
  const { stack, mailer } = recoverySuite({ env: { RECOVERY_IP_LIMIT: '1000', RECOVERY_EMAIL_LIMIT: '1000' } });

  it('AUT-29-AC4: con el envío colgado, 20 rondas intercaladas dan medianas >= 300 ms y diferencia < 60 ms', async () => {
    const app = stack();
    await createUser(app, { email: 'existe.timing@example.com', password: 'una-clave-de-prueba-larga' });
    mailer.closeGate(); // el `send` no resuelve nunca durante la medición
    const times = new Map<string, number[]>();
    for (let i = 0; i < 20; i++) {
      const order = i % 2 === 0 ? ['existe.timing@example.com', 'noexiste.timing@example.com'] : ['noexiste.timing@example.com', 'existe.timing@example.com'];
      for (const email of order) {
        const before = performance.now();
        const res = await requestLink(app, email);
        const elapsed = performance.now() - before;
        expect(res.status).toBe(202);
        times.set(email, [...(times.get(email) ?? []), elapsed]);
      }
    }
    const median = (samples: number[]) => {
      const sorted = [...samples].sort((a, b) => a - b);
      return (sorted[9]! + sorted[10]!) / 2;
    };
    const existing = median(times.get('existe.timing@example.com')!);
    const missing = median(times.get('noexiste.timing@example.com')!);
    expect(existing).toBeGreaterThanOrEqual(300);
    expect(missing).toBeGreaterThanOrEqual(300);
    expect(Math.abs(existing - missing)).toBeLessThan(60);
    expect(mailer.started()).toBe(20); // los 20 envíos de la cuenta que existe empezaron y siguen colgados
    mailer.openGate();
  });
});
