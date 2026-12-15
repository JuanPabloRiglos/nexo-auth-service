import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';

import { createDockerPgTools } from '../../ops/backup/pg.ts';
import { CONTAINER, createFakeSpawn } from '../helpers/fake-docker.ts';

// AUT-35: si la escritura del stdout falla (EISDIR, ENOSPC) antes del `close` del hijo, la promesa del pipeline rechaza sin
// observador y queda como unhandled rejection (hacía salir `pnpm test` con exit 1 con todos los tests en verde, de forma intermitente).
describe('createDockerPgTools: fallo de escritura del stdout (AUT-35)', () => {
  it('AUT-35-AC7: rechaza con el error de escritura y no deja ninguna unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const previous = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', (reason) => unhandled.push(reason));
    try {
      const fake = createFakeSpawn(() => ({ stdout: 'datos del dump' }));
      const tools = createDockerPgTools({ container: CONTAINER, spawn: fake.spawn });
      const sink = new Writable({ write: (_chunk, _enc, cb) => cb(new Error('ENOSPC simulado')) });
      await expect(tools.run({ user: 'u', password: 'p', command: ['pg_dump'], stdout: sink })).rejects.toThrow('ENOSPC simulado');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.removeAllListeners('unhandledRejection');
      for (const l of previous) process.on('unhandledRejection', l);
    }
  });
});
