import { createHash, createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { generateDevKeys } from '../../src/cli/dev-keys.ts';
import { createPiiHasher } from '../../src/identity/pii-hash.ts';

const keyA = randomBytes(32).toString('base64url');
const keyB = randomBytes(32).toString('base64url');

describe('createPiiHasher (AUT-32, D1)', () => {
  it('AUT-32-AC1: mismo email y misma clave dan el mismo digest; otra clave, otro', () => {
    const a = createPiiHasher(keyA);
    expect(a.email('a@b.c').equals(createPiiHasher(keyA).email('a@b.c'))).toBe(true);
    expect(a.email('a@b.c').equals(createPiiHasher(keyB).email('a@b.c'))).toBe(false);
    expect(a.ip('203.0.113.7').equals(createPiiHasher(keyB).ip('203.0.113.7'))).toBe(false);
  });

  it('AUT-32-AC1: normaliza el email y el digest es el HMAC-SHA256 con prefijo de dominio, no un SHA-256 pelado', () => {
    const hasher = createPiiHasher(keyA);
    const digest = hasher.email('  A@B.C ');
    expect(digest).toHaveLength(32);
    expect(digest.equals(hasher.email('a@b.c'))).toBe(true);
    const hmac = createHmac('sha256', Buffer.from(keyA, 'base64url')).update('email\0a@b.c').digest();
    expect(digest.equals(hmac)).toBe(true);
    expect(digest.equals(createHash('sha256').update('a@b.c').digest())).toBe(false);
  });

  it('AUT-32-AC1: la IP usa ipKey (un /64 IPv6 da la misma clave) y el digest de un email nunca coincide con el de una IP', () => {
    const hasher = createPiiHasher(keyA);
    expect(hasher.ip('2001:db8:1:2::1').equals(hasher.ip('2001:db8:1:2:ffff::9'))).toBe(true);
    expect(hasher.ip('203.0.113.7').equals(createHash('sha256').update('203.0.113.7').digest())).toBe(false);
    for (const input of ['203.0.113.7', 'a@b.c', 'x']) {
      expect(hasher.email(input).equals(hasher.ip(input))).toBe(false);
    }
  });

  it('AUT-32-AC1: auditEmail es el digest en hex solo si el texto tiene forma de email; si no, null', () => {
    const hasher = createPiiHasher(keyA);
    expect(hasher.auditEmail('A@B.c ')).toBe(hasher.email('a@b.c').toString('hex'));
    expect(hasher.auditEmail('no es email')).toBeNull();
    expect(hasher.auditEmail('una-clave-pegada')).toBeNull();
  });
});

describe('generateDevKeys (AUT-32, D6)', () => {
  it('AUT-32-D6: incluye piiHashKey base64url de al menos 43 caracteres', () => {
    expect(generateDevKeys().piiHashKey).toMatch(/^[A-Za-z0-9_-]{43,}$/);
  });
});
