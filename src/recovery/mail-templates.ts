import type { MailMessage } from '../mail/mailer.ts';

// AUT-29: texto plano, como el registro. El link lleva el token en el fragmento (`#t=`): el navegador no lo manda al
// servidor, así no queda en logs del edge, del Portal ni en el `Referer`.
export const recoveryLink = (issuerOrigin: string, token: string): string =>
  `${issuerOrigin}/recuperar/nueva#t=${token}`;

export const recoveryRequestMessage = (to: string, link: string): MailMessage => ({
  to,
  subject: 'Recuperá tu contraseña de NEXO',
  text:
    `Pediste cambiar tu contraseña de NEXO. Para elegir una nueva, abrí este link: ${link}. ` +
    'Vence en 30 minutos y sirve una sola vez. Si no lo pediste, ignorá este mail: tu contraseña no cambia.',
});

export const recoveryCompletedMessage = (to: string): MailMessage => ({
  to,
  subject: 'Tu contraseña de NEXO cambió',
  text:
    'Tu contraseña de NEXO cambió y cerramos tus sesiones abiertas en todas las apps. Si no fuiste vos, pedí una ' +
    'contraseña nueva desde «Olvidé mi contraseña» en la pantalla de ingreso y revisá la seguridad de tu correo.',
});
