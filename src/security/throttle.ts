import type { Queryable } from '../access/authorize-client.ts';

// GCRA (generic cell rate algorithm) sobre PostgreSQL, D1 de AUT-8. Una fila por clave guarda
// el "theoretical arrival time" (`tat`); con límite L y ventana W cada intento suma T = W / L.
// Un intento pasa si, tras sumar, el `tat` queda a lo sumo W en el futuro. El `tat` leído se
// acota a `now + W`: uno inflado por un bug, un reloj adelantado o una config vieja no deja una
// clave frenada para siempre.

// En ambos casos `tat` es el valor a persistir: tras un pase, el tat avanzado; tras un rechazo, el
// tat acotado a `now + W` (el rechazo no avanza el contador, pero un tat inflado SÍ se recorta:
// recortar solo al leer no alcanza, porque `now + W` se corre con `now` y la clave seguiría
// rechazando hasta que `now` alcance al tat inflado).
export type GcraResult = { allowed: true; tat: number } | { allowed: false; retryAfterS: number; tat: number };

// Versión pura (ms) de lo que hace el UPSERT de `consume`; la fuente de verdad en producción es
// el SQL y los tests de base verifican que ambos coinciden.
export const gcra = (tatMs: number | undefined, nowMs: number, limit: number, windowMs: number): GcraResult => {
  const step = windowMs / limit;
  const capped = Math.min(tatMs ?? nowMs, nowMs + windowMs);
  const base = Math.max(capped, nowMs);
  const next = base + step;
  if (next - nowMs <= windowMs) return { allowed: true, tat: next };
  // Rechazado: espera hasta que `next - now` vuelva a caber en W. Entre 1 y T, en segundos enteros.
  const retryAfterS = Math.ceil((next - windowMs - nowMs) / 1000);
  return { allowed: false, retryAfterS: Math.max(1, retryAfterS), tat: capped };
};

export type ThrottleScope =
  | 'login_email'
  | 'login_ip'
  | 'signup_email'
  | 'signup_ip'
  | 'signup_verify_ip'
  | 'signup_verify_email'
  // AUT-22 D2: frenos de la Consola.
  | 'account_write'
  | 'app_create'
  // AUT-29 D1: recuperación de contraseña (pedido por IP y por email, y check/complete por IP).
  | 'recovery_ip'
  | 'recovery_email'
  | 'recovery_verify_ip';
export type ThrottleDecision = { allowed: true } | { allowed: false; retryAfterS: number };

const INTERVAL = (param: string): string => `make_interval(secs => ${param}::double precision)`;

// Decisión y escritura en UN statement: el UPSERT condicional serializa por fila sin locks
// explícitos, así que vale con varios procesos. Sin fila devuelta = rechazado (la fila existe y
// el WHERE del DO UPDATE no se cumplió, por lo que no se escribe nada).
const CONSUME_SQL = `
  INSERT INTO login_throttle AS t (scope, key_hash, tat)
  VALUES ($1, $2, $3::timestamptz + ${INTERVAL('$5')})
  ON CONFLICT (scope, key_hash) DO UPDATE
     SET tat = greatest(least(t.tat, $3::timestamptz + ${INTERVAL('$4')}), $3::timestamptz) + ${INTERVAL('$5')}
   WHERE greatest(least(t.tat, $3::timestamptz + ${INTERVAL('$4')}), $3::timestamptz) + ${INTERVAL('$5')} - $3::timestamptz
         <= ${INTERVAL('$4')}
  RETURNING tat`;

// `now` lo pone la app (convención de AUT-6: testeable con fake timers).
export const consume = async (
  db: Queryable,
  scope: ThrottleScope,
  keyHash: Buffer,
  limit: number,
  windowS: number,
  now: Date = new Date(),
): Promise<ThrottleDecision> => {
  const stepS = windowS / limit;
  const { rows } = await db.query(CONSUME_SQL, [scope, keyHash, now.toISOString(), windowS, stepS]);
  if (rows.length > 0) return { allowed: true };
  const current = await db.query<{ tat: Date }>('SELECT tat FROM login_throttle WHERE scope = $1 AND key_hash = $2', [
    scope,
    keyHash,
  ]);
  const tat = current.rows[0]?.tat.getTime();
  // Sin fila (la borró la limpieza entre los dos statements): espera mínima de un paso.
  if (tat === undefined) return { allowed: false, retryAfterS: Math.max(1, Math.ceil(stepS)) };
  const result = gcra(tat, now.getTime(), limit, windowS * 1000);
  // Un tat inflado (bug, reloj adelantado, config vieja) se recorta a `now + W`: el WHERE solo
  // deja bajar valores mayores, así que no pisa a un intento concurrente legítimo.
  if (tat > now.getTime() + windowS * 1000) {
    await db.query(
      `UPDATE login_throttle SET tat = $3::timestamptz + ${INTERVAL('$4')} WHERE scope = $1 AND key_hash = $2 AND tat > $3::timestamptz + ${INTERVAL('$4')}`,
      [scope, keyHash, now.toISOString(), windowS],
    );
  }
  // Si entre los dos statements la fila cambió y ahora pasaría, este intento igual fue rechazado:
  // se le pide reintentar en 1 s (nunca se lo deja pasar sin haber escrito).
  return { allowed: false, retryAfterS: result.allowed ? 1 : result.retryAfterS };
};
