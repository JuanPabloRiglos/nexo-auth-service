import { describe, expect, it, vi } from 'vitest';

import { createAuthenticator } from '../../src/identity/authenticate.ts';
import * as passwordModule from '../../src/identity/password.ts';

vi.mock('../../src/identity/password.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/identity/password.ts')>();
  return { ...actual, hashPassword: vi.fn(actual.hashPassword), verifyPassword: vi.fn(actual.verifyPassword) };
});

const noUserDb = { query: async () => ({ rows: [] }) } as never;

describe('createAuthenticator (hash dummy, FR-04)', () => {
  it('AUT-6-AC5: si el hash dummy del arranque falla, el siguiente login lo recalcula y no da 500', async () => {
    vi.mocked(passwordModule.hashPassword).mockRejectedValueOnce(new Error('fallo transitorio'));
    const authenticate = createAuthenticator(noUserDb);
    // El primer login corre después del rechazo del arranque: tiene que recalcular, no heredar el error.
    await new Promise((resolve) => setTimeout(resolve, 20));
    vi.mocked(passwordModule.verifyPassword).mockClear();
    await expect(authenticate('nadie@example.com', 'una-clave-cualquiera-larga')).resolves.toEqual({
      ok: false,
      reason: 'unknown_email',
    });
    expect(vi.mocked(passwordModule.verifyPassword)).toHaveBeenCalledTimes(1);
    await expect(authenticate('nadie@example.com', 'otra-clave-cualquiera-larga')).resolves.toEqual({
      ok: false,
      reason: 'unknown_email',
    });
    expect(vi.mocked(passwordModule.hashPassword)).toHaveBeenCalledTimes(2); // arranque fallido + recálculo
  });
});
