import { createHash, randomBytes } from 'node:crypto';

import { errors } from 'oidc-provider';

import { clientSecret } from '../oauth/client-secret.ts';
import type { Db } from '../shared/db.ts';

export type AdapterHooks = {
  // Corre después de leer la fila en `find()`: barrera determinista del test de concurrencia (Q6).
  afterFind?: (kind: string, id: string, found: boolean) => Promise<void> | void;
  // Corre después de un `consume()` exitoso y antes de volver (AUT-16 D7): la ventana real
  // "consumido antes de t0, hijo guardado después" que necesitan AUT-18 y AUT-20.
  afterConsume?: (kind: string, id: string) => Promise<void> | void;
};

type Payload = Record<string, any>;

// SHA-256 del id que da la librería (T4): un dump de la base no da codes ni cookies de sesión.
export const hashId = (id: string): Buffer => createHash('sha256').update(id, 'utf8').digest();

// Lo que se guarda: sin `jti` (se repone en `find`) y, en `Interaction`, sin `session.cookie`
// (la librería lo llena con el `jti` de la sesión autenticada, models/interaction.js:9-16).
export const toStoredPayload = (kind: string, payload: Payload): Payload => {
  const { jti: _jti, ...rest } = payload;
  if (kind === 'Interaction' && rest.session && typeof rest.session === 'object') {
    const { cookie: _cookie, ...session } = rest.session as Payload;
    rest.session = session;
  }
  return rest;
};

// AUT-18 D2: la cuenta de un payload. Session, Grant, code y tokens la llevan en la raíz; la Interaction, en
// `result.login` (el login ya se resolvió: manda, es la cuenta que va a autorizar, también con cambio de cuenta) o, si no, en
// `session` (había sesión). Sin cuenta (ReplayDetection...): null.
export const accountIdOf = (payload: Payload): string | null =>
  payload.accountId ?? payload.result?.login?.accountId ?? payload.session?.accountId ?? null;

// Adapter de payloads (T4): tabla única `oidc_payloads`. Garantías que la librería NO da:
//  - `consume()` atómico: ignora el retorno, así que perder la carrera tira InvalidGrant (fila ausente: sin revocar);
//  - perder esa carrera revoca la familia (Grant + tokens).
// NO toca `sso_sessions`: su `destroy` de Session corre también en cada rotación de id.
class PayloadAdapter {
  readonly #kind: string;
  readonly #db: Db;
  readonly #hooks: AdapterHooks;

  constructor(kind: string, db: Db, hooks: AdapterHooks) {
    this.#kind = kind;
    this.#db = db;
    this.#hooks = hooks;
  }

  async upsert(id: string, payload: Payload, expiresIn: number): Promise<void> {
    const expiresAt = new Date(Date.now() + expiresIn * 1000);
    await this.#db.query(
      `INSERT INTO oidc_payloads (kind, id_hash, payload, grant_id, uid, expires_at, account_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (kind, id_hash) DO UPDATE SET
         payload = EXCLUDED.payload, grant_id = EXCLUDED.grant_id, uid = EXCLUDED.uid,
         expires_at = EXCLUDED.expires_at, account_id = EXCLUDED.account_id`,
      [
        this.#kind,
        hashId(id),
        toStoredPayload(this.#kind, payload),
        payload.grantId ?? null,
        payload.uid ?? null,
        expiresAt,
        accountIdOf(payload),
      ],
    );
  }

  #toPayload(row: { payload: Payload; consumed_at: Date | null } | undefined, id?: string): Payload | undefined {
    if (!row) return undefined;
    const base = id === undefined ? row.payload : { ...row.payload, jti: id };
    return row.consumed_at
      ? { ...base, consumed: Math.floor(new Date(row.consumed_at).getTime() / 1000) }
      : base;
  }

  // La expiración la juzga la librería con el `exp` del payload; `expires_at` solo sirve para limpieza.
  async find(id: string): Promise<Payload | undefined> {
    const { rows } = await this.#db.query<{ payload: Payload; consumed_at: Date | null }>(
      'SELECT payload, consumed_at FROM oidc_payloads WHERE kind = $1 AND id_hash = $2',
      [this.#kind, hashId(id)],
    );
    await this.#hooks.afterFind?.(this.#kind, id, rows.length > 0);
    return this.#toPayload(rows[0], id);
  }

  // Solo la usa la librería para comparar cuenta/grant de la Session: el id no se conoce.
  async findByUid(uid: string): Promise<Payload | undefined> {
    const { rows } = await this.#db.query<{ payload: Payload; consumed_at: Date | null }>(
      'SELECT payload, consumed_at FROM oidc_payloads WHERE kind = $1 AND uid = $2',
      [this.#kind, uid],
    );
    return this.#toPayload(rows[0]);
  }

  async findByUserCode(): Promise<undefined> {
    return undefined;
  }

  async destroy(id: string): Promise<void> {
    await this.#db.query('DELETE FROM oidc_payloads WHERE kind = $1 AND id_hash = $2', [this.#kind, hashId(id)]);
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    await this.#db.query('DELETE FROM oidc_payloads WHERE kind = $1 AND grant_id = $2', [this.#kind, grantId]);
  }

  async consume(id: string): Promise<void> {
    const hash = hashId(id);
    const res = await this.#db.query(
      'UPDATE oidc_payloads SET consumed_at = $3 WHERE kind = $1 AND id_hash = $2 AND consumed_at IS NULL',
      [this.#kind, hash, new Date()],
    );
    if (res.rowCount === 1) {
      await this.#hooks.afterConsume?.(this.#kind, id);
      return;
    }
    const { rows } = await this.#db.query<{ consumed_at: Date | null; grant_id: string | null }>(
      'SELECT consumed_at, grant_id FROM oidc_payloads WHERE kind = $1 AND id_hash = $2',
      [this.#kind, hash],
    );
    const row = rows[0];
    // Sin fila: la borró un logout o una suspensión (AUT-16 D6). No es un robo: no se revoca ni se audita.
    if (!row || !row.consumed_at) throw new errors.InvalidGrant(`${this.#kind} not found`);
    // Con `consumed_at` (reuse o carrera perdida): se revoca la familia y se falla con error OAuth.
    if (row.grant_id) {
      await this.#db.query('DELETE FROM oidc_payloads WHERE grant_id = $1', [row.grant_id]);
      await this.#db.query("DELETE FROM oidc_payloads WHERE kind = 'Grant' AND id_hash = $1", [hashId(row.grant_id)]);
    }
    throw new errors.InvalidGrant(`${this.#kind} already consumed`);
  }
}

