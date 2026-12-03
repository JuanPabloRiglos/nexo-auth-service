import { it, expect, vi } from 'vitest';
import * as crypto from 'node:crypto';

vi.mock(import('node:crypto'), { spy: true });
const { generateCode, codeHmac, verifyCode } = await import('../../src/signup/code.ts');
const key = Buffer.alloc(32, 1);

it('AUT-15-AC1: conserva los ceros iniciales hasta completar seis dígitos', () => {
  vi.mocked(crypto.randomInt).mockImplementationOnce(() => 42);
  expect(generateCode()).toBe('000042');
});

it('AUT-15-AC1: liga el HMAC al email y a la interacción y compara en tiempo constante', () => {
  const hmac = codeHmac(key, 'uid', 'one@example.com', '012345');
  expect(hmac).toHaveLength(32);
  expect(codeHmac(key, 'other', 'one@example.com', '012345')).not.toEqual(hmac);
  expect(codeHmac(key, 'uid', 'two@example.com', '012345')).not.toEqual(hmac);
  expect(verifyCode(hmac, hmac)).toBe(true);
  expect(verifyCode(hmac, Buffer.alloc(32))).toBe(false);
  expect(crypto.timingSafeEqual).toHaveBeenCalledWith(hmac, hmac);
});
