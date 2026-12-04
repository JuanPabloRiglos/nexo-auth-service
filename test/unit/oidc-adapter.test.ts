import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { accountIdOf, hashId, toStoredPayload } from '../../src/oidc/adapter.ts';

describe('adapter de oidc-provider (T4)', () => {
  it('AUT-6-AC6: el id se guarda como SHA-256 de 32 bytes', () => {
    const hash = hashId('un-code-secreto');
    expect(hash).toHaveLength(32);
    expect(hash.equals(createHash('sha256').update('un-code-secreto').digest())).toBe(true);
  });

  it('AUT-6-AC6: jti fuera del payload guardado', () => {
    const stored = toStoredPayload('AuthorizationCode', { jti: 'el-code', accountId: 'u1', grantId: 'g1' });
    expect(stored).not.toHaveProperty('jti');
    expect(stored).toMatchObject({ accountId: 'u1', grantId: 'g1' });
  });

  it('AUT-6-AC6: session.cookie fuera del payload de Interaction (y solo de Interaction)', () => {
    const payload = { jti: 'uid', session: { accountId: 'u1', uid: 's1', cookie: 'cookie-de-sesion' } };
    const interaction = toStoredPayload('Interaction', payload);
    expect(JSON.stringify(interaction)).not.toContain('cookie-de-sesion');
    expect(interaction.session).toEqual({ accountId: 'u1', uid: 's1' });
    expect(payload.session.cookie).toBe('cookie-de-sesion'); // no muta el original
    expect(JSON.stringify(toStoredPayload('Session', payload))).toContain('cookie-de-sesion');
  });
});

describe('AUT-18 accountIdOf', () => {
  it('AUT-18-AC5: raíz, result.login y session; con cambio de cuenta gana result.login; sin cuenta null', () => {
    expect(accountIdOf({ accountId: 'r', session: { accountId: 's' } })).toBe('r');
    expect(accountIdOf({ session: { accountId: 'A' }, result: { login: { accountId: 'B' } } })).toBe('B');
    expect(accountIdOf({ session: { accountId: 'A' } })).toBe('A');
    expect(accountIdOf({ iss: 'x' })).toBeNull();
  });
});
