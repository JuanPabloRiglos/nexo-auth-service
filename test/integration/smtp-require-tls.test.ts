import { createServer, type Server } from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';

import { createSmtpMailer } from '../../src/mail/smtp-mailer.ts';

// SMTP mínimo que NO ofrece STARTTLS (como Mailpit): saluda, contesta EHLO sin extensiones y acepta todo lo demás.
const startPlainSmtp = async (): Promise<{ port: number; commands: string[]; server: Server }> => {
  const commands: string[] = [];
  const server = createServer((socket) => {
    socket.write('220 fake ESMTP\r\n');
    let inData = false;
    socket.on('data', (chunk) => {
      for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
        if (inData) {
          if (line === '.') { inData = false; socket.write('250 queued\r\n'); }
          continue;
        }
        commands.push(line.split(' ')[0]?.toUpperCase() ?? '');
        if (/^EHLO/i.test(line)) socket.write('250 fake\r\n');
        else if (/^DATA/i.test(line)) { inData = true; socket.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return { port: (server.address() as { port: number }).port, commands, server };
};

describe('transporte SMTP contra un servidor sin STARTTLS', () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((ok) => (server ? server.close(() => ok()) : ok())));

  it('AUT-30-AC5: en live, smtp: exige STARTTLS y rechaza el envío (no manda el mensaje en claro)', async () => {
    const fake = await startPlainSmtp();
    server = fake.server;
    const mailer = createSmtpMailer({ url: `smtp://u:p@127.0.0.1:${fake.port}`, from: 'Nexo <no-reply@nexo.com.ar>', delivery: 'live', timeoutMs: 3000 });
    await expect(mailer.send({ to: 'x@example.com', subject: 'S', text: 'T' })).rejects.toThrow();
    expect(fake.commands).not.toContain('DATA');
  });

  it('AUT-30-AC5: en sandbox, el mismo servidor recibe el mensaje', async () => {
    const fake = await startPlainSmtp();
    server = fake.server;
    const mailer = createSmtpMailer({ url: `smtp://127.0.0.1:${fake.port}`, from: 'Nexo <no-reply@nexo.localhost>', delivery: 'sandbox', timeoutMs: 3000 });
    await expect(mailer.send({ to: 'x@example.com', subject: 'S', text: 'T' })).resolves.toBeUndefined();
    expect(fake.commands).toContain('DATA');
  });
});
