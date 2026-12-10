import type { Mailer } from './mailer.ts';
import { isDeliverable, type RecipientPolicy } from './recipient-policy.ts';

type SuppressionLog = { info(obj: object, msg: string): void };

// AUT-30 D6: lo que la política no deja entregar NO se envía, `send` resuelve igual (el flujo y la respuesta no cambian) y
// queda `mail.suppressed` sin la dirección (es un dato personal).
export const createGuardedMailer = (inner: Mailer, policy: RecipientPolicy, log: SuppressionLog): Mailer => ({
  async send(message) {
    if (!isDeliverable(message.to, policy)) {
      log.info({}, 'mail.suppressed');
      return;
    }
    await inner.send(message);
  },
});
