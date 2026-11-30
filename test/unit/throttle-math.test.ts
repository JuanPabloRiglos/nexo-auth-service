import { describe, expect, it } from 'vitest';

import { gcra } from '../../src/security/throttle.ts';

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const W = 900_000; // 15 min
const L = 5; // T = 180 s

// Aplica `n` intentos al mismo instante y devuelve el último resultado y el tat acumulado.
const attempt = (tat: number | undefined, now: number) => gcra(tat, now, L, W);

describe('gcra (AUT-8, D1)', () => {
  it('AUT-8-AC1: 5 intentos seguidos pasan y el 6.º da Retry-After 180', () => {
    let tat: number | undefined;
    for (let i = 0; i < 5; i++) {
      const r = attempt(tat, NOW);
      expect(r.allowed, `intento ${i + 1}`).toBe(true);
      if (r.allowed) tat = r.tat;
    }
    const sixth = attempt(tat, NOW);
    expect(sixth).toMatchObject({ allowed: false, retryAfterS: 180 });
  });

  it('AUT-8-AC1: 180 s después del 6.º rechazo pasa un intento más (y el siguiente no)', () => {
    let tat: number | undefined;
    for (let i = 0; i < 5; i++) {
      const r = attempt(tat, NOW);
      if (r.allowed) tat = r.tat;
    }
    const later = attempt(tat, NOW + 180_000);
    expect(later.allowed).toBe(true);
    if (later.allowed) tat = later.tat;
    expect(attempt(tat, NOW + 180_000).allowed).toBe(false);
  });

  it('AUT-8-AC1: el rechazo no avanza el tat (devuelve solo la espera) y el Retry-After redondea hacia arriba', () => {
    let tat: number | undefined;
    for (let i = 0; i < 5; i++) {
      const r = attempt(tat, NOW);
      if (r.allowed) tat = r.tat;
    }
    // A +0,5 s faltan 179,5 s: se redondea a 180.
    expect(attempt(tat, NOW + 500)).toMatchObject({ allowed: false, retryAfterS: 180 });
    // A +100 s faltan 80 s.
    expect(attempt(tat, NOW + 100_000)).toMatchObject({ allowed: false, retryAfterS: 80 });
    // A +179,2 s faltan 0,8 s: 1 (nunca 0).
    expect(attempt(tat, NOW + 179_200)).toMatchObject({ allowed: false, retryAfterS: 1 });
  });

  it('AUT-8-AC1: con un tat guardado de now + 10 h, el próximo intento a now + W pasa (el least)', () => {
    const inflated = NOW + 10 * 3_600_000;
    // El Retry-After del rechazo está acotado a T aunque el tat sea enorme...
    const blocked = attempt(inflated, NOW);
    expect(blocked).toMatchObject({ allowed: false, retryAfterS: 180 });
    // ...y el rechazo devuelve el tat acotado a now + W para PERSISTIRLO (si no, el tat inflado
    // seguiría rechazando por horas aunque el Retry-After diga 180 s).
    if (blocked.allowed) throw new Error('se esperaba un rechazo');
    expect(blocked.tat).toBe(NOW + W);
    expect(attempt(blocked.tat, NOW + W).allowed).toBe(true);
  });

  it('AUT-8-AC1: el IP a 30 / 900 s tiene T = 30 s', () => {
    let tat: number | undefined;
    for (let i = 0; i < 30; i++) {
      const r = gcra(tat, NOW, 30, W);
      expect(r.allowed).toBe(true);
      if (r.allowed) tat = r.tat;
    }
    expect(gcra(tat, NOW, 30, W)).toMatchObject({ allowed: false, retryAfterS: 30 });
  });

  it('AUT-8-AC1: un tat viejo (ya vencido) se trata como clave nueva', () => {
    expect(attempt(NOW - 3_600_000, NOW)).toEqual({ allowed: true, tat: NOW + 180_000 });
  });
});
