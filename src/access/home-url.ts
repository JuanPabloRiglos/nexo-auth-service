// AUT-7 D3: URL pública de la portada de una app ("Volver a {App}"). Función pura; el CHECK de la
// base es solo la primera barrera (`applications_home_url_check`), la regla fina vive acá y se
// aplica en el seed y otra vez en el GET de la interacción (una fila cargada a mano puede pasar
// el CHECK sin pasar esta regla).
const MAX_LENGTH = 2048;
// Espacios, controles C0 y DEL: `new URL` los recorta o los codifica en silencio.
// eslint-disable-next-line no-control-regex -- intencional: se rechazan los controles C0 y DEL
const FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f]/u;

const isLocalHost = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname.endsWith('.localhost');

// Devuelve `url.href` normalizado o `null`. `https:` siempre; `http:` solo a loopback.
export const parseHomeUrl = (value: unknown): string | null => {
  if (typeof value !== 'string' || value === '' || value.length > MAX_LENGTH) return null;
  // `new URL('https://x.com/#').hash` es '': el '#' se rechaza sobre el valor crudo.
  if (value.includes('#') || FORBIDDEN_CHARS.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  if (url.protocol === 'http:' && !isLocalHost(url.hostname)) return null;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // La forma normalizada también tiene que respetar el tope (el host puede crecer al normalizar).
  return url.href.length <= MAX_LENGTH ? url.href : null;
};
