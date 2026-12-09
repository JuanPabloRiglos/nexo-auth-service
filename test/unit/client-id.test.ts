import { describe, expect, it } from 'vitest';

import { generateClientId, slugOf } from '../../src/account/client-id.ts';

describe('AUT-24 client_id', () => {
  it('AUT-24-AC1: el slug de "Brújula Ñandú!!" es brujula-nandu y el de "!!!" es app', () => {
    expect(slugOf('Brújula Ñandú!!')).toBe('brujula-nandu');
    expect(slugOf('!!!')).toBe('app');
    expect(slugOf('  --Mi  App--  ')).toBe('mi-app');
  });

  it('AUT-24-AC1: el slug mide a lo sumo 24 y no termina en guion', () => {
    const slug = slugOf('abcdefghijklmnopqrstuvw xyz');
    expect(slug.length).toBeLessThanOrEqual(24);
    expect(slug).not.toMatch(/-$/);
    expect(slugOf('a'.repeat(100))).toHaveLength(24);
  });

  it('AUT-24-AC2: el client_id es slug-sufijo de 6 [a-z0-9] y cumple el patrón de la ruta', () => {
    for (let i = 0; i < 50; i++) {
      const id = generateClientId('Brújula');
      expect(id).toMatch(/^brujula-[a-z0-9]{6}$/);
      expect(id).toMatch(/^[a-z0-9-]{3,64}$/);
    }
    expect(generateClientId('!!!')).toMatch(/^app-[a-z0-9]{6}$/);
    expect(new Set(Array.from({ length: 30 }, () => generateClientId('x'))).size).toBeGreaterThan(25);
  });
});
