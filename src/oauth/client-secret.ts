import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// Secreto de un client confidencial (T8): 32 bytes aleatorios en base64url. Con 256 bits de
// entropía Argon2 no aporta y costaría CPU en cada /token; basta SHA-256.
const generate = (): string => randomBytes(32).toString('base64url');

// SHA-256 sobre los bytes UTF-8 del string tal como viaja (no se decodifica base64url).
const hash = (secret: string): Buffer => createHash('sha256').update(secret, 'utf8').digest();

// Acepta cualquier string sin tirar: hashea y compara dos digests de 32 B en tiempo constante.
const compare = (secret: string, expectedHash: Uint8Array): boolean => {
  const actual = hash(secret);
  return expectedHash.length === actual.length && timingSafeEqual(actual, expectedHash);
};

export const clientSecret = { generate, hash, compare };
