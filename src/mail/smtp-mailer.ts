import nodemailer, { type SendMailOptions } from 'nodemailer';

import type { Mailer, MailMessage } from './mailer.ts';

export type SmtpMailerOptions = {
  url: string;
  from: string;
};

// Único módulo del servicio que importa `nodemailer` (AUT-14 D2).
export const createMailTransport = nodemailer.createTransport;

export const createSmtpMailer = (
  { url, from }: SmtpMailerOptions,
  transporter: { sendMail(message: SendMailOptions): Promise<unknown> } = createMailTransport(url),
): Mailer => {
  return {
    async send(message: MailMessage): Promise<void> {
      await transporter.sendMail({
        from,
        // Objeto en lugar de string: evita que nodemailer parsee listas/nombres (`a<b@c>`, `a,b@c`).
        to: { name: '', address: message.to },
        subject: message.subject,
        text: message.text,
        ...(message.html !== undefined ? { html: message.html } : {}),
      });
    },
  };
};
