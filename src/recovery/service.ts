import { recordAuditEvent } from '../audit/audit-events.ts';
import type { PiiHasher } from '../identity/pii-hash.ts';
import type { HashLimiter } from '../identity/hash-limiter.ts';
import { hashPassword } from '../identity/password.ts';
import { revokeEverythingForUser } from '../identity/revoke-user.ts';
import type { Mailer, MailMessage } from '../mail/mailer.ts';
import { consume } from '../security/throttle.ts';
import type { AuthConfig } from '../shared/config.ts';
import { describeDbError, transaction, type Db } from '../shared/db.ts';
import { passwordCodes } from '../signup/policy.ts';
import { RecoveryError } from './errors.ts';
import { recoveryCompletedMessage, recoveryLink, recoveryRequestMessage } from './mail-templates.ts';
import {
  consumeToken, findToken, generateToken, hashToken, insertToken, invalidateLiveTokens, invalidReason, lockToken,
  lockUser, type InvalidReason,
} from './tokens.ts';

// D3: toda respuesta 202 del pedido sale no antes de este piso (tapa la diferencia de la transacción de la cuenta que existe).
export const RECOVERY_RESPONSE_FLOOR_MS = 300;

type Log = { warn: (obj: object | string, msg?: string) => void };
export type RecoveryContext = { requestId: string; ip: string | null; log: Log };

type RecoveryDeps = {
  db: Db;
  mailer: Mailer;
  hashLimiter: HashLimiter;
  pii: PiiHasher;
  recovery: AuthConfig['recovery'];
  // Origen de OIDC_ISSUER: el link del mail se arma SOLO con esto, nunca con el Host del request.
  issuerOrigin: string;
  log: Log;
  clock: () => Date;
};

type RequestReason = 'sent' | 'unknown_email' | 'suspended' | 'no_credential' | 'throttled';

const classifyMailError = (error: unknown): { errCode?: string; responseCode?: number } => {
  const { code, responseCode } = (error ?? {}) as { code?: unknown; responseCode?: unknown };
  return {
    ...(typeof code === 'string' ? { errCode: code } : {}),
    ...(typeof responseCode === 'number' ? { responseCode } : {}),
  };
};

