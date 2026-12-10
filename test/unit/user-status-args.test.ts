import { describe, expect, it } from 'vitest';

import { classifyTarget } from '../../src/cli/user-status.ts';

describe('argumento email|userId de los comandos de usuario (AUT-31 D7c)', () => {
  it('AUT-31-AC7: un UUID se busca por users.id', () => {
    expect(classifyTarget('0198a0b2-0000-7000-8000-000000000001')).toEqual({
      by: 'id',
      value: '0198a0b2-0000-7000-8000-000000000001',
    });
    expect(classifyTarget('0198A0B2-0000-7000-8000-000000000001')).toEqual({
      by: 'id',
      value: '0198a0b2-0000-7000-8000-000000000001',
    });
  });
  it('AUT-31-AC7: todo lo demás es un email y se normaliza', () => {
    expect(classifyTarget('Persona@Example.com')).toEqual({ by: 'email', value: 'persona@example.com' });
    expect(classifyTarget('0198a0b2-0000-7000-8000')).toEqual({ by: 'email', value: '0198a0b2-0000-7000-8000' });
  });
});
