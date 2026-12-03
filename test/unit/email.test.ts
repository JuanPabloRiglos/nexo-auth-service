import { describe, it, expect } from 'vitest';

import { normalizeEmail } from '../../src/identity/email.ts';

describe('normalizeEmail', () => {
  it('AUT-5-AC1: recorta espacios y baja a minúsculas la dirección completa', () => {
    expect(normalizeEmail('  Juan.Perez+Tag@Example.COM \n')).toBe('juan.perez+tag@example.com');
  });

  it('AUT-5-AC1: baja también caracteres Unicode', () => {
    expect(normalizeEmail('ÁNGEL@EJEMPLO.ES')).toBe('ángel@ejemplo.es');
  });

  it('AUT-5-AC1: no aplica reglas por proveedor (puntos y +tag se conservan)', () => {
    expect(normalizeEmail('a.b+c@gmail.com')).toBe('a.b+c@gmail.com');
  });
});
