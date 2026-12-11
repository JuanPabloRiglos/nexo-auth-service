// AUT-31 D8: DRILL de backup y restore. Fuera de `pnpm test` (project `drill`); lo corre `pnpm test:drill` y `pnpm verify`.
// Sobre el Postgres de `pnpm db:up` (su usuario es superusuario y hace de admin) y con los DOS roles de AUT-30: la app del
// ensayo corre como `nexo_auth_app`. Demuestra que ningún artefacto previo al backup da acceso tras reabrir sobre la base
// restaurada y que la reconciliación (D7b) se puede reaplicar desde los IDs del log.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { runner } from 'node-pg-migrate';

import { ensureAccountClient } from '../../src/account/account-client.ts';
import { buildApp } from '../../src/app.ts';
import { generateDevKeys, type DevKeys } from '../../src/cli/dev-keys.ts';
import { runSeed } from '../../src/cli/seed-dev.ts';
import { runUserStatus } from '../../src/cli/user-status.ts';
import { loadConfig } from '../../src/shared/config.ts';
import { createPool } from '../../src/shared/db.ts';
import { createFakeMailer, type FakeMailer } from '../../test/helpers/fake-mailer.ts';
import { captureLogs } from '../../test/helpers/logs.ts';
import { MIGRATIONS_DIR } from '../../test/db/ephemeral.ts';
import { testDatabaseUrl, withDatabase } from '../../test/db/helpers.ts';
import {
  authorizeUrl, Browser, CLIENT_ID, pkcePair, createUser, EMAIL, exchangeCode, PASSWORD, postLogin, REDIRECT_URI, runAuthorization,
  tokenRequest, TENANT_ID, type Stack,
} from '../../test/db/oidc-harness.ts';
import { checkToken, completeRecovery, requestLink, requestToken } from '../../test/db/recovery-harness.ts';
import { codeFromMail, startSignup } from '../../test/db/signup-harness.ts';
import { runBackup } from './backup.ts';
import { createDockerPgTools } from './pg.ts';
import { RestoreError, runRestore } from './restore.ts';

const OWNER = 'nexo_auth_owner';
const APP = 'nexo_auth_app';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const ROLES_SQL = readFileSync(fileURLToPath(new URL('../db/roles.sql', import.meta.url)));
const GRANTS_SQL = readFileSync(fileURLToPath(new URL('../db/grants.sql', import.meta.url)));
const hex = (n = 6) => randomBytes(n).toString('hex');

const P2_EMAIL = 'persona2@example.com';
const P2_OLD = `vieja-${hex(8)}-persona-dos`;
const P2_NEW = `nueva-${hex(8)}-persona-dos`;
const P3_EMAIL = 'persona3@example.com';
const P3_PASSWORD = `clave-${hex(8)}-persona-tres`;

const superUrl = testDatabaseUrl();
const superUser = decodeURIComponent(new URL(superUrl).username);
const superPassword = decodeURIComponent(new URL(superUrl).password);
const pgHost = new URL(superUrl).hostname;
const pgPort = Number(new URL(superUrl).port || '5432');
const passwords = { owner: hex(12), app: hex(12) };
const asRole = (role: string, password: string, database: string): string => {
  const url = new URL(withDatabase(superUrl, database));
  url.username = role;
  url.password = password;
  return url.toString();
};

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

const containerId = (): string => {
  const out = spawnSync('docker', ['ps', '-q', '--filter', `publish=${pgPort}`], { encoding: 'utf8' });
  const id = out.stdout.trim().split('\n')[0];
  if (out.status !== 0 || !id) throw new Error(`no hay un contenedor de Postgres publicado en el puerto ${pgPort} (pnpm db:up)`);
  return id;
};

type Running = { app: ReturnType<typeof buildApp>; stack: Stack; logs: ReturnType<typeof captureLogs>; mailer: FakeMailer; env: Record<string, string>; pool: pg.Pool };

