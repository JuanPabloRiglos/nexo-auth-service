import { isIPv4, isIPv6 } from 'node:net';

// Expande una IPv6 válida a sus 8 grupos de 16 bits. Acepta `::` y un sufijo IPv4 con puntos.
const groupsOf = (ip: string): number[] => {
  let text = ip;
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const [a = 0, b = 0, c = 0, d = 0] = (dotted[2] as string).split('.').map(Number);
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const zeros = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill('0');
  return [...left, ...zeros, ...right].map((g) => parseInt(g, 16));
};

const stripZone = (ip: string): string => {
  const at = ip.indexOf('%');
  return at === -1 ? ip : ip.slice(0, at);
};

// Si es una IPv4 mapeada (::ffff:a.b.c.d) devuelve la IPv4; si no, undefined.
const mappedIPv4 = (groups: number[]): string | undefined => {
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (!mapped) return undefined;
  const hi = groups[6] as number;
  const lo = groups[7] as number;
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
};

// D2: la clave de rate limit por IP. IPv4 entera; IPv6 por prefijo /64 (un host tiene millones de
// direcciones en su /64); IPv4 mapeada como IPv4. Un valor que no es IP (no debería pasar con
// `request.ip`) queda como texto: nunca tira.
export const ipKey = (raw: string): string => {
  const ip = stripZone(raw);
  if (isIPv4(ip)) return ip;
  if (!isIPv6(ip)) return ip;
  const groups = groupsOf(ip);
  const mapped = mappedIPv4(groups);
  if (mapped) return mapped;
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
};

// La IP real del cliente para `audit_events.ip` (columna `inet`): sin zona y con la IPv4 mapeada
// como IPv4. null si no es una IP válida.
export const auditIp = (raw: string): string | null => {
  const ip = stripZone(raw);
  if (isIPv4(ip)) return ip;
  if (!isIPv6(ip)) return null;
  return mappedIPv4(groupsOf(ip)) ?? ip;
};
