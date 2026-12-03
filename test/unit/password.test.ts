import { describe, it, expect } from 'vitest';

import { hashPassword, verifyPassword } from '../../src/identity/password.ts';

describe('password (Argon2id)', () => {
  it('AUT-5-AC1: hashPassword devuelve PHC argon2id con los parámetros de FR-04', async () => {
    const hash = await hashPassword('una contraseña larga y razonable');
    expect(hash.startsWith('$argon2id$v=19$m=19456,t=2,p=1$')).toBe(true);
  });

  it('AUT-5-AC1: dos hashes del mismo valor difieren (salt aleatorio)', async () => {
    const a = await hashPassword('una contraseña larga y razonable');
    const b = await hashPassword('una contraseña larga y razonable');
    expect(a).not.toBe(b);
  });

  it('AUT-5-AC1: verifyPassword da true con el correcto y false con otro', async () => {
    const hash = await hashPassword('una contraseña larga y razonable');
    expect(await verifyPassword(hash, 'una contraseña larga y razonable')).toBe(true);
    expect(await verifyPassword(hash, 'otra contraseña distinta!!')).toBe(false);
  });
});