describe('AUT-31 drill: backup, restore y reapertura', () => {
  const created: string[] = [];
  const tmpRoot = mkdtempSync(join(tmpdir(), 'nexo-drill-'));
  const backupDir = join(tmpRoot, 'backups');
  const tmpDir = join(tmpRoot, 'tmp');
  const encryptionKey = randomBytes(32).toString('base64url');
  const keysBefore: DevKeys = generateDevKeys();
  const keysAfter: DevKeys = generateDevKeys();
  const sourceDb = `nexo_auth_drill_${hex(4)}`;
  const restoredDb = `nexo_auth_restore_drill_${hex(4)}`;
  const timings: Record<string, number> = {};
  const running: Running[] = [];
  const ctx: Record<string, any> = {};
  let container = '';
  let port = 0;

  const admin = async <T>(run: (c: pg.Client) => Promise<T>): Promise<T> => {
    const client = new pg.Client({ connectionString: withDatabase(superUrl, 'postgres') });
    await client.connect();
    try { return await run(client); } finally { await client.end(); }
  };
  const tools = () => createDockerPgTools({ container });
  const backupEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
    BACKUP_DIR: backupDir, BACKUP_TMP_DIR: tmpDir, BACKUP_ENCRYPTION_KEY: encryptionKey, BACKUP_PG_CONTAINER: container,
    BACKUP_PG_DATABASE: sourceDb, BACKUP_PG_USER: OWNER, BACKUP_PGPASSWORD: passwords.owner, BACKUP_PG_HOST: pgHost,
    BACKUP_PG_PORT: String(pgPort), RESTORE_ADMIN_USER: superUser, RESTORE_ADMIN_PGPASSWORD: superPassword,
    RESTORE_OWNER_PGPASSWORD: passwords.owner, RESTORE_APP_PGPASSWORD: passwords.app, RESTORE_DB_NAME: restoredDb, ...extra,
  });

  const appEnv = (database: string, keys: { jwks: string; cookieKeys: string }): Record<string, string> => ({
    NODE_ENV: 'test', DATABASE_URL: asRole(APP, passwords.app, database), HOST: '127.0.0.1', PORT: String(port), LOG_LEVEL: 'info',
    DB_STATEMENT_TIMEOUT_MS: '10000', OIDC_ISSUER: `http://127.0.0.1:${port}/oidc`, OIDC_JWKS: keys.jwks,
    OIDC_COOKIE_KEYS: keys.cookieKeys, OIDC_LOGOUT_UI: 'library', MAIL_SMTP_URL: 'smtp://127.0.0.1:1025',
    MAIL_FROM: 'Nexo <no-reply@nexo.localhost>', SIGNUP_CODE_KEY: keysBefore.signupCodeKey, PII_HASH_KEY: keysBefore.piiHashKey,
    CLEANUP_INTERVAL_S: '0', RECOVERY_EMAIL_LIMIT: '50', RECOVERY_IP_LIMIT: '50', LOGIN_EMAIL_LIMIT: '50', LOGIN_IP_LIMIT: '100',
  });

  const start = async (database: string, keys: { jwks: string; cookieKeys: string }, clientSecret: string): Promise<Running> => {
    const env = appEnv(database, keys);
    const loaded = loadConfig(env);
    if (!loaded.ok) throw new Error(`config inválida: ${JSON.stringify(loaded.errors)}`);
    const logs = captureLogs();
    const mailer = createFakeMailer();
    const app = buildApp(loaded.config, { logStream: logs.stream, mailer });
    await app.listen({ host: '127.0.0.1', port });
    // El puerto se reutiliza (mismo issuer): fetch puede tener sockets keep-alive muertos de la app anterior; se descartan acá.
    for (let i = 0; i < 8; i++) await fetch(`http://127.0.0.1:${port}/livez`, { headers: { connection: 'close' } }).catch(() => undefined);
    const pool = new pg.Pool({ connectionString: env.DATABASE_URL!, max: 4 });
    const stack = {
      app, db: pool, baseUrl: `http://127.0.0.1:${port}`, issuer: env.OIDC_ISSUER, port, clientSecret, logs, mailer, env,
    } as unknown as Stack;
    const r = { app, stack, logs, mailer, env, pool };
    running.push(r);
    return r;
  };
  const stop = async (r: Running): Promise<void> => {
    await r.app.drainRecoveryMail();
    await r.app.close();
    await r.pool.end();
  };

  const cli = async (r: Running, argv: string[]) => {
    let out = '';
    let err = '';
    const code = await runUserStatus({
      env: r.env, argv, createPool,
      stdout: { write: (c: string) => void (out += c) }, stderr: { write: (c: string) => void (err += c) },
    });
    return { code, out, err };
  };

  const accountEnter = async (r: Running, browser: Browser) => {
    const first = await browser.follow(`${r.stack.baseUrl}/v1/portal/account/login`);
    const last = new URL(first.hops.at(-1)!);
    const login = await postLogin(r.stack, browser, last.pathname.split('/').pop()!, EMAIL, PASSWORD);
    if (!login.body.data) throw new Error(`login de la consola: ${login.status} ${JSON.stringify(login.body)} ${first.hops.join(" ")}`);
    await browser.follow(`${r.stack.baseUrl}${login.body.data.continuation}`);
  };
  // Sin SSO: /oidc/auth con prompt=login aterriza en /login/<uid>, sin callback ni code (con SSO vivo daría el callback).
  const expectLoginPage = async (stack: Stack, browser: Browser): Promise<void> => {
    const { challenge } = pkcePair();
    const url = authorizeUrl(stack.issuer, { redirectUri: REDIRECT_URI, challenge, resource: null });
    const r = await browser.follow(url);
    expect(r.callback).toBeUndefined();
    expect(new URL(r.hops.at(-1)!).pathname).toMatch(/^\/login\/[\w-]+$/);
  };
  const getAccount = (r: Running, browser: Browser) => browser.request(`${r.stack.baseUrl}/v1/portal/account`);

  afterAll(async () => {
    for (const r of running) await stop(r).catch(() => undefined);
    await admin(async (c) => { for (const name of created) await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); }).catch(() => undefined);
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('AUT-31-AC5: prepara dos roles, la base de origen y artefactos vivos; hace el backup real (AC1)', async () => {
    // Nunca contra una base que no sea local: crea roles y rota contraseñas del cluster.
    if (!LOOPBACK.has(pgHost)) throw new Error('el drill solo corre contra un Postgres local (host loopback)');
    container = containerId();
    port = await freePort();
    const t = createDockerPgTools({ container });
    const rolesRun = await t.run({
      user: superUser, password: superPassword, stdin: Readable.from([ROLES_SQL]),
      command: ['psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', superUser, '-d', 'postgres', '-f', '-'],
      env: { NEXO_AUTH_OWNER_PASSWORD: passwords.owner, NEXO_AUTH_APP_PASSWORD: passwords.app },
    });
    expect(rolesRun.code, rolesRun.stderr).toBe(0);
    await admin((c) => c.query(`CREATE DATABASE "${sourceDb}" OWNER ${OWNER}`));
    created.push(sourceDb, restoredDb);
    const grants = await t.run({
      user: superUser, password: superPassword, stdin: Readable.from([GRANTS_SQL]),
      command: ['psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', superUser, '-d', sourceDb, '-v', `db=${sourceDb}`, '-v', `owner=${OWNER}`, '-v', `app=${APP}`, '-f', '-'],
    });
    expect(grants.code, grants.stderr).toBe(0);
    const owner = new pg.Client({ host: pgHost, port: pgPort, user: OWNER, password: passwords.owner, database: sourceDb });
    await owner.connect();
    await runner({ dbClient: owner, dir: MIGRATIONS_DIR, direction: 'up', migrationsTable: 'pgmigrations', count: Infinity, singleTransaction: true, log: () => undefined });
    await owner.end();

    // Seed como `nexo_auth_app` (solo DML) y app del ensayo.
    const seedEnv = appEnv(sourceDb, keysBefore);
    let stdout = '';
    const seedCode = await runSeed({
      env: { ...seedEnv, SEED_TENANT_ID: TENANT_ID, SEED_TENANT_NAME: 'Empresa de prueba', SEED_APP_SLUG: 'brujula', SEED_APP_NAME: 'Brújula',
        SEED_CLIENT_ID: CLIENT_ID, SEED_CLIENT_REDIRECT_URIS: REDIRECT_URI, SEED_USER_EMAIL: EMAIL, SEED_USER_PASSWORD: PASSWORD },
      argv: [], createPool, stdout: { write: (c: string) => void (stdout += c) }, logger: { info: () => undefined, error: () => undefined },
    });
    expect(seedCode).toBe(0);
    ctx.clientSecret = /SEED_CLIENT_SECRET=(\S+)/.exec(stdout)![1]!;
    const source = await start(sourceDb, keysBefore, ctx.clientSecret);
    await ensureAccountClient(source.pool, { clientId: 'nexo-cuenta', issuerOrigin: new URL(source.env.OIDC_ISSUER!).origin });
    ctx.source = source;
    const stack = source.stack;
    await createUser(stack, { email: P2_EMAIL, password: P2_OLD });
    await createUser(stack, { email: P3_EMAIL, password: P3_PASSWORD });

    // Artefactos: cookie central, code sin canjear, refresh de un canje, sesión de la consola, desafío de registro, link de recuperación.
    ctx.browserA = new Browser();
    const a = await runAuthorization(stack, ctx.browserA);
    expect(a.code).toBeTruthy();
    ctx.codeA = a.code; ctx.verifierA = a.verifier;
    const b = await runAuthorization(stack, new Browser());
    const exchanged = await exchangeCode(stack, b.code!, b.verifier);
    expect(exchanged.status).toBe(200);
    ctx.refresh = exchanged.json.refresh_token as string;
    ctx.browserC = new Browser();
    await accountEnter(source, ctx.browserC);
    expect((await getAccount(source, ctx.browserC)).status).toBe(200);
    const signup = await startSignup(stack);
    expect((await signup.post('', { email: EMAIL })).status).toBe(202);
    ctx.signup = signup;
    ctx.signupCode = codeFromMail(source.mailer, EMAIL);
    ctx.recoveryToken = await requestToken(stack, source.mailer, EMAIL);
    expect((await checkToken(stack, ctx.recoveryToken)).status).toBe(200);

    // Backup real (AC1).
    const t0 = Date.now();
    const result = await runBackup({ env: backupEnv(), tools: tools() });
    timings.backup = Date.now() - t0;
    ctx.backup = result;
    const bytes = readFileSync(result.file);
    expect(bytes.includes(Buffer.from(EMAIL))).toBe(false);
    expect(bytes.includes(Buffer.from(P2_EMAIL))).toBe(false);
    expect(result.manifest).toMatchObject({ format: 'nexo-backup-v1' });
    expect(result.manifest.lastMigration).toBeTruthy();
    expect(existsSync(result.file.replace('.dump.enc', '.json'))).toBe(true);

    // Después del backup: suspender a la persona 3 y completar la recuperación de la persona 2 (D6/D7b).
    ctx.logMark = source.logs.lines().length;
    ctx.counts = (await stack.db.query('SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM audit_events)::int AS audit')).rows[0];
    expect((await cli(source, ['suspend', P3_EMAIL])).code).toBe(0);
    const p2Token = await requestToken(stack, source.mailer, P2_EMAIL);
    expect((await completeRecovery(stack, p2Token, P2_NEW)).status).toBe(204);
    const after = source.logs.lines().slice(ctx.logMark).filter((l) => l.msg === 'audit');
    ctx.suspendedId = after.find((l) => l.action === 'auth.user.suspended')?.targetUserId as string;
    ctx.recoveredId = after.find((l) => l.action === 'auth.recovery.completed')?.targetUserId as string;
    expect(ctx.suspendedId).toBeTruthy();
    expect(ctx.recoveredId).toBeTruthy();
    expect(JSON.stringify(after)).not.toContain('emailHash');
    await stop(source);
  });

  it('AUT-31-AC1/AC2: con otra clave aborta por keyId; con un byte alterado aborta sin crear ninguna base ni dejar temporal', async () => {
    const before = await admin(async (c) => (await c.query("SELECT datname FROM pg_database WHERE datname LIKE 'nexo_auth_restore_%'")).rows.length);
    await expect(
      runRestore({ env: backupEnv({ BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('base64url') }), archive: ctx.backup.file, tools: tools() }),
    ).rejects.toThrow('keyId');
    const copy = join(backupDir, 'copia', 'nexo-auth-20200101T000000Z.dump.enc');
    const { mkdirSync, copyFileSync } = await import('node:fs');
    mkdirSync(join(backupDir, 'copia'), { recursive: true });
    copyFileSync(ctx.backup.file, copy);
    copyFileSync(ctx.backup.file.replace('.dump.enc', '.json'), copy.replace('.dump.enc', '.json'));
    const bytes = readFileSync(copy);
    bytes[Math.floor(bytes.length / 2)] = (bytes[Math.floor(bytes.length / 2)] ?? 0) ^ 0xff;
    writeFileSync(copy, bytes);
    await expect(runRestore({ env: backupEnv(), archive: copy, tools: tools() })).rejects.toThrow('backup alterado o incompleto');
    const afterCount = await admin(async (c) => (await c.query("SELECT datname FROM pg_database WHERE datname LIKE 'nexo_auth_restore_%'")).rows.length);
    expect(afterCount).toBe(before);
    expect(existsSync(tmpDir) ? readdirSync(tmpDir).filter((n) => n.startsWith('nexo-restore-')) : []).toEqual([]);
  });

  it('AUT-31-AC3: el restore rechaza nexo_auth, restaura aislado, deja la base de origen intacta y legible para la app', async () => {
    await expect(runRestore({ env: backupEnv({ RESTORE_DB_NAME: 'nexo_auth' }), archive: ctx.backup.file, tools: tools() })).rejects.toThrow('nexo_auth_restore_');
    const rowCounts = async (db: string) => {
      const c = new pg.Client({ connectionString: asRole(OWNER, passwords.owner, db) });
      await c.connect();
      try {
        const tables = (await c.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")).rows.map((r) => r.tablename as string);
        const out: Record<string, number> = {};
        for (const t of tables) out[t] = Number((await c.query(`SELECT count(*) AS n FROM "${t}"`)).rows[0].n);
        return out;
      } finally { await c.end(); }
    };
    const sourceBefore = await rowCounts(sourceDb);
    const t0 = Date.now();
    const report = await runRestore({ env: backupEnv(), archive: ctx.backup.file, tools: tools() });
    timings.restore = Date.now() - t0;
    ctx.report = report;
    expect(report.status).toBe('ok');
    expect(report.database).toBe(restoredDb);
    expect(report.revocation!.payloads).toBeGreaterThan(0);
    expect(report.steps.map((s) => s.step)).toEqual(['descifrar', 'crear base', 'permisos (grants.sql)', 'pg_restore', 'verificar como app', 'migraciones', 'revocación post-restore']);
    expect(await rowCounts(sourceDb)).toEqual(sourceBefore);
    // Una base de restore que ya existe se rechaza como no apta, sin tocarla.
    const again = await runRestore({ env: backupEnv(), archive: ctx.backup.file, tools: tools() }).catch((e) => e);
    expect(again).toBeInstanceOf(Error);
    expect(again).not.toBeInstanceOf(RestoreError);
    expect(String(again.message)).toContain('ya existe');
    const meta = await admin(async (c) => (await c.query(
      `SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1`, [restoredDb])).rows[0]);
    expect(meta.owner).toBe(OWNER);
    const asApp = new pg.Client({ connectionString: asRole(APP, passwords.app, restoredDb) });
    await asApp.connect();
    expect((await asApp.query('SELECT count(*)::int AS n FROM users')).rows[0].n).toBe(ctx.counts.users);
    // AC6: lo posterior al backup no está en la base restaurada (solo en los logs capturados).
    expect((await asApp.query("SELECT count(*)::int AS n FROM audit_events WHERE action IN ('auth.user.suspended', 'auth.recovery.completed')")).rows[0].n).toBe(0);
    // Hardening B2/B3: tras pg_restore --no-privileges, restore.ts reaplica grants.sql y la app no borra auditoría ni escribe pgmigrations.
    for (const sql of ['DELETE FROM audit_events WHERE false', 'DELETE FROM pgmigrations WHERE false']) {
      await expect(asApp.query(sql)).rejects.toMatchObject({ code: '42501' });
    }
    await asApp.end();
  });

  it('AUT-31-AC5: reabierta como nexo_auth_app, nada previo al backup da acceso; la reconciliación cierra lo posterior', async () => {
    const t0 = Date.now();
    // Claves de cookie ANTERIORES a propósito: así la revocación de la base (D4) es lo único que corta el SSO. JWKS nueva (D5).
    const reopened = await start(restoredDb, { jwks: keysAfter.jwks, cookieKeys: keysBefore.cookieKeys }, ctx.clientSecret);
    const s = reopened.stack;
    // La cookie central vieja lleva /oidc/auth a /login/<uid>: no hay SSO.
    await expectLoginPage(s, ctx.browserA);
    const code = await exchangeCode(s, ctx.codeA, ctx.verifierA);
    expect([code.status, code.json.error]).toEqual([400, 'invalid_grant']);
    const refresh = await tokenRequest(s, { grant_type: 'refresh_token', refresh_token: ctx.refresh });
    expect([refresh.status, refresh.json.error]).toEqual([400, 'invalid_grant']);
    expect((await getAccount(reopened, ctx.browserC)).status).toBe(401);
    const verify = await ctx.signup.post('/verify', { code: ctx.signupCode });
    expect(verify.status === 404 || verify.body.error?.code === 'CODE_EXPIRED').toBe(true);
    const link = await checkToken(s, ctx.recoveryToken);
    expect([link.status, link.body.error.code]).toEqual([400, 'RECOVERY_TOKEN_INVALID']);

    // El problema existe: la persona 3 (suspendida después del backup) entra y la contraseña vieja de la 2 sirve.
    expect((await runAuthorization(s, new Browser(), { email: P3_EMAIL, password: P3_PASSWORD })).code).toBeTruthy();
    expect((await runAuthorization(s, new Browser(), { email: P2_EMAIL, password: P2_OLD })).code).toBeTruthy();

    // Reconciliación D7b a partir de los IDs de los logs capturados.
    expect((await cli(reopened, ['suspend', ctx.suspendedId])).code).toBe(0);
    expect((await cli(reopened, ['lock-password', ctx.recoveredId])).code).toBe(0);
    const p3 = await runAuthorization(s, new Browser(), { email: P3_EMAIL, password: P3_PASSWORD });
    expect(p3.code).toBeUndefined();
    const p2 = await runAuthorization(s, new Browser(), { email: P2_EMAIL, password: P2_OLD });
    expect(p2.loginResponse?.status).toBe(401);
    expect((await requestLink(s, P2_EMAIL)).status).toBe(202);
    await vi_waitForMail(reopened.mailer, P2_EMAIL);

    // Reapertura completa con cookie keys nuevas (D5): una entrada nueva funciona.
    await stop(reopened);
    const final = await start(restoredDb, { jwks: keysAfter.jwks, cookieKeys: keysAfter.cookieKeys }, ctx.clientSecret);
    await expectLoginPage(final.stack, ctx.browserA);
    const fresh = await runAuthorization(final.stack, new Browser());
    expect(fresh.code).toBeTruthy();
    expect((await exchangeCode(final.stack, fresh.code!, fresh.verifier)).status).toBe(200);
    timings.reopen = Date.now() - t0;
    console.log(`DRILL RPO=${ctx.report.rpoSeconds}s RTO(restore)=${timings.restore}ms reapertura+pruebas=${timings.reopen}ms backup=${timings.backup}ms pasos=${JSON.stringify(ctx.report.steps)}`);
  });
});

const vi_waitForMail = async (mailer: FakeMailer, to: string): Promise<void> => {
  const { vi } = await import('vitest');
  await vi.waitFor(() => { if (!mailer.sent.some((m) => m.to === to)) throw new Error('todavía no llegó el mail'); }, { timeout: 8000 });
};
