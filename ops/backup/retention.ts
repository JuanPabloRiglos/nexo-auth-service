// Nombres y retención de backups (AUT-31 D1). Solo se toca lo que cumple el patrón `nexo-auth-<ts>.dump.enc` y su `.json`.
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const PATTERN = /^nexo-auth-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.dump\.enc$/;

export const compactTimestamp = (date: Date): string => date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
export const backupName = (date: Date): string => `nexo-auth-${compactTimestamp(date)}.dump.enc`;
export const manifestName = (backup: string): string => backup.replace(/\.dump\.enc$/, '.json');

export const parseBackupTime = (name: string): Date | undefined => {
  const m = PATTERN.exec(name);
  if (!m) return undefined;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
};

// La edad sale del nombre (UTC), no del mtime: una copia o una sincronización no rejuvenece un backup.
export const selectExpired = (names: readonly string[], now: Date, days: number, keep: string): string[] =>
  names.filter((name) => {
    if (name === keep) return false;
    const at = parseBackupTime(name);
    return at !== undefined && now.getTime() - at.getTime() > days * 86_400_000;
  });

// SOLO se llama después de un backup nuevo exitoso. Devuelve los backups borrados.
export const applyRetention = async (dir: string, now: Date, days: number, keep: string): Promise<string[]> => {
  const expired = selectExpired(await readdir(dir), now, days, keep);
  for (const name of expired) {
    await rm(join(dir, name), { force: true });
    await rm(join(dir, manifestName(name)), { force: true });
  }
  return expired;
};
