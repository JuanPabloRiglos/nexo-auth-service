import { describe, it, expect, vi } from 'vitest';

import { createGuardedMailer } from '../../src/mail/guarded-mailer.ts';
import { isDeliverable, type RecipientPolicy } from '../../src/mail/recipient-policy.ts';
import { createFakeMailer } from '../helpers/fake-mailer.ts';

const sandbox = (allowed: string[] = []): RecipientPolicy => ({ delivery: 'sandbox', allowed });

describe('isDeliverable (guard de correo, FR-10)', () => {
  it('AUT-30-AC5: en sandbox, una persona real no se entrega', () => {
    expect(isDeliverable('persona@gmail.com', sandbox())).toBe(false);
  });

  it('AUT-30-AC5: dominios reservados se entregan en sandbox', () => {
    for (const to of ['ana@ejemplo.test', 'x@example.com', 'y@example.net', 'z@mail.example.org', 'a@foo.example', 'a@x.invalid', 'a@nexo.localhost', 'a@localhost']) {
      expect(isDeliverable(to, sandbox()), to).toBe(true);
    }
  });

  it('AUT-30-AC5: parecidos a un reservado no pasan (sin el punto)', () => {
    for (const to of ['a@notexample.com', 'a@example.com.evil.io', 'a@mytest', 'a@evil-example.org']) {
      expect(isDeliverable(to, sandbox()), to).toBe(false);
    }
  });

  it('AUT-30-AC5: MAIL_ALLOWED_RECIPIENTS: exacto y dominio completo o subdominio, sin endsWith a secas', () => {
    const policy = sandbox(['bea@empresa.com', '@equipo.com']);
    expect(isDeliverable('bea@empresa.com', policy)).toBe(true);
    expect(isDeliverable('BEA@Empresa.COM', policy)).toBe(true);
    expect(isDeliverable('otra@empresa.com', policy)).toBe(false);
    expect(isDeliverable('z@equipo.com', policy)).toBe(true);
    expect(isDeliverable('z@mx.equipo.com', policy)).toBe(true);
    expect(isDeliverable('z@otroequipo.com', policy)).toBe(false);
  });

  it('AUT-30-AC5: una dirección con listas o caracteres de control no se entrega aunque termine en un dominio permitido', () => {
    const policy = sandbox(['@equipo.com']);
    for (const to of ['victima@gmail.com,ana@equipo.com', 'a@b.com\r\nbcc:x@equipo.com', 'a<v@x.com>@equipo.com', 'sin-arroba', '@equipo.com', 'a@']) {
      expect(isDeliverable(to, policy), to).toBe(false);
    }
  });

  it('AUT-30-AC5: en live se entrega todo', () => {
    expect(isDeliverable('persona@gmail.com', { delivery: 'live', allowed: [] })).toBe(true);
  });
});

describe('createGuardedMailer', () => {
  it('AUT-30-AC5: sandbox + persona real: el Mailer interno no se llama, send resuelve y el log no trae la dirección', async () => {
    const inner = createFakeMailer();
    const log = { info: vi.fn() };
    const guarded = createGuardedMailer(inner, sandbox(), log);
    await expect(guarded.send({ to: 'persona@gmail.com', subject: 'S', text: 'T' })).resolves.toBeUndefined();
    expect(inner.sent).toEqual([]);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]?.[1]).toBe('mail.suppressed');
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('persona');
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('gmail');
  });

  it('AUT-30-AC5: sandbox + destinatario reservado o permitido: se entrega', async () => {
    const inner = createFakeMailer();
    const guarded = createGuardedMailer(inner, sandbox(['bea@empresa.com']), { info: vi.fn() });
    await guarded.send({ to: 'ana@ejemplo.test', subject: 'S', text: 'T' });
    await guarded.send({ to: 'bea@empresa.com', subject: 'S', text: 'T' });
    expect(inner.sent.map((m) => m.to)).toEqual(['ana@ejemplo.test', 'bea@empresa.com']);
  });
});
