import { normalizeEmail } from '../identity/email.ts';

const ADDR = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]+$/;

export const signupEmail = (rawEmail: string): string | undefined => {
  if (Array.from(rawEmail).some((char) => char.charCodeAt(0) <= 0x1f || char.charCodeAt(0) === 0x7f)) {
    return undefined;
  }
  const email = normalizeEmail(rawEmail);
  return Array.from(email).length <= 254 && ADDR.test(email) ? email : undefined;
};

// Política de contraseña (FR-04): 15 a 128 caracteres y distinta de cualquiera de los emails de la persona. La comparten
// el registro y la recuperación (AUT-29).
export const passwordCodes = (password: string, emails: readonly string[]): string[] => {
  const codes: string[] = [];
  const length = Array.from(password).length;
  if (length < 15) codes.push('PASSWORD_TOO_SHORT');
  if (length > 128) codes.push('PASSWORD_TOO_LONG');
  if (emails.includes(normalizeEmail(password))) codes.push('PASSWORD_EQUALS_EMAIL');
  return codes;
};

export const profileDetails = (name: string, password: string, email: string) => {
  const details: { field: 'name' | 'password'; code: string }[] = [];
  const nameLength = Array.from(name.trim()).length;

  if (nameLength === 0) details.push({ field: 'name', code: 'NAME_REQUIRED' });
  if (nameLength > 80) details.push({ field: 'name', code: 'NAME_TOO_LONG' });
  for (const code of passwordCodes(password, [email])) details.push({ field: 'password', code });
  return details;
};
