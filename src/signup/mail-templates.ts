import type { MailMessage } from '../mail/mailer.ts';

export const signupMessage = (to: string, app: string, code: string, accountExists: boolean): MailMessage => {
  const grouped = code.slice(0, 3) + ' ' + code.slice(3);
  if (accountExists) {
    return {
      to,
      subject: 'Tu código para entrar a ' + app + ' con Nexo',
      text: 'Ya tenés una cuenta Nexo con este email. Tu código para entrar a ' + app + ' es: ' + grouped +
        '. Vence en 10 minutos. Si no fuiste vos, ignorá este mail y no compartas el código.',
    };
  }
  return {
    to,
    subject: 'Tu código para crear tu cuenta Nexo',
    text: 'Tu código para crear tu cuenta Nexo y entrar a ' + app + ' es: ' + grouped +
      '. Vence en 10 minutos. Si no fuiste vos, ignorá este mail: nadie puede crear la cuenta sin el código.',
  };
};
