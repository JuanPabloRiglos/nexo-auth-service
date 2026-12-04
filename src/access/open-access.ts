import { recordAuditEvent } from '../audit/audit-events.ts';
import { transaction, type Db } from '../shared/db.ts';
import { findApplicationSignupInfo } from './authorize-client.ts';
import { linkApplication } from './link-application.ts';

export type OpenAccessAudit = { requestId: string; ip: string | null; via: 'password' | 'sso' };

// AUTH-010 d4/d9 (AUT-21): en una app abierta (`self_signup` efectivo: app, tenant y client `active`) toda cuenta
// Nexo activa entra sin aprobación: se suman Membership y ApplicationAccess si faltan, en una transacción.
// No decide el acceso: devuelve `void` y el llamador SIEMPRE vuelve a llamar a `authorizeClient`. `linkApplication`
// usa ON CONFLICT DO NOTHING: una Membership o un acceso suspendidos no se reactivan. Un error de la base
// propaga (falla cerrado: sin auditoría no hay alta).
export const ensureOpenAccess = async (
  db: Db, userId: string, clientId: string, audit: OpenAccessAudit,
): Promise<void> => {
  await transaction(db, async (client) => {
    const app = await findApplicationSignupInfo(client, clientId, true);
    if (!app?.selfSignup) return;
    const { rows } = await client.query<{ status: string }>(
      'SELECT status FROM users WHERE id = $1 FOR SHARE', [userId],
    );
    if (rows[0]?.status !== 'active') return;
    if (!(await linkApplication(client, userId, app))) return;
    await recordAuditEvent(client, {
      action: 'auth.access.self_granted',
      actorUserId: userId,
      tenantId: app.tenantId,
      requestId: audit.requestId,
      ip: audit.ip,
      metadata: { emailHash: null, clientId, via: audit.via },
    });
  });
};
