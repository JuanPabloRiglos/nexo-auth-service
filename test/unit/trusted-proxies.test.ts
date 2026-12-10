import { describe, expect, it } from 'vitest';

import { parseTrustedProxies } from '../../src/security/trusted-proxies.ts';

const ok = (value: string) => {
  const result = parseTrustedProxies(value);
  if ('error' in result) throw new Error(`se esperaba una lista válida: ${result.error}`);
  return result.matcher;
};

describe('parseTrustedProxies (AUTH-013 d2)', () => {
  it('AUT-13-AC1: IPs sueltas y CIDR; confía en lo que está dentro y en nada más', () => {
    const trusted = ok('172.29.10.10, 10.1.0.0/16, 2001:db8:1::/48, ::1');
    expect(trusted('172.29.10.10')).toBe(true);
    expect(trusted('172.29.10.11')).toBe(false);
    expect(trusted('10.1.200.3')).toBe(true);
    expect(trusted('10.2.0.1')).toBe(false);
    expect(trusted('2001:db8:1:ffff::1')).toBe(true);
    expect(trusted('2001:db8:2::1')).toBe(false);
    expect(trusted('::1')).toBe(true);
    expect(trusted('not-an-ip')).toBe(false);
  });

  it('AUT-13-AC1: la IPv4 mapeada (::ffff:a.b.c.d) se normaliza antes de consultar', () => {
    const trusted = ok('172.29.10.10');
    expect(trusted('::ffff:172.29.10.10')).toBe(true);
    expect(trusted('::FFFF:172.29.10.10')).toBe(true);
    expect(trusted('::ffff:172.29.10.11')).toBe(false);
  });

  it('AUT-13-AC1: una dirección undefined o vacía no es confiable', () => {
    const trusted = ok('127.0.0.1,::1');
    expect(trusted(undefined)).toBe(false);
    expect(trusted('')).toBe(false);
  });

  it('AUT-13-AC1: rechaza vacío, nombres, comodines y prefijos demasiado anchos, sin citar el valor', () => {
    const bad = ['', ' ', ',', '172.29.10.10,', 'caddy', 'caddy.internal', '0.0.0.0/0', '::/0', '10.0.0.0/8',
      '10.0.0.0/15', '2001:db8::/32', '10.0.0.0/33', '10.0.0.0/x', '10.0.0.0/', '300.1.1.1', '10.0.0.1/16/16'];
    for (const value of bad) {
      const result = parseTrustedProxies(value);
      expect('error' in result, `"${value}"`).toBe(true);
      if ('error' in result) {
        for (const piece of value.split(',').map((s) => s.trim()).filter((s) => s.length > 3)) {
          expect(result.error).not.toContain(piece);
        }
      }
    }
  });

  it('AUT-13-AC1: el límite exacto (/16 y /48) es válido', () => {
    expect('error' in parseTrustedProxies('10.0.0.0/16')).toBe(false);
    expect('error' in parseTrustedProxies('2001:db8::/48')).toBe(false);
  });
});
