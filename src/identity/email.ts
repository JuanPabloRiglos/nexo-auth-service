import { createHash } from 'node:crypto';

// Política global de data-model-mvp.md: trim + minúsculas de la dirección completa, sin reglas
// por proveedor (ni puntos de Gmail ni +tag). La usan el seed y, después, FR-05.
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

// SHA-256 del email normalizado (D2 de AUT-8): la clave del rate limit por email. Se calcula
// exista o no la cuenta, así el freno no enumera. Sin clave por ahora (el HMAC es de AUT-13).
export const emailDigest = (email: string): Buffer => createHash('sha256').update(normalizeEmail(email)).digest();

// El `emailHash` de auditoría (D8): el mismo digest en hex, pero solo si el texto tiene forma de
// email; si no, null (alguien que pegó la contraseña en el campo email no la deja hasheada).
export const auditEmailHash = (email: string): string | null =>
  /^[^@\s]+@[^@\s]+$/.test(normalizeEmail(email)) ? emailDigest(email).toString('hex') : null;
