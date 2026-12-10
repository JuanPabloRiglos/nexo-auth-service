// AUT-24 D1: validación pura del alta de una app de la consola. `validateAppPatch` (AUT-25, editar) comparte `parseConsoleUrl`. Sin IO: se prueba con unit.
export type AppInputField = 'name' | 'homeUrl' | 'redirectUri' | 'postLogoutRedirectUri';
export type AppInputCode = 'REQUIRED' | 'TOO_LONG' | 'INVALID' | 'INVALID_URL' | 'HTTPS_REQUIRED';
export type AppInputDetail = { field: AppInputField; code: AppInputCode };

export type AppInput = {
  name: string;
  homeUrl: string;
  redirectUri: string;
  // Siempre una URL: sin dato, la `homeUrl` normalizada.
  postLogoutRedirectUri: string;
  acceptsNewPeople: boolean;
};

export type AppInputResult = { ok: true; value: AppInput } | { ok: false; details: AppInputDetail[] };

const NAME_MAX = 60;
const URL_MAX = 2048;
const KNOWN_KEYS = new Set(['name', 'homeUrl', 'redirectUri', 'postLogoutRedirectUri', 'acceptsNewPeople']);
// Controles (C0, DEL y C1: incluye saltos de línea y tabs) y caracteres de formato invisibles (U+200B, U+202E, ...).
const CONTROLS = /[\p{Cc}\p{Cf}]/u;
// Espacios (Unicode) y controles: `new URL` los recorta o los codifica en silencio.
// eslint-disable-next-line no-control-regex -- intencional
const URL_FORBIDDEN = /[\s\u0000-\u001f\u007f]/u;

type Parsed<T> = { ok: true; value: T } | { ok: false; code: AppInputCode };

const parseName = (raw: unknown): Parsed<string> => {
  if (raw === undefined || raw === null) return { ok: false, code: 'REQUIRED' };
  if (typeof raw !== 'string') return { ok: false, code: 'INVALID' };
  if (CONTROLS.test(raw)) return { ok: false, code: 'INVALID' };
  const name = raw.trim();
  if (name === '') return { ok: false, code: 'REQUIRED' };
  if (Array.from(name).length > NAME_MAX) return { ok: false, code: 'TOO_LONG' };
  return { ok: true, value: name };
};

// Devuelve `url.href` normalizado. `https:` siempre; `http:` solo a `localhost` (ni 127.0.0.1 ni `*.localhost`).
export const parseConsoleUrl = (raw: unknown): Parsed<string> => {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: false, code: 'REQUIRED' };
  }
  if (typeof raw !== 'string' || raw.length > URL_MAX) return { ok: false, code: 'INVALID_URL' };
  // `new URL('https://x.com/#').hash` es '': el '#' se rechaza sobre el valor crudo.
  if (raw.includes('#') || URL_FORBIDDEN.test(raw)) return { ok: false, code: 'INVALID_URL' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, code: 'INVALID_URL' };
  }
  if (url.username !== '' || url.password !== '') return { ok: false, code: 'INVALID_URL' };
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, code: 'INVALID_URL' };
  if (url.protocol === 'http:' && url.hostname !== 'localhost') return { ok: false, code: 'HTTPS_REQUIRED' };
  // La forma normalizada también tiene que respetar el tope (el host o el path pueden crecer al normalizar).
  if (url.href.length > URL_MAX) return { ok: false, code: 'INVALID_URL' };
  return { ok: true, value: url.href };
};

export const validateAppInput = (body: unknown): AppInputResult => {
  // Un campo extra o un body que no es objeto falla sin detalles: el schema de Fastify no lo detecta porque
  // `removeAdditional` descarta los extras en silencio.
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, details: [] };
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some((key) => !KNOWN_KEYS.has(key))) return { ok: false, details: [] };

  const details: AppInputDetail[] = [];
  const name = parseName(input.name);
  if (!name.ok) details.push({ field: 'name', code: name.code });
  const homeUrl = parseConsoleUrl(input.homeUrl);
  if (!homeUrl.ok) details.push({ field: 'homeUrl', code: homeUrl.code });
  const redirectUri = parseConsoleUrl(input.redirectUri);
  if (!redirectUri.ok) details.push({ field: 'redirectUri', code: redirectUri.code });

  const rawLogout = input.postLogoutRedirectUri;
  const logoutEmpty = rawLogout === undefined || rawLogout === null || rawLogout === '';
  const postLogout = logoutEmpty ? undefined : parseConsoleUrl(rawLogout);
  if (postLogout && !postLogout.ok) details.push({ field: 'postLogoutRedirectUri', code: postLogout.code });

  if (!name.ok || !homeUrl.ok || !redirectUri.ok || (postLogout && !postLogout.ok)) return { ok: false, details };
  return {
    ok: true,
    value: {
      name: name.value,
      homeUrl: homeUrl.value,
      redirectUri: redirectUri.value,
      postLogoutRedirectUri: postLogout ? postLogout.value : homeUrl.value,
      acceptsNewPeople: input.acceptsNewPeople === true,
    },
  };
};

// AUT-25 D2: modo parcial (PATCH). Cualquier subconjunto NO vacío de los 4 campos editables; `name` no se edita. Mismas reglas
// que el alta (reusa `parseConsoleUrl`). `postLogoutRedirectUri: null | ''` es "volver a la homeUrl resultante": lo resuelve
// la operación (necesita la fila). Un campo extra, un body vacío o un tipo incorrecto fallan sin `details`.
export type AppPatch = {
  homeUrl?: string;
  redirectUri?: string;
  // `null`: vacía (queda la homeUrl resultante).
  postLogoutRedirectUri?: string | null;
  acceptsNewPeople?: boolean;
};
const PATCH_KEYS = new Set(['homeUrl', 'redirectUri', 'postLogoutRedirectUri', 'acceptsNewPeople']);

export type AppPatchResult = { ok: true; value: AppPatch } | { ok: false; details: AppInputDetail[] };

export const validateAppPatch = (body: unknown): AppPatchResult => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, details: [] };
  const input = body as Record<string, unknown>;
  const keys = Object.keys(input);
  if (keys.length === 0 || keys.some((key) => !PATCH_KEYS.has(key))) return { ok: false, details: [] };
  if ('acceptsNewPeople' in input && typeof input.acceptsNewPeople !== 'boolean') return { ok: false, details: [] };

  const details: AppInputDetail[] = [];
  const value: AppPatch = {};
  if ('homeUrl' in input) {
    const homeUrl = parseConsoleUrl(input.homeUrl);
    if (homeUrl.ok) value.homeUrl = homeUrl.value;
    else details.push({ field: 'homeUrl', code: homeUrl.code });
  }
  if ('redirectUri' in input) {
    const redirectUri = parseConsoleUrl(input.redirectUri);
    if (redirectUri.ok) value.redirectUri = redirectUri.value;
    else details.push({ field: 'redirectUri', code: redirectUri.code });
  }
  if ('postLogoutRedirectUri' in input) {
    const raw = input.postLogoutRedirectUri;
    if (raw === null || raw === '') value.postLogoutRedirectUri = null;
    else {
      const postLogout = parseConsoleUrl(raw);
      if (postLogout.ok) value.postLogoutRedirectUri = postLogout.value;
      else details.push({ field: 'postLogoutRedirectUri', code: postLogout.code });
    }
  }
  if ('acceptsNewPeople' in input) value.acceptsNewPeople = input.acceptsNewPeople as boolean;
  return details.length > 0 ? { ok: false, details } : { ok: true, value };
};
