import { describe, it, expect, vi } from 'vitest';

import { createMailTransport, createSmtpMailer } from '../../src/mail/smtp-mailer.ts';

describe('createSmtpMailer', () => {
  it('AUT-14-AC3: arma el mensaje con from de config y to/subject/text sin loguear nada', async () => {
    const transport = createMailTransport({ jsonTransport: true });
    const sent = vi.spyOn(transport, 'sendMail');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

    try {
      const mailer = createSmtpMailer({
        url: 'smtp://127.0.0.1:1025',
        from: 'Nexo <no-reply@nexo.localhost>',
      }, transport);

      await mailer.send({
        to: 'persona@example.com',
        subject: 'Tu código',
        text: '123456',
      });

      expect(sent).toHaveBeenCalledTimes(1);
      const delivery = await sent.mock.results[0]?.value;
      expect(JSON.parse(delivery.message)).toMatchObject({
        from: { name: 'Nexo', address: 'no-reply@nexo.localhost' },
        to: [{ address: 'persona@example.com' }],
        subject: 'Tu código',
        text: '123456',
      });
      expect(logSpy).not.toHaveBeenCalled();
      expect(infoSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it('AUT-14-AC3: pasa to como objeto para evitar parseo de listas o nombres', async () => {
    const transport = createMailTransport({ jsonTransport: true });
    const sent = vi.spyOn(transport, 'sendMail');
    const mailer = createSmtpMailer({
      url: 'smtp://127.0.0.1:1025',
      from: 'Nexo <no-reply@nexo.localhost>',
    }, transport);

    await mailer.send({ to: 'a<victima@x.com>', subject: 'S', text: 'T' });
    await mailer.send({ to: 'x,victima@x.com', subject: 'S', text: 'T' });

    expect(sent).toHaveBeenCalledTimes(2);
    for (const result of sent.mock.results) {
      const msg = await result.value;
      const { to } = JSON.parse(msg.message) as { to: { name: string; address: string }[] };
      expect(msg.envelope.to).toBeInstanceOf(Array);
      expect(msg.envelope.to).not.toContain('victima@x.com');
      expect(to).toHaveLength(1);
      expect(to[0]?.name).toBe('');
      expect(to[0]?.address).not.toBe('victima@x.com');
    }
  });
});
