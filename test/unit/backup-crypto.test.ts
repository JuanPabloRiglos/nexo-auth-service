import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  BackupIntegrityError,
  createEncryptStream,
  decryptFile,
  HEADER_LENGTH,
  keyIdOf,
  KeyMismatchError,
  parseKey,
  readKeyId,
} from '../../ops/backup/crypto.ts';

const KEY = randomBytes(32).toString('base64url');
const OTHER_KEY = randomBytes(32).toString('base64url');
const PLAIN = Buffer.from('usuario@example.com Persona Secreta '.repeat(5000));

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bk-crypto-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const encryptTo = async (file: string, plain: Buffer, key = KEY): Promise<void> => {
  await pipeline(Readable.from([plain]), createEncryptStream(parseKey(key)), createWriteStream(file));
};

describe('cifrado de backups (AUT-31 D1)', () => {
  it('AUT-31-AC1: cifra y descifra; el archivo no contiene el texto plano y el encabezado lleva NEXOBK1 + keyId', async () => {
    const enc = join(dir, 'a.enc');
    await encryptTo(enc, PLAIN);
    const bytes = readFileSync(enc);
    expect(bytes.subarray(0, 7).toString()).toBe('NEXOBK1');
    expect(bytes.subarray(7, 15).toString()).toBe(keyIdOf(parseKey(KEY)));
    expect(bytes.includes(Buffer.from('usuario@example.com'))).toBe(false);
    expect(bytes.length).toBe(HEADER_LENGTH + PLAIN.length + 16);
    expect(await readKeyId(enc)).toBe(keyIdOf(parseKey(KEY)));
    const out = join(dir, 'a.dump');
    await decryptFile(enc, out, parseKey(KEY));
    expect(readFileSync(out).equals(PLAIN)).toBe(true);
  });

  it('AUT-31-AC1: dos cifrados del mismo contenido difieren (IV aleatorio) y el keyId son 8 hex', async () => {
    await encryptTo(join(dir, 'a.enc'), PLAIN);
    await encryptTo(join(dir, 'b.enc'), PLAIN);
    expect(readFileSync(join(dir, 'a.enc')).equals(readFileSync(join(dir, 'b.enc')))).toBe(false);
    expect(keyIdOf(parseKey(KEY))).toMatch(/^[0-9a-f]{8}$/);
  });

  it('AUT-31-AC2: un byte alterado da "backup alterado o incompleto"', async () => {
    const enc = join(dir, 'a.enc');
    await encryptTo(enc, PLAIN);
    const bytes = readFileSync(enc);
    bytes[HEADER_LENGTH + 100] = (bytes[HEADER_LENGTH + 100] ?? 0) ^ 0xff;
    writeFileSync(enc, bytes);
    await expect(decryptFile(enc, join(dir, 'a.dump'), parseKey(KEY))).rejects.toThrow(BackupIntegrityError);
    await expect(decryptFile(enc, join(dir, 'a.dump'), parseKey(KEY))).rejects.toThrow('backup alterado o incompleto');
  });

  it('AUT-31-AC2: un archivo truncado (con o sin tag) da el mismo error', async () => {
    const enc = join(dir, 'a.enc');
    await encryptTo(enc, PLAIN);
    const bytes = readFileSync(enc);
    for (const length of [bytes.length - 1, bytes.length - 40, HEADER_LENGTH + 3, 5]) {
      writeFileSync(enc, bytes.subarray(0, length));
      await expect(decryptFile(enc, join(dir, 'a.dump'), parseKey(KEY))).rejects.toThrow('backup alterado o incompleto');
    }
  });

  it('AUT-31-AC1: con otra clave aborta por keyId antes de descifrar (no se crea la salida)', async () => {
    const enc = join(dir, 'a.enc');
    await encryptTo(enc, PLAIN);
    const out = join(dir, 'a.dump');
    await expect(decryptFile(enc, out, parseKey(OTHER_KEY))).rejects.toThrow(KeyMismatchError);
    expect(existsSync(out)).toBe(false);
  });

  it('un backup alterado no deja la salida en disco', async () => {
    const enc = join(dir, 'a.enc');
    await encryptTo(enc, PLAIN);
    const bytes = readFileSync(enc);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    writeFileSync(enc, bytes);
    const out = join(dir, 'a.dump');
    await expect(decryptFile(enc, out, parseKey(KEY))).rejects.toThrow(BackupIntegrityError);
    expect(existsSync(out)).toBe(false);
  });

  it('contenido vacío también cifra y descifra', async () => {
    const enc = join(dir, 'e.enc');
    await encryptTo(enc, Buffer.alloc(0));
    expect(statSync(enc).size).toBe(HEADER_LENGTH + 16);
    await decryptFile(enc, join(dir, 'e.dump'), parseKey(KEY));
    expect(readFileSync(join(dir, 'e.dump')).length).toBe(0);
  });

  it('parseKey exige 32 bytes en base64url y su error no repite el valor', () => {
    const bad = 'corta';
    expect(() => parseKey(bad)).toThrow('BACKUP_ENCRYPTION_KEY');
    try { parseKey(bad); } catch (err) { expect(String(err)).not.toContain(bad); }
    expect(() => parseKey(undefined)).toThrow('BACKUP_ENCRYPTION_KEY');
    expect(parseKey(KEY).length).toBe(32);
  });
});
