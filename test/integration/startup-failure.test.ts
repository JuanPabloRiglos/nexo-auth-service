import { spawn } from 'node:child_process';
import net from 'node:net';
import { describe, it, expect, vi } from 'vitest';

import { BASE_ENV } from '../helpers/config.ts';

const run = (env: Record<string, string>) =>
  new Promise<{ code: number | null; stderr: string; stdout: string }>((resolve, reject) => {
    // Entorno mínimo: no hereda DATABASE_URL de la shell.
    const child = spawn(process.execPath, ['src/server.ts'], {
      env: { PATH: process.env.PATH ?? '', ...env },
      cwd: new URL('../..', import.meta.url),
    });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr, stdout }));
  });

// Levanta un proceso de Node real: el default de 5 s es justo en una máquina cargada.
vi.setConfig({ testTimeout: 20_000 });

describe('arranque con config inválida', () => {
  it('AUT-1-AC3: URL malformada -> exit 1, stderr nombra DATABASE_URL y no filtra el valor', async () => {
    const { code, stderr, stdout } = await run({ NODE_ENV: 'development', DATABASE_URL: 'S3CRET-MARK' });
    expect(code).toBe(1);
    expect(stderr).toContain('DATABASE_URL');
    expect(stderr).not.toContain('S3CRET-MARK');
    expect(stdout).not.toContain('S3CRET-MARK');
  });

  it('AUT-1-AC3: DATABASE_URL vacía -> exit 1 nombrando DATABASE_URL', async () => {
    const { code, stderr } = await run({ NODE_ENV: 'development', DATABASE_URL: '' });
    expect(code).toBe(1);
    expect(stderr).toContain('DATABASE_URL');
  });
});

describe('arranque con el puerto ocupado', () => {
  it('AUT-1-AC3: "listen failed" loguea name, message y errorCode legibles, exit 1', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const { port } = blocker.address() as net.AddressInfo;
    try {
      const { code, stdout } = await run({
        ...(BASE_ENV as Record<string, string>),
        NODE_ENV: 'development',
        DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x',
        PORT: String(port),
      });
      expect(code).toBe(1);
      const line = stdout.split('\n').find((l) => l.includes('listen failed'));
      expect(line).toBeDefined();
      const entry = JSON.parse(line as string) as { listenError?: Record<string, unknown> };
      expect(entry.listenError).toMatchObject({ name: 'Error', errorCode: 'EADDRINUSE' });
      expect(entry.listenError?.message).toEqual(expect.any(String));
      expect(line).not.toContain('Redacted');
    } finally {
      blocker.close();
    }
  });
});
