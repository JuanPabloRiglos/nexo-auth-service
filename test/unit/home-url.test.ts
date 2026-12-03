import { describe, expect, it } from 'vitest';

import { parseHomeUrl } from '../../src/access/home-url.ts';

describe('parseHomeUrl (AUT-7 D3)', () => {
  it.each([
    ['https://brujula.example.com/', 'https://brujula.example.com/'],
    ['http://localhost:5173/', 'http://localhost:5173/'],
    ['http://127.0.0.1:5173/', 'http://127.0.0.1:5173/'],
    ['http://brujula.localhost/', 'http://brujula.localhost/'],
    ['https://brujula.example.com/inicio?x=1', 'https://brujula.example.com/inicio?x=1'],
  ])('AUT-7-AC1: acepta %s', (input, expected) => {
    expect(parseHomeUrl(input)).toBe(expected);
  });

  it('AUT-7-AC1: normaliza esquema y host a minúsculas y agrega la barra (href)', () => {
    expect(parseHomeUrl('HTTPS://X.com')).toBe('https://x.com/');
    expect(parseHomeUrl('HTTPS://X.com/')).toBe('https://x.com/');
  });

  it.each([
    ['http a un host público', 'http://brujula.example.com/'],
    ['http a un host que termina en localhost sin punto', 'http://evillocalhost/'],
    ['http a un subdominio de localhost como sufijo falso', 'http://localhost.evil.com/'],
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/html,hola'],
    ['credenciales', 'https://u:p@x.com/'],
    ['usuario sin password', 'https://u@x.com/'],
    ['fragment', 'https://x.com/#a'],
    ['fragment vacío', 'https://x.com/#'],
    ['relativa', '/inicio'],
    ['sin esquema', 'brujula.example.com'],
    ['vacía', ''],
    ['con espacios', 'https://x.com/a b'],
    ['espacio al borde', ' https://x.com/'],
    ['con tab', 'https://x.com/\tb'],
    ['con salto de línea', 'https://x.com/\nb'],
    ['con carácter de control', 'https://x.com/\u0001'],
    ['con DEL', 'https://x.com/\u007f'],
  ])('AUT-7-AC1: rechaza %s', (_name, input) => {
    expect(parseHomeUrl(input)).toBeNull();
  });

  it('AUT-7-AC1: rechaza una URL de más de 2048 caracteres y acepta una de exactamente 2048', () => {
    const base = 'https://x.com/';
    expect(parseHomeUrl(base + 'a'.repeat(2048 - base.length))).not.toBeNull();
    expect(parseHomeUrl(base + 'a'.repeat(2049 - base.length))).toBeNull();
  });

  it('AUT-7-AC1: un valor que no es string da null', () => {
    expect(parseHomeUrl(null as unknown as string)).toBeNull();
    expect(parseHomeUrl(undefined as unknown as string)).toBeNull();
  });
});
