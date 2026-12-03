import type { Mailer, MailMessage } from '../../src/mail/mailer.ts';

export type FakeMailer = Mailer & {
  sent: MailMessage[];
  clear: () => void;
};

export const createFakeMailer = (): FakeMailer => {
  const sent: MailMessage[] = [];
  return {
    sent,
    async send(message) {
      sent.push(message);
    },
    clear() {
      sent.length = 0;
    },
  };
};
