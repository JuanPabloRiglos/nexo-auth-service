import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.ts';
import { configureAuditMirror, jsonLineAuditLogger, recordAuditEvent, type AuditEvent } from '../../src/audit/audit-events.ts';
import { captureLogs } from '../helpers/logs.ts';
import { buildTestConfig } from '../helpers/config.ts';

const fakeDb = { query: async () => ({ rows: [], rowCount: 1 }), on: () => undefined, end: async () => undefined } as never;

const event: AuditEvent = {
  action: 'app.owner_assigned',
  actorUserId: null,
  tenantId: '0198a0b2-0000-7000-8000-0000000000aa',
  requestId: 'req_abc',
  ip: '203.0.113.9',
  metadata: {
    emailHash: 'hash-secreto',
    clientId: 'mi-app',
    targetUserId: '0198a0b2-0000-7000-8000-0000000000bb',
    previousOwnerUserId: '0198a0b2-0000-7000-8000-0000000000cc',
    fields: ['name'],
    reason: 'bad_password',
    via: 'cli',
  },
};

afterEach(() => configureAuditMirror(undefined));

describe('AUT-31 D6: espejo de la auditoría en el log', () => {
  it('AUT-31-AC6: emite UNA línea `audit` con action e IDs y sin ip, emailHash ni el resto de la metadata', async () => {
    const logs = captureLogs();
    const app = buildApp(buildTestConfig(), { logStream: logs.stream, db: fakeDb });
    await app.ready();
    await recordAuditEvent(fakeDb, event);
    await app.close();
    const lines = logs.lines().filter((l) => l.msg === 'audit');
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toMatchObject({
      scope: 'audit',
      action: 'app.owner_assigned',
      actorUserId: null,
      tenantId: '0198a0b2-0000-7000-8000-0000000000aa',
      requestId: 'req_abc',
      targetUserId: '0198a0b2-0000-7000-8000-0000000000bb',
      clientId: 'mi-app',
      level: 30,
    });
    const raw = JSON.stringify(line);
    for (const forbidden of ['hash-secreto', '203.0.113.9', 'emailHash', 'previousOwnerUserId', 'bad_password', '"ip"', 'fields']) {
      expect(raw).not.toContain(forbidden);
    }
  });

  it('AUT-31-AC6: sin configurar el espejo no emite nada y el INSERT igual corre', async () => {
    let inserts = 0;
    await recordAuditEvent({ query: async () => { inserts++; return { rows: [], rowCount: 1 }; } } as never, event);
    expect(inserts).toBe(1);
  });

  it('AUT-31-AC6: el espejo sale antes del INSERT y un error de la base no lo evita', async () => {
    const order: string[] = [];
    configureAuditMirror({ info: () => void order.push('mirror') });
    await expect(
      recordAuditEvent({ query: async () => { order.push('insert'); throw new Error('boom'); } } as never, event),
    ).rejects.toThrow('boom');
    expect(order).toEqual(['mirror', 'insert']);
  });

  it('el logger de los CLIs escribe una línea JSON', () => {
    let out = '';
    jsonLineAuditLogger((line) => void (out += line)).info({ scope: 'audit', action: 'auth.logout' }, 'audit');
    expect(JSON.parse(out)).toMatchObject({ level: 30, scope: 'audit', action: 'auth.logout', msg: 'audit' });
    expect(out.endsWith('\n')).toBe(true);
  });
});
