import { expect, it } from 'vitest';

import { recoveryCompletedMessage, recoveryLink, recoveryRequestMessage } from '../../src/recovery/mail-templates.ts';

const TOKEN = 'A'.repeat(43);

it('AUT-29-AC2: el link lleva el token en el fragmento y el origen que se le pasa', () => {
  expect(recoveryLink('https://auth.nexo.example', TOKEN)).toBe(`https://auth.nexo.example/recuperar/nueva#t=${TOKEN}`);
});

it('AUT-29-AC2: el mail del pedido trae asunto, link, vencimiento y aviso, en texto plano', () => {
  const link = recoveryLink('https://auth.nexo.example', TOKEN);
  const mail = recoveryRequestMessage('ana@example.com', link);
  expect(mail).toEqual({
    to: 'ana@example.com',
    subject: 'Recuperá tu contraseña de NEXO',
    text: `Pediste cambiar tu contraseña de NEXO. Para elegir una nueva, abrí este link: ${link}. Vence en 30 minutos y sirve una sola vez. Si no lo pediste, ignorá este mail: tu contraseña no cambia.`,
  });
  expect(mail).not.toHaveProperty('html');
});

it('AUT-29-AC6: el mail de confirmación avisa del cierre de sesiones y no trae link ni token', () => {
  const mail = recoveryCompletedMessage('ana@example.com');
  expect(mail.subject).toBe('Tu contraseña de NEXO cambió');
  expect(mail.text).toContain('cerramos tus sesiones abiertas en todas las apps');
  expect(mail.text).toContain('«Olvidé mi contraseña»');
  expect(mail.text).not.toMatch(/https?:/);
});
