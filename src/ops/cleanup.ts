import type { Queryable } from '../access/authorize-client.ts';
import { describeDbError } from '../shared/db.ts';

// AUT-32 D3/D4: borra filas vencidas por tabla y en lotes, para que las tablas efímeras no crezcan sin techo y la
// auditoría no guarde datos personales para siempre. `now` lo pone el llamador (testeable); los cortes usan un día de
// gracia (más que el skew y que cualquier TTL vigente): un tombstone de refresh consumido nunca se borra antes de su
// `expires_at + 1 día`, así el reuse sigue detectándose mientras su familia podría presentarse.
export const CLEANUP_TABLES = [
  'oidc_payloads',
  'signup_challenges',
  'password_recovery_tokens',
  'login_throttle',
  'sso_sessions',
  'audit_events',
] as const;
export type CleanupTable = (typeof CLEANUP_TABLES)[number];

export type CleanupLimits = {
  auditRetentionDays: number;
  // Solo tests: tamaño del lote (1000) y tope de duración de la corrida (30 s).
  batchSize?: number;
  maxDurationMs?: number;
  // D5: el scheduler lo aborta en `stop()`; se mira antes de cada tabla y de cada lote (termina el lote en curso).
  signal?: AbortSignal;
};

export type CleanupResult = {
  counts: Record<CleanupTable, number>;
  errors: { table: CleanupTable; error: ReturnType<typeof describeDbError> }[];
  durationMs: number;
};

const GRACE = "interval '1 day'";

// `$1` es `now`. `audit_events` no está: se purga con la función de abajo (`$2` = días de retención).
const WHERE: Record<Exclude<CleanupTable, 'audit_events'>, string> = {
  oidc_payloads: `expires_at < $1::timestamptz - ${GRACE}`,
  signup_challenges: `expires_at < $1::timestamptz - ${GRACE}`,
  // AUT-29: un token vivo (sin consumir ni invalidar) vence por `expires_at`; con el día de gracia nunca se borra uno vigente.
  password_recovery_tokens: `expires_at < $1::timestamptz - ${GRACE}`,
  login_throttle: 'tat < $1::timestamptz',
  sso_sessions: "coalesce(revoked_at, absolute_expires_at) < $1::timestamptz - interval '30 days'",
};

// B2: la app no tiene DELETE sobre `audit_events`; la función del dueño (migración 1796320143294) borra solo lo vencido y
// aplica además un piso de 7 días con el reloj de la base.
const AUDIT_PURGE_SQL = "SELECT purge_audit_events($1::timestamptz - make_interval(days => $2::int), $3::int) AS n";

export const runCleanup = async (db: Queryable, now: Date, limits: CleanupLimits): Promise<CleanupResult> => {
  const started = Date.now();
  // Tope de 10000: es el de `purge_audit_events`; un lote mayor haría que el loop corte antes de tiempo.
  const batch = Math.min(limits.batchSize ?? 1000, 10_000);
  const deadline = started + (limits.maxDurationMs ?? 30_000);
  const counts = Object.fromEntries(CLEANUP_TABLES.map((t) => [t, 0])) as Record<CleanupTable, number>;
  const errors: CleanupResult['errors'] = [];

  for (const table of CLEANUP_TABLES) {
    if (limits.signal?.aborted) break;
    const params: unknown[] = table === 'audit_events' ? [now, limits.auditRetentionDays, batch] : [now, batch];
    const limit = table === 'audit_events' ? '$3' : '$2';
    const sql = table === 'audit_events' ? AUDIT_PURGE_SQL : `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE ${WHERE[table as keyof typeof WHERE]} LIMIT ${limit}::int)`;
    try {
      while (Date.now() < deadline && !limits.signal?.aborted) {
        const result = await db.query(sql, params);
        const deleted = table === 'audit_events' ? Number((result.rows[0] as { n: number | string } | undefined)?.n ?? 0) : (result.rowCount ?? 0);
        counts[table] += deleted;
        if (deleted < batch) break;
      }
    } catch (error) {
      errors.push({ table, error: describeDbError(error) });
    }
  }
  return { counts, errors, durationMs: Date.now() - started };
};
