// Herramientas de Postgres por `docker exec` (AUT-31 D2). Las credenciales van SOLO por entorno: el proceso hijo recibe
// PGPASSWORD en su entorno y docker la toma con `-e PGPASSWORD` (sin valor). Nunca hay contraseñas ni URLs en argv.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export type PgRun = {
  user: string;
  password: string;
  // Comando dentro del contenedor (`pg_dump`, `psql`, `pg_restore`, ...).
  command: readonly string[];
  stdin?: Readable;
  // Si se da, el stdout del comando se vuelca ahí (y `PgResult.stdout` queda vacío).
  stdout?: Writable;
  // Variables extra que el comando necesita (se pasan como `-e NOMBRE`, el valor va en el entorno del hijo).
  env?: Record<string, string>;
  signal?: AbortSignal;
};
export type PgResult = { code: number; stdout: string; stderr: string };
export type PgTools = { run(options: PgRun): Promise<PgResult> };

type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

const STDERR_LIMIT = 8192;

export const dockerExecArgs = (container: string, run: Pick<PgRun, 'command' | 'env' | 'stdin'>): string[] => [
  'exec',
  ...(run.stdin ? ['-i'] : []),
  '-e',
  'PGPASSWORD',
  ...Object.keys(run.env ?? {}).flatMap((name) => ['-e', name]),
  container,
  ...run.command,
];

// Entorno MÍNIMO del cliente docker (PATH, variables de docker y de sistema) más las credenciales de este comando:
// el resto del entorno del operador (otras claves, tokens) no se hereda.
const DOCKER_ENV = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|DOCKER_.*|XDG_RUNTIME_DIR|USER|USERNAME)$/i;
export const childEnv = (run: Pick<PgRun, 'env' | 'password'>): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && DOCKER_ENV.test(name)) env[name] = value;
  return { ...env, ...run.env, PGPASSWORD: run.password };
};

export const createDockerPgTools = (options: { container: string; spawn?: SpawnFn }): PgTools => {
  const spawn = options.spawn ?? nodeSpawn;
  return {
    run: (run) =>
      new Promise<PgResult>((resolve, reject) => {
        const child = spawn('docker', dockerExecArgs(options.container, run), {
          env: childEnv(run),
          stdio: [run.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          ...(run.signal ? { signal: run.signal } : {}),
        });
        let stdout = '';
        let stderr = '';
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length < STDERR_LIMIT) stderr += chunk.toString('utf8');
        });
        const pending: Promise<unknown>[] = [];
        if (run.stdout && child.stdout) {
          // Observada al crearla: si la escritura falla antes del `close`, el rechazo no queda sin manejar (el Promise.all de abajo lo propaga).
          const piped = pipeline(child.stdout, run.stdout);
          piped.catch(() => undefined);
          pending.push(piped);
        } else child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
        if (run.stdin && child.stdin) {
          // Si el comando termina antes de leer todo (falla), el EPIPE no es el error que importa: lo da el código de salida.
          pending.push(pipeline(run.stdin, child.stdin).catch(() => undefined));
        }
        child.once('error', reject);
        child.once('close', (code) => {
          Promise.all(pending).then(
            () => resolve({ code: code ?? 1, stdout, stderr: stderr.trim().slice(0, STDERR_LIMIT) }),
            reject,
          );
        });
      }),
  };
};
