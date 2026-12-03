import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

export const generateCode = (): string => randomInt(0, 1_000_000).toString().padStart(6, '0');

export const codeHmac = (key: Buffer, interactionUid: string, email: string, code: string): Buffer =>
  createHmac('sha256', key).update(interactionUid + '\0' + email + '\0' + code).digest();

export const verifyCode = (expected: Buffer, actual: Buffer): boolean => timingSafeEqual(expected, actual);
