// Cifrado de backups (AUT-31 D1): AES-256-GCM con `node:crypto`.
// Formato: "NEXOBK1" (7) + keyId (8 hex ASCII) + IV (12) + texto cifrado + tag GCM (16, al final).
// El encabezado entra como AAD: alterarlo hace fallar el tag. La clave nunca se imprime ni se incluye en errores.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAGIC = Buffer.from('NEXOBK1');
const KEY_ID_LENGTH = 8;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
export const HEADER_LENGTH = MAGIC.length + KEY_ID_LENGTH + IV_LENGTH;
export const INTEGRITY_MESSAGE = 'backup alterado o incompleto';

export class BackupIntegrityError extends Error {
  constructor() {
    super(INTEGRITY_MESSAGE);
    this.name = 'BackupIntegrityError';
  }
}

export class KeyMismatchError extends Error {
  constructor() {
    super('la clave no corresponde a este backup (keyId distinto)');
    this.name = 'KeyMismatchError';
  }
}

// 32 bytes en base64url. El mensaje nombra la variable, nunca el valor.
export const parseKey = (value: string | undefined): Buffer => {
  const key = value && /^[A-Za-z0-9_-]+$/.test(value) ? Buffer.from(value, 'base64url') : undefined;
  if (!key || key.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY inválida: se esperan 32 bytes en base64url');
  return key;
};

export const keyIdOf = (key: Buffer): string => createHash('sha256').update(key).digest('hex').slice(0, KEY_ID_LENGTH);

class EncryptStream extends Transform {
  private readonly cipher;
  private readonly header: Buffer;
  private headerSent = false;

  constructor(key: Buffer) {
    super();
    const iv = randomBytes(IV_LENGTH);
    this.header = Buffer.concat([MAGIC, Buffer.from(keyIdOf(key), 'ascii'), iv]);
    this.cipher = createCipheriv('aes-256-gcm', key, iv);
    this.cipher.setAAD(this.header);
  }

  private head(): Buffer[] {
    if (this.headerSent) return [];
    this.headerSent = true;
    return [this.header];
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    callback(null, Buffer.concat([...this.head(), this.cipher.update(chunk)]));
  }

  override _flush(callback: TransformCallback): void {
    callback(null, Buffer.concat([...this.head(), this.cipher.final(), this.cipher.getAuthTag()]));
  }
}

export const createEncryptStream = (key: Buffer): Transform => new EncryptStream(key);

const readExact = async (path: string, position: number, length: number): Promise<Buffer> => {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (bytesRead !== length) throw new BackupIntegrityError();
    return buffer;
  } finally {
    await handle.close();
  }
};

const readHeader = async (path: string): Promise<{ header: Buffer; keyId: string; iv: Buffer; size: number }> => {
  const { size } = await stat(path);
  if (size < HEADER_LENGTH + TAG_LENGTH) throw new BackupIntegrityError();
  const header = await readExact(path, 0, HEADER_LENGTH);
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupIntegrityError();
  const keyId = header.subarray(MAGIC.length, MAGIC.length + KEY_ID_LENGTH).toString('ascii');
  return { header, keyId, iv: header.subarray(HEADER_LENGTH - IV_LENGTH), size };
};

export const readKeyId = (path: string): Promise<string> => readHeader(path).then((h) => h.keyId);

// Descifra TODO a `destination` y verifica el tag GCM. Si falla (clave de otro keyId, archivo alterado o truncado) no
// deja nada en `destination`. El llamador no usa `destination` hasta que esta promesa resuelve.
export const decryptFile = async (source: string, destination: string, key: Buffer, signal?: AbortSignal): Promise<void> => {
  const { header, keyId, iv, size } = await readHeader(source);
  if (keyId !== keyIdOf(key)) throw new KeyMismatchError();
  const tag = await readExact(source, size - TAG_LENGTH, TAG_LENGTH);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const cipherLength = size - HEADER_LENGTH - TAG_LENGTH;
  const input =
    cipherLength === 0
      ? Readable.from([])
      : createReadStream(source, { start: HEADER_LENGTH, end: size - TAG_LENGTH - 1 });
  try {
    await pipeline(input, decipher, createWriteStream(destination, { mode: 0o600 }), signal ? { signal } : {});
  } catch (error) {
    await rm(destination, { force: true });
    if (signal?.aborted) throw error;
    throw new BackupIntegrityError();
  }
};
