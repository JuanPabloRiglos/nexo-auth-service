import { randomBytes } from 'node:crypto';

import type { Queryable } from '../access/authorize-client.ts';
import { normalizeEmail } from './email.ts';
import { createHashLimiter, type HashLimiter } from './hash-limiter.ts';
import { hashPassword, verifyPassword } from './password.ts';

// `reason` es interno (auditoría): nunca sale en la respuesta, que es el mismo 401 para todos.
export type FailureReason = 'unknown_email' | 'bad_password' | 'suspended' | 'no_credential';
export type AuthResult = { ok: true; userId: string } | { ok: false; reason: FailureReason; userId?: string };
export type Authenticator = (email: string, password: string) => Promise<AuthResult>;

// FR-04: email inexistente, user suspendido, sin credencial y password incorrecto son
// indistinguibles para quien llama (mismo 401) y cuestan UNA verificación Argon2id: cuando no
// hay hash real que comparar se verifica contra un hash dummy calculado al arrancar.
// D7 de AUT-8: todo hash (también el dummy) pasa por el limiter, POR FUERA de hashPassword y de
// verifyPassword; un `HashCapacityError` (cola llena) se propaga y la ruta lo mapea a 429.
export const createAuthenticator = (
  db: Queryable,
  limiter: HashLimiter = createHashLimiter({ concurrency: 3, queue: 16 }),
): Authenticator => {
  // Se calcula al arrancar (eager); si el cálculo falla, la promesa rechazada NO se queda
  // cacheada: se descarta y el próximo login la recalcula (un fallo transitorio no deja a todos
  // los logins sin hash real con 500 para siempre).
  let dummy: Promise<string> | undefined;
  const dummyHash = (): Promise<string> => {
    dummy ??= limiter.run(() => hashPassword(randomBytes(24).toString('base64url'))).catch((err: unknown) => {
      dummy = undefined;
      throw err;
    });
    return dummy;
  };
  dummyHash().catch(() => undefined); // solo evita el unhandled rejection del arranque

  return async (email, password) => {
    const { rows } = await db.query<{ id: string; status: string; secret_hash: string | null }>(
      `SELECT u.id, u.status, c.secret_hash
         FROM user_emails e
         JOIN users u ON u.id = e.user_id
         LEFT JOIN credentials c ON c.user_id = u.id AND c.kind = 'password' AND c.disabled_at IS NULL
        WHERE e.email_normalized = $1`,
      [normalizeEmail(email)],
    );
    const row = rows[0];
    const eligible = row !== undefined && row.status === 'active' && row.secret_hash !== null;
    const hash = eligible ? (row.secret_hash as string) : await dummyHash();
    const matches = await limiter.run(() => verifyPassword(hash, password));
    if (eligible && matches) return { ok: true, userId: row.id };
    if (row === undefined) return { ok: false, reason: 'unknown_email' };
    if (row.status !== 'active') return { ok: false, reason: 'suspended', userId: row.id };
    if (row.secret_hash === null) return { ok: false, reason: 'no_credential', userId: row.id };
    return { ok: false, reason: 'bad_password', userId: row.id };
  };
};
