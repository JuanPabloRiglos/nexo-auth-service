import { normalizeEmail } from '../identity/email.ts';

const ADDR = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]+$/;

export const signupEmail = (rawEmail: string): string | undefined => {
  if (Array.from(rawEmail).some((char) => char.charCodeAt(0) <= 0x1f || char.charCodeAt(0) === 0x7f)) {
    return undefined;
  }
  const email = normalizeEmail(rawEmail);
  return Array.from(email).length <= 254 && ADDR.test(email) ? email : undefined;
};

export const profileDetails = (name: string, password: string, email: string) => {
  const details: { field: 'name' | 'password'; code: string }[] = [];
  const nameLength = Array.from(name.trim()).length;
  const passwordLength = Array.from(password).length;

  if (nameLength === 0) details.push({ field: 'name', code: 'NAME_REQUIRED' });
  if (nameLength > 80) details.push({ field: 'name', code: 'NAME_TOO_LONG' });
  if (passwordLength < 15) details.push({ field: 'password', code: 'PASSWORD_TOO_SHORT' });
  if (passwordLength > 128) details.push({ field: 'password', code: 'PASSWORD_TOO_LONG' });
  if (normalizeEmail(password) === email) details.push({ field: 'password', code: 'PASSWORD_EQUALS_EMAIL' });
  return details;
};
