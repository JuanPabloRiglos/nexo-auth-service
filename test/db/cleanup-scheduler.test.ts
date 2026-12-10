import { afterEach, describe, expect, it } from 'vitest';

import { startStack, type Stack } from './oidc-harness.ts';

const DAY = 86_400_000;

describe('AUT-32 scheduler de limpieza en proceso', () => {
  let stack: Stack | undefined;
  afterEach(async () => {
    await stack?.close();
    stack = undefined;
  });

  const waitFor = async (check: () => boolean | Promise<boolean>, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };
  const doneLogs = () => stack!.logs.lines().filter((l) => l.msg === 'cleanup.done');

  it('AUT-32-AC4: con CLEANUP_INTERVAL_S > 0 corre la limpieza tras el listen (y de nuevo por intervalo) y borra lo vencido', async () => {
    stack = await startStack({ env: { CLEANUP_INTERVAL_S: '1' }, cleanup: { firstRunDelayMs: 50 } });
    await stack.db.query(
      "INSERT INTO oidc_payloads (kind, id_hash, payload, expires_at) VALUES ('AccessToken', sha256('x'::bytea), '{}', $1)",
      [new Date(Date.now() - 3 * DAY)],
    );
    expect(await waitFor(async () => (await stack!.db.query('SELECT 1 FROM oidc_payloads')).rowCount === 0)).toBe(true);
    expect(await waitFor(() => doneLogs().length >= 2)).toBe(true);
    expect(doneLogs()[0]).toMatchObject({ counts: expect.any(Object), durationMs: expect.any(Number) });
  });

  it('AUT-32-AC2/AC4: con CLEANUP_INTERVAL_S=0 no hay timer ni corridas', async () => {
    stack = await startStack({ env: { CLEANUP_INTERVAL_S: '0' }, cleanup: { firstRunDelayMs: 10 } });
    await new Promise((r) => setTimeout(r, 400));
    expect(doneLogs()).toHaveLength(0);
  });

  it('AUT-32-AC4: app.close() cancela el timer: una corrida programada para después no ocurre', async () => {
    stack = await startStack({ env: { CLEANUP_INTERVAL_S: '1' }, cleanup: { firstRunDelayMs: 200 } });
    const s = stack;
    await s.app.close();
    // Sin la cancelación en onClose la corrida a los 200 ms usaría el Pool cerrado y dejaría cleanup.failed.
    await new Promise((r) => setTimeout(r, 600));
    expect(s.logs.lines().filter((l) => String(l.msg).startsWith('cleanup'))).toHaveLength(0);
  });

  it('AUT-32-AC4/D5: close() con una corrida en curso la corta entre lotes, resuelve y no deja cleanup.failed', async () => {
    stack = await startStack({ env: { CLEANUP_INTERVAL_S: '1' }, cleanup: { firstRunDelayMs: 50, batchSize: 1 } });
    const s = stack;
    await s.db.query(
      "INSERT INTO oidc_payloads (kind, id_hash, payload, expires_at) SELECT 'AccessToken', sha256(i::text::bytea), '{}', $1 FROM generate_series(1, 20000) i",
      [new Date(Date.now() - 3 * DAY)],
    );
    // La corrida arranca (empieza a borrar de a una fila) y se cierra la app en pleno loop.
    expect(await waitFor(async () => Number((await s.db.query('SELECT count(*) AS n FROM oidc_payloads')).rows[0].n) < 20000)).toBe(true);
    const started = Date.now();
    await s.app.close();
    expect(Date.now() - started).toBeLessThan(10_000);
    await new Promise((r) => setTimeout(r, 300));
    expect(s.logs.lines().filter((l) => l.msg === 'cleanup.failed')).toHaveLength(0);
  });

  it('AUT-32-AC4: un error de la base en la limpieza deja un warn y la app sigue respondiendo /readyz', async () => {
    stack = await startStack({ env: { CLEANUP_INTERVAL_S: '1' }, cleanup: { firstRunDelayMs: 600 } });
    await stack.db.query('ALTER TABLE audit_events RENAME TO audit_events_off');
    try {
      expect(await waitFor(() => stack!.logs.lines().some((l) => l.level === 40 && l.msg === 'cleanup.failed'))).toBe(true);
      expect((await fetch(`${stack.baseUrl}/readyz`)).status).toBe(200);
    } finally {
      await stack.db.query('ALTER TABLE audit_events_off RENAME TO audit_events');
    }
  });
});
