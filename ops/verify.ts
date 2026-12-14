// Gate local de verificación (AUT-30 D11, en lugar de CI): `pnpm verify [--sin-red]`.
// gitleaks excluye `spikes/` (paquete aparte con claves de juguete, fuera del esqueleto) y los .env locales ignorados por git.
// Corre TODOS los pasos aunque alguno falle y termina con exit 1 si alguno falló. Un paso omitido figura como OMITIDO, nunca OK.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

import { runProdCheck } from './prod/check.ts';

const raiz = join(fileURLToPath(import.meta.url), '..', '..');
const sinRed = process.argv.includes('--sin-red');

// Misma imagen de gitleaks que el gate del Portal (AUP-25), fijada por digest.
const GITLEAKS = 'zricethezav/gitleaks@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f';
const IMAGEN = 'nexo-auth-service';
const OMITIDO = Symbol('omitido');
const SECRETOS = ['DATABASE_URL', 'MIGRATIONS_DATABASE_URL', 'OIDC_JWKS', 'OIDC_COOKIE_KEYS', 'SIGNUP_CODE_KEY', 'MAIL_SMTP_URL', 'PII_HASH_KEY', 'BACKUP_ENCRYPTION_KEY'];

const git = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: raiz, encoding: 'utf8' });
const sha = git.status === 0 ? git.stdout.trim() : 'desconocido';

const correr = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { cwd: raiz, encoding: 'utf8' });
  return { codigo: r.status ?? 1, salida: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};
const docker = (...args: string[]) => correr('docker', args);
// pnpm es un .cmd en Windows: necesita shell. Los argumentos son literales de este archivo.
const pnpm = (...args: string[]): void => {
  const r = spawnSync(`pnpm ${args.join(' ')}`, { cwd: raiz, stdio: 'inherit', shell: true });
  if (r.status !== 0) throw new Error(`pnpm ${args.join(' ')} terminó con código ${r.status}`);
};
const exigir = (condicion: unknown, mensaje: string): void => {
  if (!condicion) throw new Error(mensaje);
};

const resultados: [string, string][] = [];
let imagenLista = false;

const paso = async (nombre: string, fn: () => void | symbol | Promise<void | symbol>): Promise<void> => {
  console.log(`\n=== ${nombre} ===`);
  let estado: string;
  try {
    estado = (await fn()) === OMITIDO ? 'OMITIDO' : 'OK';
  } catch (error) {
    estado = 'FALLA';
    console.error(`FALLA: ${error instanceof Error ? error.message : String(error)}`);
  }
  resultados.push([nombre, estado]);
};

const exigirImagen = (): void => exigir(imagenLista, 'no hay imagen: falló o se omitió docker build');

// Postgres de tests: el de TEST_DATABASE_URL del archivo de entorno local o del entorno del proceso.
const postgresArriba = (): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: Number(process.env.TEST_DB_PORT ?? 5437), timeout: 1500 });
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', () => resolve(false));
  });

await paso('typecheck', () => pnpm('typecheck'));
await paso('lint', () => pnpm('lint'));
await paso('test', async () => {
  exigir(await postgresArriba(), 'Postgres de tests no responde en 127.0.0.1:5437: levantalo con `pnpm db:up`');
  pnpm('test');
});

// AUT-31 D8: el drill de backup y restore (fuera de `pnpm test`) usa el mismo Postgres de tests y el contenedor de `pnpm db:up`.
await paso('drill de backup y restore', async () => {
  exigir(await postgresArriba(), 'Postgres de tests no responde en 127.0.0.1:5437: levantalo con `pnpm db:up`');
  pnpm('test:drill');
});

// AUT-33: el compose de producción (ops/prod/) renderizado por compose: entorno por contenedor, puertos solo en loopback, red edge.
await paso('compose de producción (pnpm prod:check)', () => {
  const problemas = runProdCheck();
  exigir(problemas.length === 0, problemas.join('; '));
});

await paso('docker build', () => {
  const r = spawnSync('docker', ['build', '--build-arg', `GIT_SHA=${sha}`, '-t', `${IMAGEN}:local`, '-t', `${IMAGEN}:${sha}`, '.'], { cwd: raiz, stdio: 'inherit' });
  exigir(r.status === 0, `docker build terminó con código ${r.status}`);
  imagenLista = true;
});

await paso('imagen: usuario no root y HEALTHCHECK', () => {
  exigirImagen();
  const uid = docker('run', '--rm', '--entrypoint', 'id', `${IMAGEN}:local`, '-u');
  exigir(uid.codigo === 0 && uid.salida.trim() !== '0', `la imagen corre como uid ${uid.salida.trim()}`);
  const config = JSON.parse(docker('image', 'inspect', '--format', '{{json .Config}}', `${IMAGEN}:local`).salida) as {
    User?: string; Env?: string[]; Healthcheck?: { Test?: string[] };
  };
  exigir(config.User && config.User !== 'root' && config.User !== '0', `Config.User = "${config.User}"`);
  exigir(Array.isArray(config.Healthcheck?.Test) && config.Healthcheck?.Test[0] !== 'NONE', 'la imagen no declara HEALTHCHECK');
  const nombres = (config.Env ?? []).map((e) => e.split('=')[0]);
  const filtradas = SECRETOS.filter((s) => nombres.includes(s));
  exigir(filtradas.length === 0, `Config.Env trae claves secretas: ${filtradas.join(', ')}`);
});

