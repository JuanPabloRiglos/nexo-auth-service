import { createHash, randomBytes } from 'node:crypto';

import type { Queryable } from '../access/authorize-client.ts';

// AUT-29 D2: 32 bytes de `randomBytes` en base64url (43 caracteres). En la base solo vive el SHA-256 (sin clave: 256 bits
// de entropía no se adivinan; mismo criterio que `oidc_payloads.id_hash`). El token en claro existe solo en memoria y en
// el mail.
export const TOKEN_TTL_S = 1800;
export const TOKEN_PATTERN = '^[A-Za-z0-9_-]{43}$';

export const generateToken = (): string => randomBytes(32).toString('base64url');
export const hashToken = (token: string): Buffer => createHash('sha256').update(token).digest();

export type TokenRow = {
  id: string;
  user_id: string;
  expires_at: Date;
  consumed_at: Date | null;
  invalidated_at: Date | null;
  user_status: 'active' | 'suspended';
};

export type InvalidReason = 'consumed' | 'invalidated' | 'expired' | 'suspended';

// "Válido" = vivo (sin consumir ni invalidar), no vencido y la persona `active`.
export const invalidReason = (row: TokenRow, now: Date): InvalidReason | undefined => {
  if (row.consumed_at !== null) return 'consumed';
  if (row.invalidated_at !== null) return 'invalidated';
  if (row.expires_at.getTime() <= now.getTime()) return 'expired';
  if (row.user_status !== 'active') return 'suspended';
  return undefined;
};

const SELECT = `SELECT t.id, t.user_id, t.expires_at, t.consumed_at, t.invalidated_at, u.status AS user_status
                  FROM password_recovery_tokens t JOIN users u ON u.id = t.user_id
                 WHERE t.token_hash = $1`;

export const findToken = async (db: Queryable, hash: Buffer): Promise<TokenRow | undefined> =>
  (await db.query<TokenRow>(SELECT, [hash])).rows[0];

// Dentro de la transacción de `complete`, DESPUÉS de `lockUser` (orden global de locks: primero la fila del user).
export const lockToken = async (db: Queryable, hash: Buffer): Promise<TokenRow | undefined> =>
  (await db.query<TokenRow>(`${SELECT} FOR UPDATE OF t`, [hash])).rows[0];

// Primer lock del orden global (data-model-mvp). Devuelve el estado actual de la persona.
export const lockUser = async (db: Queryable, userId: string): Promise<'active' | 'suspended' | undefined> =>
  (await db.query<{ status: 'active' | 'suspended' }>('SELECT status FROM users WHERE id = $1 FOR UPDATE', [userId]))
    .rows[0]?.status;

// Invalida el token vivo de la persona (aunque ya haya vencido: el índice único parcial no mira `expires_at`).
export const invalidateLiveTokens = async (db: Queryable, userId: string, now: Date): Promise<void> => {
  await db.query(
    'UPDATE password_recovery_tokens SET invalidated_at = $2 WHERE user_id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL',
    [userId, now],
  );
};

export const insertToken = async (db: Queryable, userId: string, hash: Buffer, now: Date): Promise<void> => {
  await db.query(
    `INSERT INTO password_recovery_tokens (user_id, token_hash, created_at, expires_at)
     VALUES ($1, $2, $3::timestamptz, $3::timestamptz + make_interval(secs => $4::double precision))`,
    [userId, hash, now, TOKEN_TTL_S],
  );
};

export const consumeToken = async (db: Queryable, id: string, now: Date): Promise<void> => {
  await db.query('UPDATE password_recovery_tokens SET consumed_at = $2 WHERE id = $1', [id, now]);
};
