// Operación del staging local (AUT-30 D10): `node ops/staging/cli.ts up|down|reset|seed|smoke`.
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { ENV_AUTH, ENV_FILES, ENV_HOST, ENV_INTERPOLATION, STAGING_DIR, describeEnsure, ensureEnvFiles } from './generate-env.ts';

const PROJECT = 'nexo-staging';
const COMPOSE_FILE = join(STAGING_DIR, 'compose.yaml');
const REPO = join(STAGING_DIR, '..', '..');

const run = (cmd: string, args: string[], options: { quiet?: boolean } = {}): number => {
  const result = spawnSync(cmd, args, { stdio: options.quiet ? 'ignore' : 'inherit', cwd: REPO });
  return result.status ?? 1;
};

// `up`: compose interpola con `.env.staging`; los `env_file` de cada servicio los declara compose.yaml.
const compose = (...args: string[]): number => {
  const envFile = existsSync(ENV_INTERPOLATION) ? ['--env-file', ENV_INTERPOLATION] : [];
  return run('docker', ['compose', '-p', PROJECT, '-f', COMPOSE_FILE, ...envFile, ...args]);
};

// `down` y `reset`: SIN `-f` (por el nombre del proyecto). Con `-f`, compose valida la interpolación y los `env_file` antes de
// bajar y falla justo cuando faltan archivos de entorno, que es el estado roto que `reset` viene a arreglar.
const composeDown = (...args: string[]): number => run('docker', ['compose', '-p', PROJECT, 'down', ...args]);

const imageExists = (image: string): boolean => run('docker', ['image', 'inspect', image], { quiet: true }) === 0;

const up = (): number => {
  const authImage = `nexo-auth-service:${process.env.AUTH_TAG ?? 'local'}`;
  const portalImage = `nexo-auth-portal:${process.env.PORTAL_TAG ?? 'local'}`;
  const missing = [authImage, portalImage].filter((image) => !imageExists(image));
  if (missing.length > 0) {
    console.error(`Faltan imágenes: ${missing.join(', ')}.`);
    console.error('  Auth: pnpm verify (o docker build -t nexo-auth-service:local .). Portal: pnpm verify en nexo-auth-portal (AUP-25).');
    return 1;
  }
  const ensured = ensureEnvFiles();
  if (ensured.created || ensured.added.length > 0) console.log(describeEnsure(ensured));
  return compose('up', '-d', '--wait');
};

// El seed y el smoke corren en el host con la config del servicio y el archivo solo-host (el seed lleva NODE_ENV=development,
// ver seed.ts). Ningún contenedor carga `.env.host`.
const onHost = (script: string): number => {
  if (!existsSync(ENV_AUTH) || !existsSync(ENV_HOST)) {
    console.error('Todavía no hay archivos de entorno del staging: corré pnpm staging:up primero.');
    return 1;
  }
  return run('node', [`--env-file=${ENV_AUTH}`, `--env-file=${ENV_HOST}`, script]);
};

const command = process.argv[2];
const exit = (code: number): never => process.exit(code);
switch (command) {
  case 'up':
    exit(up());
    break;
  case 'down':
    exit(composeDown());
    break;
  case 'reset': {
    // Borra los volúmenes (base y certificados) y los archivos de entorno: las contraseñas viejas quedan en el volumen.
    // Los archivos se borran SOLO si el down salió bien: si no, el volumen conserva las contraseñas viejas y los archivos
    // son lo único que las explica.
    const code = composeDown('-v');
    if (code === 0) for (const file of ENV_FILES) rmSync(file, { force: true });
    exit(code);
    break;
  }
  case 'seed':
    exit(onHost('ops/staging/seed.ts'));
    break;
  case 'smoke':
    exit(onHost('ops/staging/smoke.ts'));
    break;
  default:
    console.error('Uso: node ops/staging/cli.ts up|down|reset|seed|smoke');
    exit(2);
}
