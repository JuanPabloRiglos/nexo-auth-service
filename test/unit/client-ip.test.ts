import { describe, expect, it } from 'vitest';

import { auditIp, ipKey } from '../../src/security/client-ip.ts';

describe('ipKey (AUT-8, D2)', () => {
  it('AUT-8-AC1: IPv4 va entera', () => {
    expect(ipKey('203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('203.0.113.8')).not.toBe(ipKey('203.0.113.7'));
  });

  it('AUT-8-AC1: IPv6 se agrupa por prefijo /64', () => {
    const a = ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    expect(ipKey('2001:db8:1:2::1')).toBe(a);
    expect(ipKey('2001:0db8:0001:0002:ffff:ffff:ffff:ffff')).toBe(a);
    expect(ipKey('2001:db8:1:3::1')).not.toBe(a);
  });

  it('AUT-8-AC1: IPv4 mapeada se trata como IPv4', () => {
    expect(ipKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('::ffff:cb00:7107')).toBe(ipKey('::ffff:203.0.113.7'));
  });

  it('AUT-8-AC1: ::1 y formas comprimidas se expanden', () => {
    expect(ipKey('::1')).toBe(ipKey('0:0:0:0::5'));
    expect(ipKey('::1')).not.toBe(ipKey('2001:db8::1'));
  });

  it('AUT-8-AC1: un valor que no es IP no tira (la clave es el texto)', () => {
    expect(() => ipKey('no-es-ip')).not.toThrow();
  });
});

describe('auditIp', () => {
  it('AUT-8-AC6: IPv4 mapeada sale como IPv4, IPv6 entera y sin zona', () => {
    expect(auditIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(auditIp('2001:db8::1')).toBe('2001:db8::1');
    expect(auditIp('fe80::1%eth0')).toBe('fe80::1');
    expect(auditIp('basura')).toBeNull();
  });
});
