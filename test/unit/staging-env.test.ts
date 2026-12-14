import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { describeEnsure, ensureEnvFiles } from '../../ops/staging/generate-env.ts';

// AUT-33: un staging generado antes de AUT-32 no tenía PII_HASH_KEY y `auth` no arrancaba. `ensureEnvFiles` suma las claves
// nuevas independientes de la base sin tocar las demás, y pide reset si falta una atada al volumen.
let dir: string;
const authFile = (): string => join(dir, '.env.auth');
const hostFile = (): string => join(dir, '.env.host');
const drop = (file: string, key: string): void => {
  writeFileSync(file, readFileSync(file, 'utf8').split('\n').filter((line) => !line.startsWith(`${key}=`)).join('\n'));
};
const keys = (file: string): string[] => readFileSync(file, 'utf8').split(/\r?\n/).map((l) => /^([A-Z0-9_]+)=/.exec(l)?.[1]).filter((k): k is string => !!k);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nexo-staging-env-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('ensureEnvFiles (AUT-33)', () => {
  it('crea los cuatro archivos la primera vez, con PII_HASH_KEY en el de auth', () => {
    expect(ensureEnvFiles(dir)).toEqual({ created: true, added: [] });
    expect(readdirSync(dir).sort()).toEqual(['.env.auth', '.env.host', '.env.migrate', '.env.staging']);
    expect(keys(authFile())).toContain('PII_HASH_KEY');
    expect(ensureEnvFiles(dir)).toEqual({ created: false, added: [] });
  });

  it('a un staging viejo sin PII_HASH_KEY se la agrega y conserva el resto byte a byte', () => {
    ensureEnvFiles(dir);
    drop(authFile(), 'PII_HASH_KEY');
    const before = readFileSync(authFile(), 'utf8');
    const result = ensureEnvFiles(dir);
    expect(result).toEqual({ created: false, added: ['PII_HASH_KEY'] });
    const after = readFileSync(authFile(), 'utf8');
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length)).toMatch(/^\n?PII_HASH_KEY=[A-Za-z0-9_-]{43,}\n$/);
    expect(describeEnsure(result)).toContain('PII_HASH_KEY');
    expect(describeEnsure(result)).not.toMatch(/PII_HASH_KEY=/);
  });

  it('si falta una clave atada a la base pide reset y no escribe nada', () => {
    ensureEnvFiles(dir);
    drop(authFile(), 'PII_HASH_KEY');
    drop(hostFile(), 'STAGING_HOST_DATABASE_URL');
    const before = readFileSync(authFile(), 'utf8');
    expect(() => ensureEnvFiles(dir)).toThrow(/STAGING_HOST_DATABASE_URL.*reset/);
    expect(readFileSync(authFile(), 'utf8')).toBe(before);
  });

  it('con archivos incompletos pide reset', () => {
    ensureEnvFiles(dir);
    rmSync(join(dir, '.env.migrate'));
    expect(() => ensureEnvFiles(dir)).toThrow(/incompletos/);
  });
});
