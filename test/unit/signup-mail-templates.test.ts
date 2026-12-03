import { it, expect } from 'vitest';
import { signupMessage } from '../../src/signup/mail-templates.ts';

it.each([false, true])('AUT-15-AC1: template existente=%s con app y código solo en el texto', (exists) => {
  const msg = signupMessage('a@example.com', 'Brújula', '012345', exists);
  expect(msg.to).toBe('a@example.com');
  expect(msg.subject).toBe(exists ? 'Tu código para entrar a Brújula con Nexo' : 'Tu código para crear tu cuenta Nexo');
  expect(msg.subject).not.toMatch(/012\s?345/);
  expect(msg.text).toContain('012 345');
  expect(msg.text).toContain('Brújula');
});
