import { it, expect } from 'vitest';
import { profileDetails } from '../../src/signup/policy.ts';

it.each([[14, 'PASSWORD_TOO_SHORT'], [15, undefined], [128, undefined], [129, 'PASSWORD_TOO_LONG']])(
  'AUT-15-AC1: contraseña de %d code points', (length, code) => {
    const errors = profileDetails('Ana', '😀'.repeat(length), 'persona@example.com');
    expect(errors.map((error) => error.code)).toEqual(code ? [code] : []);
  },
);

it('AUT-15-AC1: devuelve nombre requerido y contraseña igual al email en un solo intento', () => {
  expect(profileDetails('   ', ' Persona@Example.Com ', 'persona@example.com')).toEqual([
    { field: 'name', code: 'NAME_REQUIRED' },
    { field: 'password', code: 'PASSWORD_EQUALS_EMAIL' },
  ]);
  expect(profileDetails('ñ'.repeat(80), 'una contraseña larga', 'a@b.c')).toEqual([]);
  expect(profileDetails('😀'.repeat(81), 'una contraseña larga', 'a@b.c')).toEqual([
    { field: 'name', code: 'NAME_TOO_LONG' },
  ]);
});
