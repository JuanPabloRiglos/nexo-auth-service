import type pg from 'pg';
import { errors } from 'oidc-provider';

export interface AdapterHooks {
  // Se invoca despues de leer la fila en find(); permite la barrera determinista de Q6.
  afterFind?: (kind: string, id: string, found: boolean) => Promise<void> | void;
}

// Adapter minimo JSONB (decision D2). Tabla unica `oidc_payloads`.
// Garantias que la libreria NO da y que este adapter agrega:
//  - consume() atomico (UPDATE ... WHERE consumed_at IS NULL RETURNING): la libreria ignora
//    el retorno de consume(), asi que si perdemos la carrera hay que tirar un error OAuth.
//  - perder esa carrera revoca la familia (grant + tokens), AC8.
export function createAdapterFactory(pool: pg.Pool, hooks: AdapterHooks) {
  return class PgAdapter {
    kind: string;
    constructor(kind: string) {
      this.kind = kind;
    }

    async upsert(id: string, payload: any, expiresIn: number) {
      const expiresAt = new Date(Date.now() + expiresIn * 1000);
      await pool.query(
        `INSERT INTO oidc_payloads (kind, id, payload, grant_id, uid, user_code, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (kind, id) DO UPDATE SET
           payload = EXCLUDED.payload, grant_id = EXCLUDED.grant_id, uid = EXCLUDED.uid,
           user_code = EXCLUDED.user_code, expires_at = EXCLUDED.expires_at`,
        [this.kind, id, payload, payload.grantId ?? null, payload.uid ?? null, payload.userCode ?? null, expiresAt],
      );
    }

    private toPayload(row: any) {
      if (!row) return undefined;
      return row.consumed_at
        ? { ...row.payload, consumed: Math.floor(new Date(row.consumed_at).getTime() / 1000) }
        : row.payload;
    }

    // La expiracion la juzga la libreria con el `exp` del payload (reloj falseable en tests);
    // expires_at solo sirve para limpieza.
    async find(id: string) {
      const { rows } = await pool.query(
        'SELECT payload, consumed_at FROM oidc_payloads WHERE kind=$1 AND id=$2',
        [this.kind, id],
      );
      await hooks.afterFind?.(this.kind, id, rows.length > 0);
      return this.toPayload(rows[0]);
    }

    async findByUid(uid: string) {
      const { rows } = await pool.query(
        'SELECT payload, consumed_at FROM oidc_payloads WHERE kind=$1 AND uid=$2',
        [this.kind, uid],
      );
      return this.toPayload(rows[0]);
    }

    async findByUserCode(userCode: string) {
      const { rows } = await pool.query(
        'SELECT payload, consumed_at FROM oidc_payloads WHERE kind=$1 AND user_code=$2',
        [this.kind, userCode],
      );
      return this.toPayload(rows[0]);
    }

    async destroy(id: string) {
      await pool.query('DELETE FROM oidc_payloads WHERE kind=$1 AND id=$2', [this.kind, id]);
    }

    async revokeByGrantId(grantId: string) {
      await pool.query('DELETE FROM oidc_payloads WHERE kind=$1 AND grant_id=$2', [this.kind, grantId]);
    }

    async consume(id: string) {
      const res = await pool.query(
        'UPDATE oidc_payloads SET consumed_at=$3 WHERE kind=$1 AND id=$2 AND consumed_at IS NULL RETURNING grant_id',
        [this.kind, id, new Date()],
      );
      if (res.rowCount === 1) return;
      // Perdimos la carrera (o ya estaba consumido): revocar la familia y fallar con un error OAuth.
      const { rows } = await pool.query('SELECT grant_id FROM oidc_payloads WHERE kind=$1 AND id=$2', [this.kind, id]);
      const grantId = rows[0]?.grant_id;
      if (grantId) {
        await pool.query('DELETE FROM oidc_payloads WHERE grant_id=$1', [grantId]);
        await pool.query("DELETE FROM oidc_payloads WHERE kind='Grant' AND id=$1", [grantId]);
      }
      throw new errors.InvalidGrant(`${this.kind} already consumed (concurrent use)`);
    }
  };
}
