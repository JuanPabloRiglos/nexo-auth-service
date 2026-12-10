import nodemailer, { type SendMailOptions } from 'nodemailer';

import type { Mailer, MailMessage } from './mailer.ts';

export type SmtpMailerOptions = {
  url: string;
  from: string;
  // AUT-30 D7: en `live`, `smtp:` exige STARTTLS. Fuera de `live` (Mailpit, desarrollo) no.
  delivery?: 'sandbox' | 'live';
  timeoutMs?: number;
};

export type SmtpTransportOptions = {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  auth?: { user: string; pass: string };
  tls: { minVersion: 'TLSv1.2' };
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
};

const DEFAULT_TIMEOUT_MS = 5000;

// AUT-30 D7: el transporte se arma explícito (no se le pasa la URL a nodemailer): "producción exige TLS" se cumple acá y
// no solo en la URL. Nunca `rejectUnauthorized: false`. `loadConfig` ya validó la URL (y en `live`, las credenciales).
export const buildSmtpTransportOptions = (
  { url, delivery = 'sandbox', timeoutMs = DEFAULT_TIMEOUT_MS }: Pick<SmtpMailerOptions, 'url' | 'delivery' | 'timeoutMs'>,
): SmtpTransportOptions => {
  const parsed = new URL(url);
  const secure = parsed.protocol === 'smtps:';
  const user = decodeURIComponent(parsed.username);
  const pass = decodeURIComponent(parsed.password);
  return {
    host: parsed.hostname.replace(/^\[|\]$/g, ''),
    port: parsed.port === '' ? (secure ? 465 : 25) : Number(parsed.port),
    secure,
    requireTLS: delivery === 'live' && !secure,
    ...(user !== '' ? { auth: { user, pass } } : {}),
    tls: { minVersion: 'TLSv1.2' },
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
  };
};

// Único módulo del servicio que importa `nodemailer` (AUT-14 D2).
export const createMailTransport = nodemailer.createTransport;

export const createSmtpMailer = (
  { url, from, delivery, timeoutMs }: SmtpMailerOptions,
  transporter: { sendMail(message: SendMailOptions): Promise<unknown> } = createMailTransport(
    buildSmtpTransportOptions({
      url,
      ...(delivery !== undefined ? { delivery } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }),
  ),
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
