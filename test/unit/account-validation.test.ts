import { describe, expect, it } from 'vitest';

import { validateAppInput } from '../../src/account/validation.ts';

const base = {
  name: 'Brújula',
  homeUrl: 'https://brujula.example.com',
  redirectUri: 'https://brujula.example.com/api/cb',
  postLogoutRedirectUri: null as string | null,
  acceptsNewPeople: true,
};
const run = (patch: Record<string, unknown>) => validateAppInput({ ...base, ...patch });
const detailsOf = (patch: Record<string, unknown>) => {
  const r = run(patch);
  return r.ok ? undefined : r.details;
};

describe('AUT-24 validateAppInput', () => {
  it('AUT-24-AC1: acepta https, http://localhost y una query propia, y devuelve url.href normalizado', () => {
    for (const uri of ['https://a.example.com/cb', 'http://localhost:5173/api/cb', 'https://a.example.com/cb?x=1&y=2']) {
      const r = run({ redirectUri: uri });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value.redirectUri).toBe(new URL(uri).href);
    }
    const r = run({ homeUrl: 'https://Brujula.Example.com' });
    expect(r.ok && r.value.homeUrl).toBe('https://brujula.example.com/');
  });

  it('AUT-24-AC1: http fuera de localhost -> HTTPS_REQUIRED (también 127.0.0.1)', () => {
    expect(detailsOf({ redirectUri: 'http://a.example.com/cb' })).toEqual([{ field: 'redirectUri', code: 'HTTPS_REQUIRED' }]);
    expect(detailsOf({ redirectUri: 'http://127.0.0.1/cb' })).toEqual([{ field: 'redirectUri', code: 'HTTPS_REQUIRED' }]);
  });

  it('AUT-24-AC1: fragmento, credenciales, esquema ajeno, espacios y más de 2048 -> INVALID_URL', () => {
    const tooLong = 'https://a.example.com/' + 'a'.repeat(2049 - 'https://a.example.com/'.length);
    expect(tooLong).toHaveLength(2049);
    for (const uri of ['https://a.example.com/#x', 'https://a.example.com/#', 'https://u:p@a.example.com/', 'javascript:alert(1)',
      'https://a .com', 'ftp://a.example.com/', 'no es una url', tooLong, ' https://a.example.com/']) {
      expect(detailsOf({ redirectUri: uri }), uri).toEqual([{ field: 'redirectUri', code: 'INVALID_URL' }]);
    }
    expect(detailsOf({ homeUrl: 'https://a.example.com/#x' })).toEqual([{ field: 'homeUrl', code: 'INVALID_URL' }]);
  });

  it('AUT-24-AC1: la normalizada que supera 2048 también es INVALID_URL', () => {
    // Cada 'ü' del path ocupa 1 carácter crudo y 6 al normalizarse (%C3%BC).
    const raw = 'https://a.example.com/' + 'ü'.repeat(600);
    expect(raw.length).toBeLessThanOrEqual(2048);
    expect(new URL(raw).href.length).toBeGreaterThan(2048);
    expect(detailsOf({ redirectUri: raw })).toEqual([{ field: 'redirectUri', code: 'INVALID_URL' }]);
  });

  it('AUT-24-AC1: URL vacía o ausente -> REQUIRED (la de salir no)', () => {
    expect(detailsOf({ homeUrl: '', redirectUri: undefined })).toEqual([
      { field: 'homeUrl', code: 'REQUIRED' }, { field: 'redirectUri', code: 'REQUIRED' },
    ]);
    expect(run({ postLogoutRedirectUri: undefined }).ok).toBe(true);
  });

  it('AUT-24-AC1: nombre vacío o de espacios -> REQUIRED; de 61 -> TOO_LONG; con salto -> INVALID', () => {
    for (const name of ['', '   ', undefined]) expect(detailsOf({ name })).toEqual([{ field: 'name', code: 'REQUIRED' }]);
    expect(detailsOf({ name: 'a'.repeat(61) })).toEqual([{ field: 'name', code: 'TOO_LONG' }]);
    expect(run({ name: 'a'.repeat(60) }).ok).toBe(true);
    expect(run({ name: '😀'.repeat(60) }).ok).toBe(true);
    expect(detailsOf({ name: 'Mi\napp' })).toEqual([{ field: 'name', code: 'INVALID' }]);
    expect(detailsOf({ name: 'Mi\u0000app' })).toEqual([{ field: 'name', code: 'INVALID' }]);
    expect(detailsOf({ name: 'app\n' })).toEqual([{ field: 'name', code: 'INVALID' }]);
    for (const name of ['Mi‮app', 'Mi​app', 'Miapp', '​app']) {
      expect(detailsOf({ name }), JSON.stringify(name)).toEqual([{ field: 'name', code: 'INVALID' }]);
    }
    const r = run({ name: '  Brújula  ' });
    expect(r.ok && r.value.name).toBe('Brújula');
  });

  it('AUT-24-AC1: postLogoutRedirectUri null o "" -> la homeUrl normalizada; una URL se valida igual', () => {
    for (const v of [null, '']) {
      const r = run({ postLogoutRedirectUri: v });
      expect(r.ok && r.value.postLogoutRedirectUri).toBe('https://brujula.example.com/');
    }
    expect(detailsOf({ postLogoutRedirectUri: 'http://x.example.com/' })).toEqual([{ field: 'postLogoutRedirectUri', code: 'HTTPS_REQUIRED' }]);
  });

  it('AUT-24-AC5: un detalle por campo y en el orden de los campos; un campo extra falla sin detalles', () => {
    expect(detailsOf({ name: '', redirectUri: 'http://x.example.com/cb' })).toEqual([
      { field: 'name', code: 'REQUIRED' }, { field: 'redirectUri', code: 'HTTPS_REQUIRED' },
    ]);
    const extra = run({ x: 1 });
    expect(extra).toEqual({ ok: false, details: [] });
    expect(validateAppInput([1])).toEqual({ ok: false, details: [] });
  });
});
