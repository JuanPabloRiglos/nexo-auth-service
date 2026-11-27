import { describe, it, expect } from 'vitest';

import { clientSecret } from '../../src/oauth/client-secret.ts';

describe('client-secret', () => {
  it('AUT-5-AC1: hash("abc") es el vector SHA-256 conocido', () => {
    expect(clientSecret.hash('abc').toString('hex')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('AUT-5-AC1: generate da 43 caracteres base64url distintos cada vez', () => {
    const a = clientSecret.generate();
    const b = clientSecret.generate();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it('AUT-5-AC1: compare acepta el secreto generado y rechaza otro', () => {
    const secret = clientSecret.generate();
    const hash = clientSecret.hash(secret);
    expect(clientSecret.compare(secret, hash)).toBe(true);
    expect(clientSecret.compare(clientSecret.generate(), hash)).toBe(false);
  });

  it('AUT-5-AC1: compare con vacío, 10 000 caracteres y no base64url devuelve false sin tirar', () => {
    const hash = clientSecret.hash(clientSecret.generate());
    expect(clientSecret.compare('', hash)).toBe(false);
    expect(clientSecret.compare('a'.repeat(10_000), hash)).toBe(false);
    expect(clientSecret.compare('%%', hash)).toBe(false);
  });
});