// T2: los clients salen de la base (D1 de AUT-5), no de config. Un client, su Application o su
// Tenant que no estén `active` no existen para la librería. `client_secret` es un placeholder
// aleatorio por proceso: la comparación real la hace el override de `compareClientSecret`.
class ClientStore {
  readonly #db: Db;
  readonly #placeholder: string;

  constructor(db: Db, placeholder: string) {
    this.#db = db;
    this.#placeholder = placeholder;
  }

  async find(clientId: string): Promise<Payload | undefined> {
    const { rows } = await this.#db.query<{
      client_id: string;
      name: string;
      redirect_uris: string[] | null;
      post_logout_redirect_uris: string[];
    }>(
      `SELECT c.client_id, a.name,
              ARRAY(SELECT p.post_logout_redirect_uri FROM oauth_post_logout_redirect_uris p
                     WHERE p.oauth_client_id = c.id ORDER BY p.post_logout_redirect_uri) AS post_logout_redirect_uris,
              array_agg(r.redirect_uri ORDER BY r.redirect_uri) FILTER (WHERE r.redirect_uri IS NOT NULL) AS redirect_uris
         FROM oauth_clients c
         JOIN applications a ON a.id = c.application_id
         JOIN tenants t ON t.id = a.tenant_id
         LEFT JOIN oauth_redirect_uris r ON r.oauth_client_id = c.id
        WHERE c.client_id = $1 AND c.client_type = 'confidential'
          AND c.status = 'active' AND a.status IN ('active', 'paused') AND t.status = 'active'
        GROUP BY c.id, a.id`,
      [clientId],
    );
    const row = rows[0];
    if (!row || !row.redirect_uris || row.redirect_uris.length === 0) return undefined;
    return {
      client_id: row.client_id,
      client_name: row.name,
      client_secret: this.#placeholder,
      redirect_uris: row.redirect_uris,
      post_logout_redirect_uris: row.post_logout_redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
      id_token_signed_response_alg: 'ES256',
    };
  }

  async upsert(): Promise<never> {
    throw new Error('Client is read-only: it is managed through oauth_clients');
  }

  async destroy(): Promise<never> {
    throw new Error('Client is read-only: it is managed through oauth_clients');
  }
}

export type AdapterOptions = { db: Db; hooks?: AdapterHooks; clientSecretPlaceholder?: string };

// Factory (no constructable): la librería la llama como `Adapter(kind)`.
export const createAdapterFactory = (options: AdapterOptions) => {
  const placeholder = options.clientSecretPlaceholder ?? randomBytes(32).toString('base64url');
  const hooks = options.hooks ?? {};
  const clientStore = new ClientStore(options.db, placeholder);
  return (kind: string): unknown => (kind === 'Client' ? clientStore : new PayloadAdapter(kind, options.db, hooks));
};

// Override de `Client.prototype.compareClientSecret` (T2): consulta `secret_hash` en la base EN
// CADA llamada (la librería cachea instancias de Client; una rotación no puede depender de esa
// caché) y compara con `clientSecret.compare`. Falla cerrado ante cualquier dato ausente.
export const compareClientSecretFromDb =
  (db: Db) =>
  async function compareClientSecret(this: { clientId: string }, actual: unknown): Promise<boolean> {
    if (typeof actual !== 'string') return false;
    const { rows } = await db.query<{ secret_hash: Buffer | null }>(
      "SELECT secret_hash FROM oauth_clients WHERE client_id = $1 AND status = 'active'",
      [this.clientId],
    );
    const hash = rows[0]?.secret_hash;
    return hash ? clientSecret.compare(actual, hash) : false;
  };
