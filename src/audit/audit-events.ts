import type { Queryable } from '../access/authorize-client.ts';

// Auditoría append-only (D8 de AUT-8). La metadata nunca lleva password, email en claro, cookie
// ni interactionId; el llamador arma solo claves de la allowlist de abajo.
export type AuditAction = 'auth.login.succeeded' | 'auth.login.failed';

export type AuditEvent = {
  action: AuditAction;
  actorUserId: string | null;
  tenantId: string | null;
  requestId: string;
  ip: string | null;
  metadata: {
    emailHash: string | null;
    clientId: string;
    reason?: 'unknown_email' | 'bad_password' | 'suspended' | 'no_credential';
    access?: 'granted' | 'denied';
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
