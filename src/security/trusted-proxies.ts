import { BlockList, isIPv4, isIPv6 } from 'node:net';

// AUTH-013 d2: la ÚNICA regla de "este peer es un proxy confiable". La usan Fastify (`trustProxy`)
// y el guard de proxy; no hay dos listas que puedan divergir.
export type IsTrusted = (address: string | undefined) => boolean;

export type ParsedTrustedProxies = { matcher: IsTrusted } | { error: string };

// Prefijo mínimo: más ancho que esto deja de ser "el edge" y pasa a ser "una red".
const MIN_PREFIX = { 4: 16, 6: 48 } as const;
const MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

// `::ffff:a.b.c.d` se consulta como `a.b.c.d` (como `ipKey`); una zona (`%eth0`) no cuenta.
const normalize = (raw: string): string => {
  const at = raw.indexOf('%');
  const address = at === -1 ? raw : raw.slice(0, at);
  return MAPPED.exec(address)?.[1] ?? address;
};

// Los errores nombran la regla, nunca el valor (puede ser una IP interna o ruido del operador).
export const parseTrustedProxies = (value: string): ParsedTrustedProxies => {
  const list = new BlockList();
  const entries = value.split(',').map((s) => s.trim());
  if (entries.some((e) => e === '')) return { error: 'must be a comma-separated list of IPs or CIDRs' };
  for (const entry of entries) {
    const [address = '', prefix, ...rest] = entry.split('/');
    if (rest.length > 0) return { error: 'must be a comma-separated list of IPs or CIDRs' };
    const host = normalize(address);
    const family = isIPv4(host) ? 4 : isIPv6(host) ? 6 : undefined;
    if (family === undefined) return { error: 'must be a comma-separated list of IPs or CIDRs' };
    if (prefix === undefined) {
      list.addAddress(host, family === 4 ? 'ipv4' : 'ipv6');
      continue;
    }
    if (!/^[0-9]{1,3}$/.test(prefix)) return { error: 'must be a comma-separated list of IPs or CIDRs' };
    const bits = Number(prefix);
    if (bits > (family === 4 ? 32 : 128)) return { error: 'must be a comma-separated list of IPs or CIDRs' };
    if (bits < MIN_PREFIX[family]) return { error: `CIDR too wide (minimum /${MIN_PREFIX[family]} for IPv${family})` };
    list.addSubnet(host, bits, family === 4 ? 'ipv4' : 'ipv6');
  }
  const matcher: IsTrusted = (address) => {
    if (address === undefined || address === '') return false;
    const host = normalize(address);
    if (isIPv4(host)) return list.check(host, 'ipv4');
    if (isIPv6(host)) return list.check(host, 'ipv6');
    return false;
  };
  return { matcher };
};
