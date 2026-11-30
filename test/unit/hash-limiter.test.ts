import { describe, expect, it } from 'vitest';

import { createHashLimiter, HashCapacityError } from '../../src/identity/hash-limiter.ts';

// Tarea que se queda esperando hasta que el test la libera.
const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
};

describe('createHashLimiter (AUT-8, D7)', () => {
  it('AUT-8-AC1: nunca hay más de 3 en vuelo y los demás esperan en cola', async () => {
    const limiter = createHashLimiter({ concurrency: 3, queue: 16 });
    const g = gate();
    let inFlight = 0;
    let max = 0;
    const job = async () => {
      inFlight++;
      max = Math.max(max, inFlight);
      await g.promise;
      inFlight--;
      return 'ok';
    };
    const all = Array.from({ length: 19 }, () => limiter.run(job));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(inFlight).toBe(3);
    g.open();
    const results = await Promise.all(all);
    expect(results).toHaveLength(19);
    expect(max).toBe(3);
  });

  it('AUT-8-AC1: el 20.º simultáneo tira HashCapacityError (no devuelve false)', async () => {
    const limiter = createHashLimiter({ concurrency: 3, queue: 16 });
    const g = gate();
    const pending = Array.from({ length: 19 }, () => limiter.run(() => g.promise));
    await expect(limiter.run(async () => true)).rejects.toBeInstanceOf(HashCapacityError);
    g.open();
    await Promise.all(pending);
  });

  it('AUT-8-AC1: un rechazo no ocupa lugar y al terminar quedan libres los lugares', async () => {
    const limiter = createHashLimiter({ concurrency: 1, queue: 1 });
    const g = gate();
    const a = limiter.run(() => g.promise);
    const b = limiter.run(async () => 'b');
    await expect(limiter.run(async () => 'c')).rejects.toBeInstanceOf(HashCapacityError);
    g.open();
    await a;
    await expect(b).resolves.toBe('b');
    await expect(limiter.run(async () => 'd')).resolves.toBe('d');
  });

  it('AUT-8-AC1: un trabajo que falla libera su lugar y propaga su error', async () => {
    const limiter = createHashLimiter({ concurrency: 1, queue: 0 });
    await expect(limiter.run(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(limiter.run(async () => 'ok')).resolves.toBe('ok');
  });
});
