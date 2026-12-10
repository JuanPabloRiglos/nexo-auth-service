import { createHmac } from 'node:crypto';

import { ipKey } from '../security/client-ip.ts';
import { normalizeEmail } from './email.ts';

// AUT-32 D1: digests con clave de lo que Auth guarda para frenar y auditar. Un HMAC-SHA256 con una clave que
// vive fuera de la base no se revierte con una lista precomputada de emails o del espacio IPv4. El prefijo de
// dominio ('email\0' / 'ip\0') evita que el digest de un email coincida con el de una IP.
export type PiiHasher = Readonly<{
  // Clave de rate limit por email (32 bytes). Se calcula exista o no la cuenta, así el freno no enumera.
  email: (raw: string) => Buffer;
  // `emailHash` de auditoría: el mismo digest en hex, solo si el texto tiene forma de email; si no, null
  // (alguien que pegó la contraseña en el campo email no la deja hasheada).
  auditEmail: (raw: string) => string | null;
  // Clave de rate limit por IP (`ipKey`: IPv4 entera, IPv6 por /64).
  ip: (raw: string) => Buffer;
}>;

export const createPiiHasher = (base64urlKey: string): PiiHasher => {
  const key = Buffer.from(base64urlKey, 'base64url');
  const mac = (domain: string, value: string): Buffer => createHmac('sha256', key).update(`${domain}\0${value}`).digest();
  const email = (raw: string): Buffer => mac('email', normalizeEmail(raw));
  return Object.freeze({
    email,
    auditEmail: (raw: string) => (/^[^@\s]+@[^@\s]+$/.test(normalizeEmail(raw)) ? email(raw).toString('hex') : null),
    ip: (raw: string): Buffer => mac('ip', ipKey(raw)),
  });
};
