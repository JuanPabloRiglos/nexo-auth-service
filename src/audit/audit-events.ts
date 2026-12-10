import type { Queryable } from '../access/authorize-client.ts';

// Auditoría append-only (D8 de AUT-8). La metadata nunca lleva password, email en claro, cookie
// ni interactionId; el llamador arma solo claves de la allowlist de abajo.
export type AuditAction =
  | 'auth.login.succeeded'
  | 'auth.login.failed'
  | 'auth.signup.code_requested'
  | 'auth.signup.code_failed'
  | 'auth.signup.account_created'
  | 'auth.signup.app_linked'
  | 'auth.refresh.reuse_detected'
  | 'auth.logout'
  | 'auth.user.suspended'
  | 'auth.user.reactivated'
  | 'auth.access.self_granted'
  // AUT-22 D2: acciones de la Consola (AUT-23 a AUT-28).
  | 'app.created'
  | 'app.updated'
  | 'app.secret_rotated'
  | 'app.paused'
  | 'app.resumed'
  | 'app.deleted'
  | 'app.suspended'
  | 'app.unsuspended'
  | 'app.owner_assigned'
  | 'app.person.blocked'
  | 'app.person.reactivated'
  // AUT-29 D1: recuperación de contraseña; `ops.restore.revoked` y `auth.credential.locked` los usa AUT-31.
  | 'auth.recovery.requested'
  | 'auth.recovery.completed'
  | 'auth.recovery.failed'
  | 'ops.restore.revoked'
  | 'auth.credential.locked';

export type AuditEvent = {
  action: AuditAction;
  actorUserId: string | null;
  tenantId: string | null;
  requestId: string;
  ip: string | null;
  metadata: {
    emailHash?: string | null;
    // AUT-18 D5: opcional (la suspensión por CLI no tiene client).
    clientId?: string | null;
    targetUserId?: string;
    // AUT-27: dueño anterior en `app.owner_assigned` (null si no había).
    previousOwnerUserId?: string | null;
    // AUT-22 D2: nombres de los campos cambiados (nunca los valores).
    fields?: string[];
    reason?:
      | 'unknown_email'
      | 'bad_password'
      | 'suspended'
      | 'no_credential'
      | 'mismatch'
      | 'expired'
      | 'exhausted'
      | 'rp_logout'
      | 'switch_account'
      | 'account_logout'
      // AUT-29 D5: motivos de la recuperación (`unknown_email`, `suspended`, `no_credential` y `expired` ya existen).
      | 'sent'
      | 'throttled'
      | 'consumed'
      | 'invalidated';
    access?: 'granted' | 'denied';
    addedAccess?: boolean;
    accountExists?: boolean;
    // AUT-21 D4: camino por el que una app abierta sumó el acceso (AUT-18 suma 'cli').
    via?: 'password' | 'sso' | 'cli' | 'console';
  };
};

// `occurred_at` lo pone la app (convención de AUT-6). Un error de la base se propaga: sin
// auditoría no hay login.
export const recordAuditEvent = async (db: Queryable, event: AuditEvent, now: Date = new Date()): Promise<void> => {
  await db.query(
    `INSERT INTO audit_events (occurred_at, action, actor_user_id, tenant_id, request_id, ip, metadata)
     VALUES ($1::timestamptz, $2, $3, $4, $5, $6::inet, $7::jsonb)`,
    [
      now.toISOString(),
      event.action,
      event.actorUserId,
      event.tenantId,
      event.requestId,
      event.ip,
      JSON.stringify(event.metadata),
    ],
  );
};
