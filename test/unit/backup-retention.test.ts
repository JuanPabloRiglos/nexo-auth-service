import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyRetention, backupName, parseBackupTime, selectExpired } from '../../ops/backup/retention.ts';

const NOW = new Date('2026-12-10T12:00:00Z');
const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * 86_400_000);

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bk-ret-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('retención de backups (AUT-31 D1)', () => {
  it('el nombre lleva la fecha en UTC y se puede leer de vuelta', () => {
    const name = backupName(NOW);
    expect(name).toBe('nexo-auth-20261210T120000Z.dump.enc');
    expect(parseBackupTime(name)?.toISOString()).toBe(NOW.toISOString());
    expect(parseBackupTime('nexo-auth-notas.dump.enc')).toBeUndefined();
    expect(parseBackupTime('otro-20261210T120000Z.dump.enc')).toBeUndefined();
  });

  it('AUT-31-AC1: con archivos de 3, 8 y 10 días y 7 de retención, quedan el nuevo y el de 3 días', () => {
    const names = [backupName(NOW), backupName(daysAgo(3)), backupName(daysAgo(8)), backupName(daysAgo(10)), 'nexo-auth-notas.dump.enc', 'foto.png'];
    expect(selectExpired(names, NOW, 7, backupName(NOW)).sort()).toEqual([backupName(daysAgo(8)), backupName(daysAgo(10))].sort());
  });

  it('AUT-31-AC1: applyRetention borra el .dump.enc y su .json, y no toca archivos ajenos', async () => {
    for (const d of [0, 3, 8, 10]) {
      writeFileSync(join(dir, backupName(daysAgo(d))), 'x');
      writeFileSync(join(dir, `${backupName(daysAgo(d))}`.replace('.dump.enc', '.json')), '{}');
    }
    writeFileSync(join(dir, 'nexo-auth-notas.dump.enc'), 'ajeno');
    writeFileSync(join(dir, 'otro.json'), '{}');
    const removed = await applyRetention(dir, NOW, 7, backupName(NOW));
    expect(removed.sort()).toEqual([backupName(daysAgo(8)), backupName(daysAgo(10))].sort());
    expect(existsSync(join(dir, backupName(daysAgo(8))))).toBe(false);
    expect(existsSync(join(dir, backupName(daysAgo(8)).replace('.dump.enc', '.json')))).toBe(false);
    expect(existsSync(join(dir, backupName(daysAgo(3))))).toBe(true);
    expect(existsSync(join(dir, backupName(NOW)))).toBe(true);
    expect(existsSync(join(dir, 'nexo-auth-notas.dump.enc'))).toBe(true);
    expect(existsSync(join(dir, 'otro.json'))).toBe(true);
  });

  it('nunca borra el archivo recién creado aunque su fecha parezca vieja (reloj atrasado)', () => {
    const name = backupName(daysAgo(30));
    expect(selectExpired([name], NOW, 7, name)).toEqual([]);
  });
});
