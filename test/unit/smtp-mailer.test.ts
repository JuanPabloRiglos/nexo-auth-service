import { describe, it, expect, vi } from 'vitest';

import { buildSmtpTransportOptions, createMailTransport, createSmtpMailer } from '../../src/mail/smtp-mailer.ts';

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

describe('buildSmtpTransportOptions (AUT-30 D7)', () => {
  const TIMEOUT = 7000;

  it('AUT-30-AC5: smtps -> secure true, TLS >= 1.2 y los tres timeouts', () => {
    const options = buildSmtpTransportOptions({ url: 'smtps://usr:p%40ss@mail.ejemplo.com:465', delivery: 'live', timeoutMs: TIMEOUT });
    expect(options).toMatchObject({
      host: 'mail.ejemplo.com', port: 465, secure: true, requireTLS: false,
      auth: { user: 'usr', pass: 'p@ss' },
      tls: { minVersion: 'TLSv1.2' },
      connectionTimeout: TIMEOUT, greetingTimeout: TIMEOUT, socketTimeout: TIMEOUT,
    });
    expect(options.tls).not.toHaveProperty('rejectUnauthorized');
  });

  it('AUT-30-AC5: smtp en live -> requireTLS true; en sandbox -> false', () => {
    const live = buildSmtpTransportOptions({ url: 'smtp://u:p@mail.ejemplo.com:587', delivery: 'live', timeoutMs: TIMEOUT });
    expect(live).toMatchObject({ secure: false, requireTLS: true, port: 587, tls: { minVersion: 'TLSv1.2' } });
    const sandbox = buildSmtpTransportOptions({ url: 'smtp://mail:1025', delivery: 'sandbox', timeoutMs: TIMEOUT });
    expect(sandbox).toMatchObject({ host: 'mail', port: 1025, secure: false, requireTLS: false, connectionTimeout: TIMEOUT });
    expect(sandbox.auth).toBeUndefined();
  });
});
