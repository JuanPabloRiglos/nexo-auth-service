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
    // AUT-31 D4: conteos de la revocación post-restore (enteros, nunca datos).
    restore?: { payloads: number; sessions: number; users: number; challenges: number; recoveryTokens: number };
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

// AUT-31 D6: espejo de la auditoría en el log del proceso. Si el host guarda los logs fuera de la base, son el registro
// externo para reconciliar lo ocurrido después de un snapshot. Solo IDs: nada de `ip`, `emailHash` ni el resto de la
// metadata. La línea sale ANTES del COMMIT: puede incluir eventos de una transacción que después se revierte.
export type AuditMirrorLogger = { info(fields: Record<string, unknown>, message: string): void };

let mirror: AuditMirrorLogger | undefined;

// Una vez por proceso: `buildApp` y cada CLI. `undefined` lo apaga.
export const configureAuditMirror = (logger: AuditMirrorLogger | undefined): void => {
  mirror = logger;
};

const mirrorFields = (event: AuditEvent): Record<string, unknown> => ({
  scope: 'audit',
  action: event.action,
  actorUserId: event.actorUserId,
  tenantId: event.tenantId,
  requestId: event.requestId,
  ...(event.metadata.targetUserId === undefined ? {} : { targetUserId: event.metadata.targetUserId }),
  ...(event.metadata.clientId == null ? {} : { clientId: event.metadata.clientId }),
});

// Para los CLIs: una línea JSON por evento (misma forma que pino: level 30, msg, time).
export const jsonLineAuditLogger = (write: (line: string) => unknown): AuditMirrorLogger => ({
  info: (fields, message) => void write(`${JSON.stringify({ level: 30, time: Date.now(), ...fields, msg: message })}
`),
});

// `occurred_at` lo pone la app (convención de AUT-6). Un error de la base se propaga: sin
// auditoría no hay login.
export const recordAuditEvent = async (db: Queryable, event: AuditEvent, now: Date = new Date()): Promise<void> => {
  mirror?.info(mirrorFields(event), 'audit');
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
