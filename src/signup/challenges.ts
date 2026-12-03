import type { Queryable } from '../access/authorize-client.ts';

export const EXPIRY_S = 600;
export const RESEND_S = 60;
export const PROFILE_S = 900;
export const MAX_ATTEMPTS = 5;

export type ChallengeKey = { uid: string; clientId: string; applicationId: string };
export type Challenge = {
  id: string;
  email_normalized: string;
  code_hmac: Buffer;
  created_at: Date;
  expires_at: Date;
  verified_at: Date | null;
  attempts: number;
};

const LIVE = 'consumed_at IS NULL AND superseded_at IS NULL';

export const lockIssuance = async (db: Queryable, uid: string): Promise<void> => {
  // La primera emisión también se serializa, aunque aún no exista ninguna fila para bloquear.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('signup:' || $1::text, 0))", [uid]);
};

export const findLiveChallenge = async (
  db: Queryable, key: ChallengeKey, lock = false,
): Promise<Challenge | undefined> => {
  const { rows } = await db.query<Challenge>(
    `SELECT id, email_normalized, code_hmac, created_at, expires_at, verified_at, attempts
       FROM signup_challenges
      WHERE interaction_uid = $1 AND client_id = $2 AND application_id = $3 AND ${LIVE}
      ${lock ? 'FOR UPDATE' : ''}`,
    [key.uid, key.clientId, key.applicationId],
  );
  return rows[0];
};

export const supersedeChallenge = async (db: Queryable, id: string, now: Date): Promise<void> => {
  await db.query(`UPDATE signup_challenges SET superseded_at = $2 WHERE id = $1 AND ${LIVE}`, [id, now]);
};

export const insertChallenge = async (
  db: Queryable, key: ChallengeKey, email: string, hmac: Buffer, now: Date,
): Promise<void> => {
  await db.query(
    `INSERT INTO signup_challenges
       (interaction_uid, client_id, application_id, email_normalized, code_hmac, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [key.uid, key.clientId, key.applicationId, email, hmac, now, new Date(now.getTime() + EXPIRY_S * 1000)],
  );
};

export const reserveAttempt = async (db: Queryable, id: string, now: Date) => {
  const { rows } = await db.query<Pick<Challenge, 'attempts' | 'code_hmac'>>(
    `UPDATE signup_challenges SET attempts = attempts + 1
      WHERE id = $1 AND expires_at > $2 AND attempts < $3 AND verified_at IS NULL AND ${LIVE}
      RETURNING attempts, code_hmac`, [id, now, MAX_ATTEMPTS],
  );
  return rows[0];
};

export const readPendingAttempts = async (db: Queryable, id: string): Promise<number | undefined> => {
  const { rows } = await db.query<Pick<Challenge, 'attempts'>>(
    `SELECT attempts FROM signup_challenges WHERE id = $1 AND verified_at IS NULL AND ${LIVE}`,
    [id],
  );
  return rows[0]?.attempts;
};

export const markVerified = async (db: Queryable, id: string, now: Date): Promise<boolean> => {
  const result = await db.query(
    `UPDATE signup_challenges SET verified_at = $2 WHERE id = $1 AND verified_at IS NULL AND ${LIVE}`,
    [id, now],
  );
  return result.rowCount === 1;
};

export const consumeChallenge = async (db: Queryable, id: string, now: Date): Promise<boolean> => {
  const result = await db.query(
    `UPDATE signup_challenges SET consumed_at = $2 WHERE id = $1 AND verified_at IS NOT NULL AND ${LIVE}`,
    [id, now],
  );
  return result.rowCount === 1;
};

export const listSupersededCodes = async (db: Queryable, key: ChallengeKey) => {
  const { rows } = await db.query<Pick<Challenge, 'code_hmac' | 'email_normalized'>>(
    `SELECT code_hmac, email_normalized FROM signup_challenges
      WHERE interaction_uid = $1 AND client_id = $2 AND application_id = $3 AND superseded_at IS NOT NULL`,
    [key.uid, key.clientId, key.applicationId],
  );
  return rows;
};