await paso('imagen: contenido (sin archivos de entorno, tests, docs ni devDependencies)', () => {
  exigirImagen();
  const script = `
    const fs = require('node:fs');
    const existe = (p) => fs.existsSync(p);
    console.log(JSON.stringify({
      entorno: fs.readdirSync('/app').filter((n) => n.startsWith('.env')),
      sobran: ['/app/test', '/app/docs', '/app/ops', '/app/spikes'].filter(existe),
      dev: ['typescript', 'vitest', 'oxlint'].filter((m) => existe('/app/node_modules/' + m)),
    }));`;
  const r = docker('run', '--rm', '--entrypoint', 'node', `${IMAGEN}:local`, '-e', script);
  exigir(r.codigo === 0, `no se pudo inspeccionar la imagen: ${r.salida}`);
  const { entorno, sobran, dev } = JSON.parse(r.salida.trim().split('\n').pop() as string) as Record<string, string[]>;
  exigir(entorno?.length === 0, `hay archivos de entorno en /app: ${entorno?.join(', ')}`);
  exigir(sobran?.length === 0, `sobran directorios en la imagen: ${sobran?.join(', ')}`);
  exigir(dev?.length === 0, `hay devDependencies en la imagen: ${dev?.join(', ')}`);
});

await paso('imagen: sin OIDC_JWKS sale con 1 y nombra el campo, sin eco de secretos', () => {
  exigirImagen();
  const marca = 'MARCA-S3CRET-9f2c';
  const r = docker('run', '--rm', '-e', `DATABASE_URL=postgres://u:${marca}@db:5432/x`, `${IMAGEN}:local`);
  exigir(r.codigo === 1, `el contenedor salió con código ${r.codigo} (se esperaba 1)`);
  exigir(r.salida.includes('/OIDC_JWKS'), 'el mensaje no nombra /OIDC_JWKS');
  exigir(r.salida.includes('/MAIL_DELIVERY'), 'el mensaje no nombra /MAIL_DELIVERY (obligatoria en producción)');
  exigir(!r.salida.includes(marca), 'el mensaje repite la contraseña de DATABASE_URL');
});

// Archivos de entorno locales (`.env`, `.env.*`) IGNORADOS por git (ej. los cuatro del staging) bajo `dir`: un `.env*` sin ignorar se escanea.
const ignoradoPorGit = (ruta: string): boolean => spawnSync('git', ['-C', raiz, 'check-ignore', '-q', ruta]).status === 0;
const archivosDeEntorno = (dir: string, prefijo = ''): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const ruta = prefijo === '' ? e.name : `${prefijo}/${e.name}`;
    if (e.isDirectory()) return ['node_modules', '.git', 'spikes'].includes(e.name) ? [] : archivosDeEntorno(join(dir, e.name), ruta);
    return /^\.env(\.[^/]+)?$/.test(e.name) && e.name !== '.env.example' && ignoradoPorGit(ruta) ? [ruta] : [];
  });

await paso('gitleaks', () => {
  exigir(docker('version').codigo === 0, 'docker no responde');
  // Cada entrada de primer nivel salvo lo ignorado por git y los archivos de entorno locales (`.env`, `.env.*`), pero SÍ `.env.example`.
  const excluidas = new Set(['.git', 'node_modules', 'dist', 'coverage', 'test-results', '.vitest']);
  const montajes = readdirSync(raiz)
    .filter((n) => !excluidas.has(n) && (!n.startsWith('.env') || !ignoradoPorGit(n)))
    .flatMap((n) => ['-v', `${join(raiz, n)}:/scan/${basename(n)}:ro`]);
  // Allowlist: `spikes/` y cada `.env*` real encontrado (ruta exacta). `.env.example` NO entra y se comprueba que se escanee.
  const escapar = (ruta: string): string => ruta.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const allowlist = ['(^|/)spikes/', ...archivosDeEntorno(raiz).map((ruta) => `(^|/)${escapar(ruta)}$`)];
  exigir(readdirSync(raiz).includes('.env.example'), 'falta .env.example');
  exigir(montajes.some((m) => m.endsWith(':/scan/.env.example:ro')), '.env.example no se monta: gitleaks no lo escanearía');
  exigir(!allowlist.some((r) => new RegExp(r).test('.env.example')), '.env.example quedó en la allowlist de gitleaks');
  // Reglas por defecto + los archivos de entorno locales (ignorados por git, ej. el del staging) fuera del escaneo.
  const tmp = mkdtempSync(join(tmpdir(), 'gitleaks-'));
  const config = join(tmp, 'gitleaks.toml');
  const toml = [
    '[extend]',
    'useDefault = true',
    '',
    '[allowlist]',
    `paths = [${allowlist.map((r) => `'''${r}'''`).join(', ')}]`,
    '',
  ].join(String.fromCharCode(10));
  writeFileSync(config, toml);
  const r = docker('run', '--rm', ...montajes, '-v', `${config}:/gitleaks.toml:ro`, GITLEAKS, 'dir', '/scan', '--config', '/gitleaks.toml', '--no-banner', '--redact');
  rmSync(tmp, { recursive: true, force: true });
  exigir(r.codigo === 0, `gitleaks encontró secretos o falló:\n${r.salida}`);
});

await paso('pnpm audit --prod', () => {
  if (sinRed) return OMITIDO;
  pnpm('audit', '--prod', '--audit-level', 'high');
});

console.log('\n=== Resumen ===');
for (const [nombre, estado] of resultados) console.log(`${nombre}: ${estado}`);
process.exit(resultados.some(([, estado]) => estado === 'FALLA') ? 1 : 0);
