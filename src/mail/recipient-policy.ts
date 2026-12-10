// Política de destinatarios del correo saliente (AUT-30 D6, FR-10): en `sandbox` solo se entrega a direcciones que no
// pueden ser de una persona real. Pura, sin I/O.
export type RecipientPolicy = Readonly<{
  delivery: 'sandbox' | 'live';
  // `persona@dominio` exactos o `@dominio` (el dominio y sus subdominios), ya en minúsculas (los normaliza `loadConfig`).
  allowed: readonly string[];
}>;

// TLDs reservados (RFC 2606 / 6761) y los dominios de ejemplo de IANA.
const RESERVED_SUFFIXES = ['test', 'example', 'invalid', 'localhost'] as const;
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'] as const;

// Dominio igual a `base` o subdominio de `base` (con el punto: `otroequipo.com` no es subdominio de `equipo.com`).
export const isDomainOrSubdomain = (domain: string, base: string): boolean =>
  domain === base || domain.endsWith(`.${base}`);

export const isReservedDomain = (domain: string): boolean =>
  RESERVED_SUFFIXES.some((tld) => isDomainOrSubdomain(domain, tld)) ||
  RESERVED_DOMAINS.some((base) => isDomainOrSubdomain(domain, base));

// Caracteres que no pueden estar en una dirección llana: espacios, controles, listas, nombres, comentarios y comillas.
const FORBIDDEN = new Set(['<', '>', ',', ';', ':', '"', '(', ')', '[', ']', '\\']);
const isPlainPart = (part: string): boolean => {
  if (part === '') return false;
  for (const char of part) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || FORBIDDEN.has(char)) return false;
  }
  return true;
};

// Una sola dirección simple `local@dominio`: lo que no es una dirección llana (`a,b@c`, `a<b@c>`) no se entrega en
// sandbox, aunque su final parezca de un dominio permitido.
export const isPlainAddress = (value: string): boolean => {
  const parts = value.split('@');
  return parts.length === 2 && isPlainPart(parts[0] as string) && isPlainPart(parts[1] as string);
};

export const isDeliverable = (to: string, policy: RecipientPolicy): boolean => {
  if (policy.delivery === 'live') return true;
  if (!isPlainAddress(to)) return false;
  const address = to.toLowerCase();
  const domain = address.slice(address.lastIndexOf('@') + 1);
  if (isReservedDomain(domain)) return true;
  return policy.allowed.some((entry) =>
    entry.startsWith('@') ? isDomainOrSubdomain(domain, entry.slice(1)) : entry === address,
  );
};
