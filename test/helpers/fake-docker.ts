import { EventEmitter } from 'node:events';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';

// Un `spawn` falso para ops/backup/pg.ts: registra cada llamada (comando, argv, entorno) y responde según el comando que
// corre DENTRO del contenedor (lo que viene después del nombre del contenedor en el argv de `docker exec`).
export type FakeCall = { command: string; args: string[]; env: Record<string, string | undefined>; inner: string[]; stdin: Buffer };
export type FakeReply = { stdout?: string | Buffer; stderr?: string; code?: number; hang?: boolean };

export const CONTAINER = 'pg-container-test';

export const createFakeSpawn = (respond: (inner: string[], call: FakeCall) => FakeReply | Promise<FakeReply>) => {
  const calls: FakeCall[] = [];
  const spawn = (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
    const child = new EventEmitter() as EventEmitter & Partial<ChildProcess>;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const chunks: Buffer[] = [];
    const inner = args.slice(args.indexOf(CONTAINER) + 1);
    const call: FakeCall = { command, args: [...args], env: (options.env ?? {}) as Record<string, string | undefined>, inner, stdin: Buffer.alloc(0) };
    calls.push(call);
    const finish = async (): Promise<void> => {
      call.stdin = Buffer.concat(chunks);
      const reply = await respond(inner, call);
      if (reply.hang) {
        options.signal?.addEventListener('abort', () => {
          const error = Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
          child.emit('error', error);
        });
        return;
      }
      if (reply.stderr) stderr.write(reply.stderr);
      if (reply.stdout !== undefined) stdout.write(reply.stdout);
      stdout.end();
      stderr.end();
      setImmediate(() => child.emit('close', reply.code ?? 0));
    };
    if (options.stdio && (options.stdio as unknown[])[0] === 'pipe') {
      const stdin = new Writable({ write: (chunk: Buffer, _enc, cb) => { chunks.push(chunk); cb(); } });
      stdin.on('finish', () => void finish());
      child.stdin = stdin as never;
    } else {
      setImmediate(() => void finish());
    }
    child.stdout = stdout as never;
    child.stderr = stderr as never;
    return child as ChildProcess;
  };
  return { spawn, calls };
};
