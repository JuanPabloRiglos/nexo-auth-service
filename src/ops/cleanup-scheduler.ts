import type { FastifyBaseLogger } from 'fastify';

import { describeDbError, type Db } from '../shared/db.ts';
import { runCleanup, type CleanupLimits } from './cleanup.ts';

// AUT-32 D5: corre `runCleanup` en proceso, cada `intervalS`, con `pg_try_advisory_lock` sobre una conexión dedicada
// (con varias réplicas solo una limpia a la vez; las otras se saltean). El timer es `unref` y `stop()` lo cancela y
// espera a la corrida en curso. Los errores van como warn: la limpieza nunca tumba el proceso.
const LOCK_KEY = 3_203_200_032;

export type CleanupScheduler = { start: () => void; stop: () => Promise<void> };

type Options = {
  db: Db;
  log: FastifyBaseLogger;
  intervalS: number;
  limits: CleanupLimits;
  // Primera corrida a los 60 s del listen; configurable solo para tests.
  firstRunDelayMs?: number;
};

export const createCleanupScheduler = ({ db, log, intervalS, limits, firstRunDelayMs = 60_000 }: Options): CleanupScheduler => {
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  let stopped = false;
  const abort = new AbortController();

  const once = async (): Promise<void> => {
    const started = Date.now();
    let client;
    let discard = false;
    try {
      client = await db.connect();
      const lock = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_KEY]);
      if (!lock.rows[0]?.locked) return;
      try {
        const result = await runCleanup(client, new Date(), { ...limits, signal: abort.signal });
        if (result.errors.length > 0) log.warn({ errors: result.errors, counts: result.counts, durationMs: result.durationMs }, 'cleanup.failed');
        else log.info({ counts: result.counts, durationMs: result.durationMs }, 'cleanup.done');
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => { discard = true; });
      }
    } catch (error) {
      discard = true;
      log.warn({ dbError: describeDbError(error), durationMs: Date.now() - started }, 'cleanup.failed');
    } finally {
      client?.release(discard);
    }
  };

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = once().finally(() => schedule(intervalS * 1000));
    }, delayMs);
    timer.unref();
  };

  return {
    start: () => schedule(firstRunDelayMs),
    stop: async () => {
      stopped = true;
      abort.abort();
      if (timer) clearTimeout(timer);
      await running;
    },
  };
};
