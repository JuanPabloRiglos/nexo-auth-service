import type { PoolClient } from 'pg';
import { authorizeClient, findApplicationSignupInfo, type Queryable } from '../access/authorize-client.ts';
import { recordAuditEvent } from '../audit/audit-events.ts';
import { auditEmailHash } from '../identity/email.ts';
import type { HashLimiter } from '../identity/hash-limiter.ts';
import { hashPassword } from '../identity/password.ts';
import type { Mailer } from '../mail/mailer.ts';
import type { Db } from '../shared/db.ts';
import { createSignupUser, findSignupUser, linkApplication, listOtherApps } from './accounts.ts';
import {
  consumeChallenge, findLiveChallenge, insertChallenge, listSupersededCodes, lockIssuance, markVerified,
  MAX_ATTEMPTS, PROFILE_S, readPendingAttempts, RESEND_S, reserveAttempt, supersedeChallenge, type Challenge,
} from './challenges.ts';
import { codeHmac, generateCode, verifyCode } from './code.ts';
import { CodeExpiredError, CodeInvalidError, SignupError, SignupRateLimitError } from './errors.ts';
import { signupMessage } from './mail-templates.ts';
import { profileDetails, signupEmail } from './policy.ts';

export type SignupContext = { uid: string; clientId: string; requestId: string; ip: string | null };

type SignupDeps = { db: Db; mailer: Mailer; codeKey: string; clock: () => Date; hashLimiter: HashLimiter };

const transaction = async <T>(db: Db, run: (client: PoolClient) => Promise<T>): Promise<T> => {
  const client = await db.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
};

const hashMetadata = (ctx: SignupContext, email: string) => ({
  emailHash: auditEmailHash(email),
  clientId: ctx.clientId,
});

const openApplication = async (db: Queryable, clientId: string, lock = false) => {
  const app = await findApplicationSignupInfo(db, clientId, lock);
  if (!app?.selfSignup) throw new SignupError('SIGNUP_CLOSED');
  return app;
};

type VerifyResult =
  | { next: 'profile' }
  | {
      next: 'continue'; userId: string;
      account: { access: 'granted' | 'denied'; addedApp: string | null; otherApps: string[] };
    };

const requireVerified = (challenge: Challenge | undefined, now: Date): Challenge => {
  if (!challenge?.verified_at || now.getTime() - challenge.verified_at.getTime() > PROFILE_S * 1000) {
    throw new CodeExpiredError();
  }
  return challenge;
};

