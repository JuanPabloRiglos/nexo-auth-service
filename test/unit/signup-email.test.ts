import { it, expect } from 'vitest';
import { signupEmail } from '../../src/signup/policy.ts';

it.each(['a<victima@x.com>', 'x,victima@x.com', 'a@b.c\u0000', 'a@b', 'a\n@b.c'])(
  'AUT-15-AC1: rechaza una dirección inválida %j', (email) => {
    expect(signupEmail(email)).toBeUndefined();
  },
);

it('AUT-15-AC1: normaliza una dirección con etiqueta y subdominio', () => {
  expect(signupEmail(' Ana.Perez+tag@Ejemplo.Com.Ar ')).toBe('ana.perez+tag@ejemplo.com.ar');
});