export const createRecoveryService = ({ db, mailer, hashLimiter, pii, recovery, issuerOrigin, log, clock }: RecoveryDeps) => {
  // D4: envíos en curso. `drain` (hook onClose) los espera para no cortar un envío ni dejar queries después del cierre.
  const pending = new Set<Promise<void>>();

  // D4: envío diferido que NUNCA propaga. Todo el cuerpo va en try/catch: un rechazo sin atender tumbaría el proceso.
  const deferSend = (message: MailMessage, retryKey?: Buffer): void => {
    const job = (async () => {
      try {
        await mailer.send(message);
      } catch (error) {
        try {
          // Solo una clasificación (código del sistema o respuesta SMTP): el mensaje puede traer direcciones.
          log.warn({ mailError: classifyMailError(error) }, 'recovery.mail_failed');
          // Sin esto, un SMTP caído deja a la persona una hora sin poder pedir otro link.
          if (retryKey !== undefined) {
            await db.query("DELETE FROM login_throttle WHERE scope = 'recovery_email' AND key_hash = $1", [retryKey]);
          }
        } catch (error) {
          log.warn({ dbError: describeDbError(error) }, 'recovery.mail_cleanup_failed');
        }
      }
    })().catch(() => undefined);
    pending.add(job);
    void job.finally(() => pending.delete(job));
  };

  const failed = (ctx: RecoveryContext, userId: string, reason: InvalidReason, now: Date) =>
    recordAuditEvent(db, {
      action: 'auth.recovery.failed', actorUserId: userId, tenantId: null, requestId: ctx.requestId, ip: ctx.ip,
      metadata: { reason },
    }, now);

  // Token existente y válido (lectura sin lock) o `RECOVERY_TOKEN_INVALID`. Audita `failed` solo si el token existe.
  const validToken = async (ctx: RecoveryContext, token: string, audit: boolean) => {
    const row = await findToken(db, hashToken(token));
    if (!row) {
      if (audit) ctx.log.warn('recovery.token_unknown');
      throw new RecoveryError('RECOVERY_TOKEN_INVALID');
    }
    const now = clock();
    const reason = invalidReason(row, now);
    if (reason) {
      if (audit) await failed(ctx, row.user_id, reason, now);
      throw new RecoveryError('RECOVERY_TOKEN_INVALID');
    }
    return row;
  };

  return {
    // `email` ya viene normalizado y validado (400 si no). El freno por IP lo aplica la ruta ANTES.
    async requestRecovery(ctx: RecoveryContext, email: string): Promise<void> {
      const now = clock();
      const key = pii.email(email);
      const audit = (reason: RequestReason, userId: string | null = null) =>
        recordAuditEvent(db, {
          action: 'auth.recovery.requested', actorUserId: userId, tenantId: null, requestId: ctx.requestId, ip: ctx.ip,
          metadata: { emailHash: pii.auditEmail(email), reason },
        }, now);

      // Freno silencioso: 202 sin token ni mail, y el token válido anterior sigue valiendo (si no, un atacante
      // invalidaría el link de la víctima más de una vez por hora).
      const limit = await consume(db, 'recovery_email', key, recovery.emailLimit, recovery.windowS, now);
      if (!limit.allowed) return audit('throttled');

      const found = await db.query<{ id: string; status: 'active' | 'suspended'; has_credential: boolean }>(
        `SELECT u.id, u.status,
                EXISTS (SELECT 1 FROM credentials c WHERE c.user_id = u.id AND c.kind = 'password' AND c.disabled_at IS NULL)
                  AS has_credential
           FROM user_emails e JOIN users u ON u.id = e.user_id WHERE e.email_normalized = $1`,
        [email],
      );
      const person = found.rows[0];
      if (!person) return audit('unknown_email');
      if (person.status !== 'active') return audit('suspended');
      if (!person.has_credential) return audit('no_credential');

      const token = generateToken();
      const outcome = await transaction(db, async (client): Promise<RequestReason> => {
        // Primer lock del orden global; se revalida con el lock tomado.
        const status = await lockUser(client, person.id);
        if (status !== 'active') return 'suspended';
        await invalidateLiveTokens(client, person.id, now);
        await insertToken(client, person.id, hashToken(token), now);
        await recordAuditEvent(client, {
          action: 'auth.recovery.requested', actorUserId: person.id, tenantId: null, requestId: ctx.requestId,
          ip: ctx.ip, metadata: { emailHash: pii.auditEmail(email), reason: 'sent' },
        }, now);
        return 'sent';
      });
      if (outcome !== 'sent') return audit(outcome);
      // Solo este camino manda mail: esperar el envío delataría la cuenta por tiempo.
      deferSend(recoveryRequestMessage(email, recoveryLink(issuerOrigin, token)), key);
      return undefined;
    },

    async checkToken(ctx: RecoveryContext, token: string): Promise<void> {
      await validToken(ctx, token, false);
    },

    async completeRecovery(ctx: RecoveryContext, token: string, newPassword: string): Promise<void> {
      const row = await validToken(ctx, token, true);
      const emails = (await db.query<{ email_normalized: string }>(
        'SELECT email_normalized FROM user_emails WHERE user_id = $1', [row.user_id],
      )).rows.map((r) => r.email_normalized);
      const codes = passwordCodes(newPassword, emails);
      if (codes.length > 0) {
        throw new RecoveryError('VALIDATION_FAILED', codes.map((code) => ({ field: 'newPassword', code })));
      }
      // Fuera de la transacción: el hash es lento y no debe tener locks tomados. Con la cola llena propaga
      // `HashCapacityError` (429) sin consumir el token.
      const secretHash = await hashLimiter.run(() => hashPassword(newPassword));

      const hash = hashToken(token);
      const done = await transaction(db, async (client) => {
        // Orden global: PRIMERO la fila del user, DESPUÉS el token y su revalidación (igual que la suspensión).
        await lockUser(client, row.user_id);
        const locked = await lockToken(client, hash);
        const now = clock();
        const reason = locked ? invalidReason(locked, now) : 'invalidated';
        if (!locked || reason) return { ok: false as const, reason: reason ?? 'invalidated', now };
        const changed = await client.query(
          `UPDATE credentials SET secret_hash = $2, changed_at = $3
            WHERE user_id = $1 AND kind = 'password' AND disabled_at IS NULL`,
          [row.user_id, secretHash, now],
        );
        // Sin credencial activa (se deshabilitó después del pedido) no hay nada que cambiar.
        if (changed.rowCount !== 1) return { ok: false as const, reason: 'invalidated' as const, now };
        await consumeToken(client, locked.id, now);
        await revokeEverythingForUser(client, row.user_id, now);
        // Un código de entrada pendiente no sobrevive al cambio. `user_emails.verified_at` no se toca.
        await client.query(
          `UPDATE signup_challenges SET superseded_at = $2
            WHERE email_normalized = ANY($1::text[]) AND consumed_at IS NULL AND superseded_at IS NULL`,
          [emails, now],
        );
        await recordAuditEvent(client, {
          action: 'auth.recovery.completed', actorUserId: row.user_id, tenantId: null, requestId: ctx.requestId,
          ip: ctx.ip, metadata: { targetUserId: row.user_id },
        }, now);
        return { ok: true as const, now };
      });
      if (!done.ok) {
        await failed(ctx, row.user_id, done.reason, done.now);
        throw new RecoveryError('RECOVERY_TOKEN_INVALID');
      }
      // El COMMIT es `t0`. El mail de confirmación va después y sin esperarlo (si falla, solo el log).
      const primary = (await db.query<{ email_normalized: string }>(
        'SELECT email_normalized FROM user_emails WHERE user_id = $1 ORDER BY is_primary DESC, created_at LIMIT 1',
        [row.user_id],
      )).rows[0];
      if (primary) deferSend(recoveryCompletedMessage(primary.email_normalized));
    },

    // Hook `onClose`: espera los envíos en curso (nunca rechazan).
    async drain(): Promise<void> {
      await Promise.allSettled([...pending]);
    },
  };
};

export type RecoveryService = ReturnType<typeof createRecoveryService>;