export const createSignupService = ({ db, mailer, codeKey, clock, hashLimiter }: SignupDeps) => {
  const key = Buffer.from(codeKey, 'base64url');
  const findForInteraction = async (ctx: SignupContext) => {
    const app = await openApplication(db, ctx.clientId);
    const challenge = await findLiveChallenge(db, { ...ctx, applicationId: app.applicationId });
    return { app, challenge };
  };

  const verificationFailed = (
    client: Queryable, ctx: SignupContext, tenantId: string, email: string | undefined,
    reason: 'mismatch' | 'expired' | 'exhausted' | 'suspended', now: Date, userId: string | null = null,
  ) => recordAuditEvent(client, {
    action: 'auth.signup.code_failed', actorUserId: userId, tenantId, requestId: ctx.requestId, ip: ctx.ip,
    metadata: { clientId: ctx.clientId, emailHash: email === undefined ? null : auditEmailHash(email), reason },
  }, now);

  return {
    requestEmail(rawEmail: string): string {
      const email = signupEmail(rawEmail);
      if (!email) throw new SignupError('VALIDATION_FAILED', [{ field: 'email', code: 'EMAIL_INVALID' }]);
      return email;
    },
    async prepareVerification(ctx: SignupContext, code: string) {
      if (code.length !== 6 || !/^[0-9]{6}$/.test(code)) {
        throw new SignupError('VALIDATION_FAILED', [{ field: 'code', code: 'CODE_INVALID' }]);
      }
      return findForInteraction(ctx);
    },
    async requestCode(ctx: SignupContext, email: string): Promise<{ mailFailed: boolean }> {
      const issued = await transaction(db, async (client) => {
        await lockIssuance(client, ctx.uid);
        const app = await openApplication(client, ctx.clientId, true);

        const challengeKey = { ...ctx, applicationId: app.applicationId };
        const previous = await findLiveChallenge(client, challengeKey, true);
        const now = clock();
        if (previous?.email_normalized === email) {
          const retryAfterS = Math.ceil((previous.created_at.getTime() + RESEND_S * 1000 - now.getTime()) / 1000);
          if (retryAfterS > 0) throw new SignupRateLimitError(retryAfterS);
        }
        const account = await client.query<{ user_id: string }>(
          'SELECT user_id FROM user_emails WHERE email_normalized = $1', [email],
        );
        let code = generateCode();
        if (previous) {
          while (verifyCode(previous.code_hmac, codeHmac(key, ctx.uid, previous.email_normalized, code))) {
            code = generateCode();
          }
          await supersedeChallenge(client, previous.id, now);
        }
        await insertChallenge(client, challengeKey, email, codeHmac(key, ctx.uid, email, code), now);
        return { app, code, userId: account.rows[0]?.user_id, now };
      });

      let mailFailed = false;
      try {
        await mailer.send(signupMessage(email, issued.app.name, issued.code, issued.userId !== undefined));
      } catch {
        mailFailed = true;
      }
      await recordAuditEvent(db, {
        action: 'auth.signup.code_requested',
        actorUserId: issued.userId ?? null,
        tenantId: issued.app.tenantId,
        requestId: ctx.requestId,
        ip: ctx.ip,
        metadata: { ...hashMetadata(ctx, email), accountExists: issued.userId !== undefined },
      }, issued.now);
      return { mailFailed };
    },

    async verify(ctx: SignupContext, candidate: Awaited<ReturnType<typeof findForInteraction>>, code: string): Promise<VerifyResult> {
      const { app, challenge } = candidate;
      const now = clock();
      const attempt = challenge && await reserveAttempt(db, challenge.id, now);
      if (!challenge || !attempt) {
        // Otra reserva pudo agotar el desafío después de que se leyó el candidato.
        const attempts = challenge && await readPendingAttempts(db, challenge.id);
        const exhausted = attempts !== undefined && attempts >= MAX_ATTEMPTS;
        await verificationFailed(db, ctx, app.tenantId, challenge?.email_normalized, exhausted ? 'exhausted' : 'expired', now);
        throw new CodeExpiredError();
      }

      const email = challenge.email_normalized;
      if (!verifyCode(attempt.code_hmac, codeHmac(key, ctx.uid, email, code))) {
        const historical = await listSupersededCodes(db, { ...ctx, applicationId: app.applicationId });
        const superseded = historical.some((old) => verifyCode(old.code_hmac, codeHmac(key, ctx.uid, old.email_normalized, code)));
        const exhausted = attempt.attempts >= MAX_ATTEMPTS;
        const reason = superseded ? 'expired' : exhausted ? 'exhausted' : 'mismatch';
        await verificationFailed(db, ctx, app.tenantId, email, reason, now);
        if (superseded || exhausted) throw new CodeExpiredError();
        throw new CodeInvalidError(MAX_ATTEMPTS - attempt.attempts);
      }

      let outcome;
      try {
        outcome = await transaction(db, async (client) => {
          if (!(await markVerified(client, challenge.id, now))) throw new CodeExpiredError();
          const currentApp = await openApplication(client, ctx.clientId, true);
          if (currentApp.applicationId !== app.applicationId) throw new SignupError('SIGNUP_CLOSED');
          const user = await findSignupUser(client, email);
          if (!user) return { type: 'profile' } as const;

          const addedAccess = user.status === 'active' && await linkApplication(client, user.id, currentApp);
          if (!(await consumeChallenge(client, challenge.id, now))) throw new CodeExpiredError();
          if (user.status === 'suspended') {
            await verificationFailed(client, ctx, currentApp.tenantId, email, 'suspended', now, user.id);
            return { type: 'unavailable' } as const;
          }
          await recordAuditEvent(client, {
            action: 'auth.signup.app_linked', actorUserId: user.id, tenantId: currentApp.tenantId,
            requestId: ctx.requestId, ip: ctx.ip, metadata: { ...hashMetadata(ctx, email), addedAccess },
          }, now);
          return { type: 'linked', userId: user.id, addedAccess } as const;
        });
      } catch (error) {
        if (error instanceof CodeExpiredError) await verificationFailed(db, ctx, app.tenantId, email, 'expired', now);
        throw error;
      }

      if (outcome.type === 'profile') return { next: 'profile' };
      if (outcome.type === 'unavailable') throw new SignupError('ACCOUNT_UNAVAILABLE');
      const access = await authorizeClient(db, outcome.userId, ctx.clientId);
      return {
        next: 'continue', userId: outcome.userId,
        account: access
          ? { access: 'granted', addedApp: outcome.addedAccess ? access.applicationName : null,
              otherApps: await listOtherApps(db, outcome.userId, access.applicationId) }
          : { access: 'denied', addedApp: null, otherApps: [] },
      };
    },

    async complete(ctx: SignupContext, name: string, password: string): Promise<string> {
      const { app, challenge: candidate } = await findForInteraction(ctx);
      const challenge = requireVerified(candidate, clock());
      const email = challenge.email_normalized;
      const details = profileDetails(name, password, email);
      if (details.length) throw new SignupError('VALIDATION_FAILED', details);
      const passwordHash = await hashLimiter.run(() => hashPassword(password));
      try {
        return await transaction(db, async (client) => {
          const challengeKey = { ...ctx, applicationId: app.applicationId };
          const live = await findLiveChallenge(client, challengeKey, true);
          const now = clock();
          if (requireVerified(live, now).id !== challenge.id) throw new CodeExpiredError();
          const currentApp = await openApplication(client, ctx.clientId, true);
          if (currentApp.applicationId !== app.applicationId) throw new SignupError('SIGNUP_CLOSED');
          const userId = await createSignupUser(client, { name: name.trim(), email, passwordHash }, now);
          if (!(await linkApplication(client, userId, currentApp))) throw new Error('signup access was not created');
          if (!(await consumeChallenge(client, challenge.id, now))) throw new CodeExpiredError();
          await recordAuditEvent(client, {
            action: 'auth.signup.account_created', actorUserId: userId, tenantId: currentApp.tenantId,
            requestId: ctx.requestId, ip: ctx.ip, metadata: hashMetadata(ctx, email),
          }, now);
          return userId;
        });
      } catch (error) {
        const pg = error as { code?: string; constraint?: string };
        if (pg?.code === '23505' && pg.constraint === 'user_emails_email_normalized_key') {
          throw new SignupError('ACCOUNT_EXISTS');
        }
        throw error;
      }
    },
  };
};

export type SignupService = ReturnType<typeof createSignupService>;
