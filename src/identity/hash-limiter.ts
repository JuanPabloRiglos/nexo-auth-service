// D7: tope de hashes Argon2 simultáneos por proceso. `@node-rs/argon2` corre en el threadpool de
// libuv (4 hilos compartidos con fs y dns), por eso el default es 3 y no 4. Los que no entran
// esperan en una cola acotada; con la cola llena se rechaza (HashCapacityError) en vez de
// acumular memoria sin límite.
export class HashCapacityError extends Error {
  constructor() {
    super('hash queue is full');
    this.name = 'HashCapacityError';
  }
}

export type HashLimiter = { run<T>(job: () => Promise<T>): Promise<T> };

export const createHashLimiter = (options: { concurrency: number; queue: number }): HashLimiter => {
  let active = 0;
  const waiting: (() => void)[] = [];

  const release = (): void => {
    const next = waiting.shift();
    if (next) next(); // el lugar pasa directo al siguiente: `active` no baja
    else active--;
  };

  return {
    async run(job) {
      if (active >= options.concurrency) {
        if (waiting.length >= options.queue) throw new HashCapacityError();
        await new Promise<void>((resolve) => waiting.push(resolve));
      } else {
        active++;
      }
      try {
        return await job();
      } finally {
        release();
      }
    },
  };
};
