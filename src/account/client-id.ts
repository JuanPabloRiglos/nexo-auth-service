import { randomInt } from 'node:crypto';

// AUT-24 D2: `client_id` legible de una app de la consola: `<slug del nombre>-<6 al azar>`.
const SLUG_MAX = 24;
const SUFFIX_LENGTH = 6;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export const slugOf = (name: string): string => {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '');
  return slug === '' ? 'app' : slug;
};

export const generateClientId = (name: string): string => {
  let suffix = '';
  for (let i = 0; i < SUFFIX_LENGTH; i++) suffix += ALPHABET[randomInt(ALPHABET.length)];
  return `${slugOf(name)}-${suffix}`;
};
