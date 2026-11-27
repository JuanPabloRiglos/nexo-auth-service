import { randomBytes } from 'node:crypto';

import type { Queryable } from '../access/authorize-client.ts';
import { normalizeEmail } from './email.ts';
import { hashPassword, verifyPassword } from './password.ts';

export type Authenticator = (email: string, password: string) => Promise<{ userId: string } | undefined>;

// FR-04: email inexistente, user suspendido, sin credencial y password incorrecto son
// indistinguibles para quien llama (`undefined`) y cuestan UNA verificación Argon2id: cuando no
// hay hash real que comparar se verifica contra un hash dummy calculado al arrancar.
export const createAuthenticator = (db: Queryable): Authenticator => {
  // Se calcula al arrancar (eager); si el cálculo falla, la promesa rechazada NO se queda
  // cacheada: se descarta y el próximo login la recalcula (un fallo transitorio no deja a todos
  // los logins sin hash real con 500 para siempre).
  let dummy: Promise<string> | undefined;
  const dummyHash = (): Promise<string> => {
    dummy ??= hashPassword(randomBytes(24).toString('base64url')).catch((err: unknown) => {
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
    const matches = await verifyPassword(hash, password);
    return eligible && matches ? { userId: (row as { id: string }).id } : undefined;
  };
};
